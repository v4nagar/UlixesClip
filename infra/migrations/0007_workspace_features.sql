-- M6: versioned Recipes and Brand Kits, project snapshots of both, workspace settings, transactional credits.

-- ---------------------------------------------------------------- recipes & brand kits: version series
-- A series is one named preset; every change is a new immutable version row. Projects point at the exact version
-- they used and also keep a snapshot copy, so editing or archiving a preset never changes an existing project.
ALTER TABLE recipes ADD COLUMN series_id uuid NOT NULL DEFAULT gen_random_uuid(),
                    ADD COLUMN created_by uuid REFERENCES users(id),
                    DROP CONSTRAINT recipes_organization_id_name_version_key,
                    ADD CONSTRAINT recipes_series_version UNIQUE (organization_id, series_id, version);
ALTER TABLE brand_kits ADD COLUMN series_id uuid NOT NULL DEFAULT gen_random_uuid(),
                       ADD COLUMN created_by uuid REFERENCES users(id),
                       DROP CONSTRAINT brand_kits_organization_id_name_version_key,
                       ADD CONSTRAINT brand_kits_series_version UNIQUE (organization_id, series_id, version);
CREATE TRIGGER recipes_immutable BEFORE UPDATE OF params, name, version, series_id ON recipes FOR EACH ROW EXECUTE FUNCTION forbid_update();
CREATE TRIGGER brand_kits_immutable BEFORE UPDATE OF style, name, version, series_id ON brand_kits FOR EACH ROW EXECUTE FUNCTION forbid_update();

ALTER TABLE projects ADD COLUMN recipe_id uuid,
                     ADD COLUMN brand_kit_id uuid,
                     ADD COLUMN brand_kit_snapshot jsonb,
                     ADD COLUMN reservation_id uuid,
                     ADD COLUMN charge_units int CHECK (charge_units > 0),
                     ADD FOREIGN KEY (organization_id, recipe_id) REFERENCES recipes(organization_id, id),
                     ADD FOREIGN KEY (organization_id, brand_kit_id) REFERENCES brand_kits(organization_id, id),
                     ADD FOREIGN KEY (organization_id, reservation_id) REFERENCES credit_reservations(organization_id, id);

-- ---------------------------------------------------------------- credits
-- Ledger kinds: grant (+units), settle (-units consumed), release (0, records that a reservation was returned), adjust, expire.
ALTER TABLE credit_entries DROP CONSTRAINT credit_entries_kind_check,
                           ADD CONSTRAINT credit_entries_kind_check CHECK (kind IN ('grant','settle','release','adjust','expire'));
ALTER TABLE credit_grants ADD COLUMN note text;
ALTER TABLE credit_reservations ADD COLUMN resource_type text, ADD COLUMN resource_id uuid;
CREATE INDEX credit_grants_by_expiry ON credit_grants (organization_id, expires_at, id);
CREATE INDEX credit_allocations_by_grant ON credit_allocations (organization_id, grant_id);
CREATE INDEX credit_reservations_open ON credit_reservations (organization_id, created_at) WHERE state = 'reserved';

-- Units of a grant not yet spoken for: quantity minus allocations of reservations that are still reserved or settled.
CREATE FUNCTION credit_grant_remaining(p_org uuid, p_grant uuid) RETURNS bigint LANGUAGE sql STABLE AS $$
  SELECT g.quantity - COALESCE((SELECT sum(a.quantity) FROM credit_allocations a
                                JOIN credit_reservations r ON r.organization_id = a.organization_id AND r.id = a.reservation_id
                                WHERE a.organization_id = p_org AND a.grant_id = p_grant AND r.state IN ('reserved', 'settled')), 0)
  FROM credit_grants g WHERE g.organization_id = p_org AND g.id = p_grant
$$;

-- Units available for a new request: unexpired grants only.
CREATE FUNCTION credit_available(p_org uuid) RETURNS bigint LANGUAGE sql STABLE AS $$
  SELECT COALESCE(sum(credit_grant_remaining(p_org, g.id)), 0)::bigint
  FROM credit_grants g WHERE g.organization_id = p_org AND g.expires_at > now()
$$;

-- Reserves p_qty units for p_operation. Returns the reservation id, or NULL when the balance is insufficient (nothing
-- is written then). Idempotent per operation: a replay returns the existing reservation without allocating again.
-- Grants are locked in a deterministic order (expiry, id), so concurrent reservations serialize instead of overspending
-- or deadlocking, and units are taken from the grant that expires first.
CREATE FUNCTION credit_reserve(p_org uuid, p_operation text, p_qty bigint, p_resource_type text, p_resource_id uuid)
RETURNS uuid LANGUAGE plpgsql AS $$
DECLARE
  existing uuid;
  res uuid;
  need bigint := p_qty;
  g record;
  rem bigint;
  take bigint;
