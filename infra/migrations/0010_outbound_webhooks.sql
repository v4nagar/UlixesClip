-- Transactional outbound delivery: state changes and deliveries commit together.
CREATE TABLE webhook_endpoints (
  organization_id uuid NOT NULL REFERENCES organizations(id),
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  url text NOT NULL,
  events text[] NOT NULL CHECK (cardinality(events) BETWEEN 1 AND 6 AND events <@ ARRAY['project.ready','project.failed','project.canceled','export.ready','export.failed','export.canceled']::text[]),
  secret_ciphertext text NOT NULL,
  created_by uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  disabled_at timestamptz,
  PRIMARY KEY (organization_id, id)
);
CREATE TABLE webhook_deliveries (
  organization_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  endpoint_id uuid NOT NULL,
  event_id uuid NOT NULL,
  event_type text NOT NULL,
  body text NOT NULL,
  state text NOT NULL DEFAULT 'QUEUED' CHECK (state IN ('QUEUED','RUNNING','RETRY_WAIT','DELIVERED','FAILED','CANCELED')),
  attempts int NOT NULL DEFAULT 0,
  available_at timestamptz NOT NULL DEFAULT now(),
  lease_id uuid,
  lease_until timestamptz,
  status_code int,
  error_code text,
  created_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz,
  PRIMARY KEY (organization_id, id),
  UNIQUE (organization_id, endpoint_id, event_id),
  FOREIGN KEY (organization_id, endpoint_id) REFERENCES webhook_endpoints(organization_id, id)
);
CREATE INDEX webhook_delivery_due ON webhook_deliveries(available_at) WHERE state IN ('QUEUED','RETRY_WAIT','RUNNING');
CREATE INDEX webhook_delivery_history ON webhook_deliveries(organization_id, endpoint_id, created_at DESC);

CREATE FUNCTION enqueue_outbound_webhook() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  kind text;
  event uuid := gen_random_uuid();
  payload text;
BEGIN
  IF NEW.state NOT IN ('READY','FAILED','CANCELED') THEN RETURN NEW; END IF;
  IF TG_OP = 'UPDATE' THEN
    IF OLD.state = NEW.state THEN RETURN NEW; END IF;
  END IF;
  kind := CASE TG_TABLE_NAME WHEN 'projects' THEN 'project.' ELSE 'export.' END || lower(NEW.state);
  -- No transcript, provider error, object key or signed media URL leaves the database.
  payload := jsonb_build_object('id', event, 'type', kind, 'version', 1,
    'occurred_at', now(), 'organization_id', NEW.organization_id,
    'data', jsonb_build_object('id', NEW.id, 'state', NEW.state))::text;
  INSERT INTO webhook_deliveries(organization_id, endpoint_id, event_id, event_type, body)
    SELECT NEW.organization_id, id, event, kind, payload FROM webhook_endpoints
    WHERE organization_id = NEW.organization_id AND disabled_at IS NULL AND kind = ANY(events);
  RETURN NEW;
END $$;
CREATE TRIGGER projects_outbound_webhook AFTER INSERT OR UPDATE OF state ON projects
  FOR EACH ROW EXECUTE FUNCTION enqueue_outbound_webhook();
CREATE TRIGGER exports_outbound_webhook AFTER INSERT OR UPDATE OF state ON exports
  FOR EACH ROW EXECUTE FUNCTION enqueue_outbound_webhook();
