-- PROPOSED starter schema. Not executed; not a complete migration.
BEGIN;
CREATE TABLE organizations (id uuid PRIMARY KEY, name text NOT NULL);
CREATE TABLE users (id uuid PRIMARY KEY, email text NOT NULL UNIQUE);
CREATE TABLE memberships (
 organization_id uuid REFERENCES organizations(id), user_id uuid REFERENCES users(id),
 role text NOT NULL CHECK(role IN ('owner','admin','editor','viewer')),
 PRIMARY KEY(organization_id,user_id));
CREATE TABLE assets (
 organization_id uuid NOT NULL REFERENCES organizations(id), id uuid NOT NULL,
 object_key text NOT NULL, checksum text NOT NULL, duration_us bigint CHECK(duration_us>0),
 width int CHECK(width>0), height int CHECK(height>0), mime_type text NOT NULL,
 state text NOT NULL, retention_until timestamptz, deleted_at timestamptz,
 PRIMARY KEY(organization_id,id), UNIQUE(organization_id,object_key));
CREATE TABLE projects (
 organization_id uuid NOT NULL, id uuid NOT NULL, asset_id uuid NOT NULL,
 state text NOT NULL, source_start_us bigint NOT NULL CHECK(source_start_us>=0),
 source_end_us bigint NOT NULL, recipe_snapshot jsonb NOT NULL,
 created_at timestamptz NOT NULL DEFAULT now(), deleted_at timestamptz,
 PRIMARY KEY(organization_id,id),
 FOREIGN KEY(organization_id,asset_id) REFERENCES assets(organization_id,id),
 CHECK(source_end_us>source_start_us));
CREATE TABLE clips (
 organization_id uuid NOT NULL,id uuid NOT NULL,project_id uuid NOT NULL,
 title text NOT NULL,current_revision int NOT NULL DEFAULT 1 CHECK(current_revision>0),
 PRIMARY KEY(organization_id,id),
 FOREIGN KEY(organization_id,project_id) REFERENCES projects(organization_id,id));
CREATE TABLE clip_revisions (
 organization_id uuid NOT NULL,clip_id uuid NOT NULL,revision int NOT NULL CHECK(revision>0),
 composition jsonb NOT NULL,content_hash text NOT NULL,created_by uuid REFERENCES users(id),
 created_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY(organization_id,clip_id,revision),
 FOREIGN KEY(organization_id,clip_id) REFERENCES clips(organization_id,id));
CREATE TABLE exports (
 organization_id uuid NOT NULL,id uuid NOT NULL,clip_id uuid NOT NULL,revision int NOT NULL,
 preset jsonb NOT NULL,state text NOT NULL,object_key text,checksum text,
 PRIMARY KEY(organization_id,id),
 FOREIGN KEY(organization_id,clip_id,revision)
 REFERENCES clip_revisions(organization_id,clip_id,revision));
CREATE TABLE jobs (
 organization_id uuid NOT NULL REFERENCES organizations(id),id uuid NOT NULL,
 operation_id text NOT NULL,state text NOT NULL,attempt int NOT NULL DEFAULT 0,
 input_hash text NOT NULL,result jsonb,heartbeat_at timestamptz,
 PRIMARY KEY(organization_id,id),UNIQUE(organization_id,operation_id));
CREATE TABLE credit_grants (
 organization_id uuid NOT NULL REFERENCES organizations(id),id uuid NOT NULL,
 quantity bigint NOT NULL CHECK(quantity>0),expires_at timestamptz NOT NULL,
 policy_version text NOT NULL,source_event_id text NOT NULL,
 PRIMARY KEY(organization_id,id),UNIQUE(organization_id,source_event_id));
CREATE TABLE credit_reservations (
 organization_id uuid NOT NULL REFERENCES organizations(id),id uuid NOT NULL,
 operation_id text NOT NULL,quantity bigint NOT NULL CHECK(quantity>0),
 state text NOT NULL CHECK(state IN ('reserved','settled','released')),
 PRIMARY KEY(organization_id,id),UNIQUE(organization_id,operation_id));
CREATE TABLE credit_entries (
 organization_id uuid NOT NULL,id uuid NOT NULL,grant_id uuid NOT NULL,
 reservation_id uuid,delta bigint NOT NULL,kind text NOT NULL,settlement_key text NOT NULL,
 created_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY(organization_id,id),
 UNIQUE(organization_id,settlement_key),
 FOREIGN KEY(organization_id,grant_id) REFERENCES credit_grants(organization_id,id),
 FOREIGN KEY(organization_id,reservation_id) REFERENCES credit_reservations(organization_id,id));
CREATE TABLE webhook_events (
 provider text NOT NULL,event_id text NOT NULL,payload_hash text NOT NULL,
 received_at timestamptz NOT NULL DEFAULT now(),processed_at timestamptz,
 PRIMARY KEY(provider,event_id));
CREATE INDEX projects_by_org_time ON projects(organization_id,created_at DESC);
CREATE INDEX jobs_by_state ON jobs(state,heartbeat_at);
COMMIT;
-- Application transactions must lock grants/reservations, prevent overspending,
-- enforce source-bound interval limits, and settle only once. SQL above does not
-- implement accounting semantics, RLS, deletion cascades or secret storage.