BEGIN
  IF p_qty <= 0 THEN RAISE EXCEPTION 'credit_reserve: quantity must be positive'; END IF;
  SELECT id INTO existing FROM credit_reservations WHERE organization_id = p_org AND operation_id = p_operation;
  IF existing IS NOT NULL THEN RETURN existing; END IF;
  PERFORM 1 FROM credit_grants WHERE organization_id = p_org AND expires_at > now() ORDER BY expires_at, id FOR UPDATE;
  -- Re-check after waiting for the locks: a concurrent call for the same operation may have committed meanwhile.
  SELECT id INTO existing FROM credit_reservations WHERE organization_id = p_org AND operation_id = p_operation;
  IF existing IS NOT NULL THEN RETURN existing; END IF;
  IF credit_available(p_org) < p_qty THEN RETURN NULL; END IF;
  INSERT INTO credit_reservations (organization_id, operation_id, quantity, state, resource_type, resource_id)
  VALUES (p_org, p_operation, p_qty, 'reserved', p_resource_type, p_resource_id) RETURNING id INTO res;
  FOR g IN SELECT id FROM credit_grants WHERE organization_id = p_org AND expires_at > now() ORDER BY expires_at, id LOOP
    EXIT WHEN need = 0;
    rem := credit_grant_remaining(p_org, g.id);
    CONTINUE WHEN rem <= 0;
    take := least(rem, need);
    INSERT INTO credit_allocations (organization_id, reservation_id, grant_id, quantity) VALUES (p_org, res, g.id, take);
    need := need - take;
  END LOOP;
  IF need > 0 THEN RAISE EXCEPTION 'credit_reserve: allocation shortfall'; END IF;  -- unreachable under the locks
  RETURN res;
END $$;

-- Settles or releases a reservation exactly once. Returns true if this call changed it. Settling writes one
-- negative ledger entry per allocated grant; releasing writes one zero entry. Unique settlement keys make replays no-ops.
-- A reservation made before a grant expired stays attributable to that grant and can still settle.
CREATE FUNCTION credit_resolve(p_org uuid, p_reservation uuid, p_outcome text) RETURNS boolean LANGUAGE plpgsql AS $$
DECLARE
  r record;
BEGIN
  IF p_outcome NOT IN ('settled', 'released') THEN RAISE EXCEPTION 'credit_resolve: bad outcome %', p_outcome; END IF;
  SELECT id, state INTO r FROM credit_reservations WHERE organization_id = p_org AND id = p_reservation FOR UPDATE;
  IF r.id IS NULL OR r.state <> 'reserved' THEN RETURN false; END IF;
  UPDATE credit_reservations SET state = p_outcome, resolved_at = now() WHERE organization_id = p_org AND id = p_reservation;
  IF p_outcome = 'settled' THEN
    INSERT INTO credit_entries (organization_id, grant_id, reservation_id, delta, kind, settlement_key)
    SELECT p_org, a.grant_id, p_reservation, -a.quantity, 'settle', 'settle:' || p_reservation || ':' || a.grant_id
    FROM credit_allocations a WHERE a.organization_id = p_org AND a.reservation_id = p_reservation
    ON CONFLICT (organization_id, settlement_key) DO NOTHING;
  ELSE
    INSERT INTO credit_entries (organization_id, grant_id, reservation_id, delta, kind, settlement_key)
    SELECT p_org, a.grant_id, p_reservation, 0, 'release', 'release:' || p_reservation || ':' || a.grant_id
    FROM credit_allocations a WHERE a.organization_id = p_org AND a.reservation_id = p_reservation
    ON CONFLICT (organization_id, settlement_key) DO NOTHING;
  END IF;
  RETURN true;
END $$;

-- Adds a grant and its ledger entry. Idempotent per source event (e.g. "starter:<org>", a billing event id).
CREATE FUNCTION credit_grant(p_org uuid, p_qty bigint, p_expires timestamptz, p_policy text, p_source_event text, p_note text)
RETURNS uuid LANGUAGE plpgsql AS $$
DECLARE
  gid uuid;
BEGIN
  INSERT INTO credit_grants (organization_id, quantity, expires_at, policy_version, source_event_id, note)
  VALUES (p_org, p_qty, p_expires, p_policy, p_source_event, p_note)
  ON CONFLICT (organization_id, source_event_id) DO NOTHING RETURNING id INTO gid;
  IF gid IS NULL THEN
    SELECT id INTO gid FROM credit_grants WHERE organization_id = p_org AND source_event_id = p_source_event;
    RETURN gid;
  END IF;
  INSERT INTO credit_entries (organization_id, grant_id, delta, kind, settlement_key)
  VALUES (p_org, gid, p_qty, 'grant', 'grant:' || gid);
  RETURN gid;
END $$;

-- Analysis outcome decides the charge, wherever the state change comes from (worker, API cancel/delete, source
-- deletion, sweeper): reaching PREVIEWING or READY means the analysis succeeded -> settle; FAILED, CANCELED or deletion
-- before that -> release (beta policy: failed or canceled analysis is not charged).
CREATE FUNCTION project_credit_outcome() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.reservation_id IS NULL THEN RETURN NEW; END IF;
  IF NEW.state IN ('PREVIEWING', 'READY') THEN
    PERFORM credit_resolve(NEW.organization_id, NEW.reservation_id, 'settled');
  ELSIF NEW.state IN ('FAILED', 'CANCELED', 'DELETED') OR NEW.deleted_at IS NOT NULL THEN
    PERFORM credit_resolve(NEW.organization_id, NEW.reservation_id, 'released');
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER projects_credit_outcome AFTER UPDATE OF state, deleted_at ON projects
  FOR EACH ROW WHEN (NEW.state IS DISTINCT FROM OLD.state OR NEW.deleted_at IS DISTINCT FROM OLD.deleted_at)
  EXECUTE FUNCTION project_credit_outcome();

-- Existing local workspaces get the same starter grant new workspaces receive (policy local-dev-1: 120 units, 1 year),
-- so upgrading a dev database does not block processing. Configurable for new workspaces via STARTER_CREDIT_UNITS.
SELECT credit_grant(o.id, 120, now() + interval '365 days', 'local-dev-1', 'starter:' || o.id, 'Starter units (local development policy)')
FROM organizations o;
