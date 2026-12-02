-- UlixesClip initial schema (Level A + credit accounting foundation).
-- Conventions:
--   * every tenant-owned table carries organization_id and a composite PK (organization_id, id);
--     cross-table references include organization_id so linked rows cannot belong to another tenant.
--   * media time is bigint microseconds; frame rates are numerator/denominator.
--   * sources, transcripts and clip revisions are immutable (enforced by triggers below).
--   * soft deletion (deleted_at) removes access immediately; a sweeper performs physical cleanup.

CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- ---------------------------------------------------------------- identity
CREATE TABLE users (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  email         text NOT NULL,
  display_name  text NOT NULL DEFAULT '',
  password_hash text,                       -- null when an external identity provider is used
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT users_email_lower CHECK (email = lower(email))
);
CREATE UNIQUE INDEX users_email_key ON users (email);

CREATE TABLE sessions (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id     uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash  text NOT NULL UNIQUE,         -- sha256 of the opaque cookie token; raw token never stored
  created_at  timestamptz NOT NULL DEFAULT now(),
  expires_at  timestamptz NOT NULL,
  revoked_at  timestamptz
);
CREATE INDEX sessions_by_user ON sessions (user_id);

CREATE TABLE organizations (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name        text NOT NULL CHECK (length(name) BETWEEN 1 AND 120),
  settings    jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE memberships (
  organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  user_id         uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role            text NOT NULL CHECK (role IN ('owner','admin','editor','viewer')),
  created_at      timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (organization_id, user_id)
);
CREATE INDEX memberships_by_user ON memberships (user_id);

-- ---------------------------------------------------------------- media
CREATE TABLE assets (
  organization_id   uuid NOT NULL REFERENCES organizations(id),
  id                uuid NOT NULL DEFAULT gen_random_uuid(),
  object_key        text NOT NULL,          -- server generated, immutable
  original_filename text NOT NULL,
  mime_type         text NOT NULL,
  size_bytes        bigint NOT NULL CHECK (size_bytes > 0),
  sha256            text CHECK (sha256 ~ '^[0-9a-f]{64}$'),
  state             text NOT NULL CHECK (state IN ('UPLOADING','VALIDATING','READY','FAILED','DELETED')),
  failure           jsonb,
  -- probed metadata (null until VALIDATING completes)
  duration_us       bigint CHECK (duration_us > 0),
  width             int CHECK (width > 0),
  height            int CHECK (height > 0),
  rotation          int CHECK (rotation IN (0,90,180,270)),
  fps_num           int CHECK (fps_num > 0),
  fps_den           int CHECK (fps_den > 0),
  has_audio         boolean,
  probe             jsonb,                  -- full ffprobe summary incl. stream start offsets/time bases
  artifacts         jsonb NOT NULL DEFAULT '{}'::jsonb,  -- proxy/thumbnail/waveform/asr-audio object keys
  created_by        uuid REFERENCES users(id),
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  retention_until   timestamptz,
  deleted_at        timestamptz,
  PRIMARY KEY (organization_id, id),
  UNIQUE (object_key),
  CHECK (state <> 'READY' OR (duration_us IS NOT NULL AND sha256 IS NOT NULL))
);

CREATE TABLE upload_sessions (
  organization_id uuid NOT NULL,
  id              uuid NOT NULL DEFAULT gen_random_uuid(),
  asset_id        uuid NOT NULL,
  storage_upload_id text NOT NULL,          -- multipart upload id at the storage provider
  expected_size   bigint NOT NULL CHECK (expected_size > 0),
  part_size       bigint NOT NULL CHECK (part_size > 0),
  parts           jsonb NOT NULL DEFAULT '[]'::jsonb,  -- verified completed parts [{n, etag, size}]
  status          text NOT NULL CHECK (status IN ('OPEN','COMPLETING','COMPLETED','ABORTED','EXPIRED')),
  created_by      uuid REFERENCES users(id),
  created_at      timestamptz NOT NULL DEFAULT now(),
  expires_at      timestamptz NOT NULL,
  PRIMARY KEY (organization_id, id),
  FOREIGN KEY (organization_id, asset_id) REFERENCES assets(organization_id, id)
);

-- ---------------------------------------------------------------- presets
CREATE TABLE recipes (
  organization_id uuid NOT NULL REFERENCES organizations(id),
  id              uuid NOT NULL DEFAULT gen_random_uuid(),
  name            text NOT NULL,
  version         int NOT NULL CHECK (version > 0),
  params          jsonb NOT NULL,
  created_at      timestamptz NOT NULL DEFAULT now(),
  deleted_at      timestamptz,
  PRIMARY KEY (organization_id, id),
  UNIQUE (organization_id, name, version)
);

CREATE TABLE brand_kits (
  organization_id uuid NOT NULL REFERENCES organizations(id),
  id              uuid NOT NULL DEFAULT gen_random_uuid(),
  name            text NOT NULL,
  version         int NOT NULL CHECK (version > 0),
  style           jsonb NOT NULL,
  created_at      timestamptz NOT NULL DEFAULT now(),
  deleted_at      timestamptz,
  PRIMARY KEY (organization_id, id),
  UNIQUE (organization_id, name, version)
);

-- ---------------------------------------------------------------- projects & analysis
CREATE TABLE projects (
  organization_id uuid NOT NULL,
  id              uuid NOT NULL DEFAULT gen_random_uuid(),
  asset_id        uuid NOT NULL,
  title           text NOT NULL DEFAULT '',
  state           text NOT NULL CHECK (state IN ('QUEUED','ANALYZING','CURATING','PREVIEWING','READY','CANCEL_REQUESTED','CANCELED','FAILED','DELETED')),
  stage_detail    jsonb NOT NULL DEFAULT '{}'::jsonb,
  failure         jsonb,
  source_start_us bigint NOT NULL CHECK (source_start_us >= 0),
  source_end_us   bigint NOT NULL,
  recipe_snapshot jsonb NOT NULL,           -- immutable copy of processing parameters
  workflow_id     text UNIQUE,
  created_by      uuid REFERENCES users(id),
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  deleted_at      timestamptz,
  PRIMARY KEY (organization_id, id),
  FOREIGN KEY (organization_id, asset_id) REFERENCES assets(organization_id, id),
  CHECK (source_end_us > source_start_us)
);
CREATE INDEX projects_by_org_time ON projects (organization_id, created_at DESC, id DESC) WHERE deleted_at IS NULL;

CREATE TABLE analysis_runs (
  organization_id uuid NOT NULL,
  id              uuid NOT NULL DEFAULT gen_random_uuid(),
  project_id      uuid NOT NULL,
  attempt         int NOT NULL CHECK (attempt > 0),
  versions        jsonb NOT NULL,           -- asr model, curation model/prompt/schema versions
  input_hash      text NOT NULL,
  artifacts       jsonb NOT NULL DEFAULT '{}'::jsonb,
  status          text NOT NULL CHECK (status IN ('RUNNING','SUCCEEDED','FAILED','CANCELED')),
  created_at      timestamptz NOT NULL DEFAULT now(),
  finished_at     timestamptz,
  PRIMARY KEY (organization_id, id),
  UNIQUE (organization_id, project_id, attempt),
  FOREIGN KEY (organization_id, project_id) REFERENCES projects(organization_id, id)
);

CREATE TABLE transcript_versions (
  organization_id uuid NOT NULL,
  id              uuid NOT NULL DEFAULT gen_random_uuid(),
  analysis_run_id uuid NOT NULL,
  language        text NOT NULL,
  words_object_key text NOT NULL,           -- transcript.schema.json document in object storage
  word_count      int NOT NULL CHECK (word_count >= 0),
  checksum        text NOT NULL,
  created_at      timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (organization_id, id),
  FOREIGN KEY (organization_id, analysis_run_id) REFERENCES analysis_runs(organization_id, id)
);

-- ---------------------------------------------------------------- clips & revisions
CREATE TABLE clips (
  organization_id  uuid NOT NULL,
  id               uuid NOT NULL DEFAULT gen_random_uuid(),
  project_id       uuid NOT NULL,
  title            text NOT NULL,
  rank             int NOT NULL CHECK (rank >= 0),
  score            numeric(5,1) CHECK (score BETWEEN 0 AND 100),
  score_method     text NOT NULL,           -- e.g. 'baseline-v1', 'model-assisted-v1'
  explanation      text NOT NULL,
  current_revision int NOT NULL DEFAULT 1 CHECK (current_revision > 0),
  preview_state    text NOT NULL DEFAULT 'PENDING' CHECK (preview_state IN ('PENDING','RENDERING','READY','FAILED')),
  preview          jsonb,                   -- {revision, object_key, renderer_version}
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  deleted_at       timestamptz,
  PRIMARY KEY (organization_id, id),
  FOREIGN KEY (organization_id, project_id) REFERENCES projects(organization_id, id)
);
CREATE INDEX clips_by_project ON clips (organization_id, project_id, rank);

CREATE TABLE clip_revisions (
  organization_id uuid NOT NULL,
  clip_id         uuid NOT NULL,
  revision        int NOT NULL CHECK (revision > 0),
  composition     jsonb NOT NULL,           -- validated composition.schema.json
  content_hash    text NOT NULL,
  operation_id    text,                     -- edit that produced this revision (null for initial)
  operation_type  text,
  created_by      uuid REFERENCES users(id),
  created_at      timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (organization_id, clip_id, revision),
  UNIQUE (organization_id, clip_id, operation_id),
  FOREIGN KEY (organization_id, clip_id) REFERENCES clips(organization_id, id),
  CHECK ((composition->>'revision')::int = revision)
);

CREATE TABLE exports (
  organization_id  uuid NOT NULL,
  id               uuid NOT NULL DEFAULT gen_random_uuid(),
  clip_id          uuid NOT NULL,
  revision         int NOT NULL,            -- exact revision, never "current"
  preset           jsonb NOT NULL,
  state            text NOT NULL CHECK (state IN ('QUEUED','RENDERING','VALIDATING','READY','FAILED','CANCELED')),
  failure          jsonb,
  object_key       text,
  sidecars         jsonb NOT NULL DEFAULT '{}'::jsonb,  -- {srt, vtt} object keys
  sha256           text,
  duration_us      bigint,
  renderer_version text,
  created_by       uuid REFERENCES users(id),
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  expires_at       timestamptz,
  deleted_at       timestamptz,
  PRIMARY KEY (organization_id, id),
  FOREIGN KEY (organization_id, clip_id, revision) REFERENCES clip_revisions(organization_id, clip_id, revision),
  CHECK (state <> 'READY' OR (object_key IS NOT NULL AND sha256 IS NOT NULL))
);
CREATE INDEX exports_by_org_time ON exports (organization_id, created_at DESC, id DESC) WHERE deleted_at IS NULL;

-- ---------------------------------------------------------------- jobs, outbox, idempotency, audit
CREATE TABLE jobs (
  organization_id uuid NOT NULL REFERENCES organizations(id),
  id              uuid NOT NULL DEFAULT gen_random_uuid(),
  operation_id    text NOT NULL,
  type            text NOT NULL CHECK (type IN ('asset.probe','project.analyze','clip.preview','export.render','cleanup')),
  resource_id     uuid NOT NULL,
  state           text NOT NULL CHECK (state IN ('QUEUED','RUNNING','RETRY_WAIT','SUCCEEDED','FAILED','CANCELED')),
  stage           text,
  progress_done   int NOT NULL DEFAULT 0 CHECK (progress_done >= 0),
  progress_total  int CHECK (progress_total >= 0),
  attempt         int NOT NULL DEFAULT 0 CHECK (attempt >= 0),
  max_attempts    int NOT NULL DEFAULT 3 CHECK (max_attempts > 0),
  input           jsonb NOT NULL,           -- references only, never media payloads
  input_hash      text NOT NULL,
  result          jsonb,
  error           jsonb,                    -- {code, message, retryable}
  run_after       timestamptz NOT NULL DEFAULT now(),
  locked_by       text,
  heartbeat_at    timestamptz,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  finished_at     timestamptz,
  PRIMARY KEY (organization_id, id),
  UNIQUE (organization_id, operation_id)
);
CREATE INDEX jobs_claimable ON jobs (type, run_after) WHERE state IN ('QUEUED','RETRY_WAIT');
CREATE INDEX jobs_running_heartbeat ON jobs (heartbeat_at) WHERE state = 'RUNNING';
CREATE INDEX jobs_by_resource ON jobs (organization_id, resource_id, created_at DESC);

CREATE TABLE outbox_events (
  id              bigserial PRIMARY KEY,    -- monotonic: doubles as SSE replay cursor
  organization_id uuid NOT NULL REFERENCES organizations(id),
  event_id        uuid NOT NULL DEFAULT gen_random_uuid() UNIQUE,
  topic           text NOT NULL,
  resource_type   text NOT NULL,
  resource_id     uuid NOT NULL,
  schema_version  int NOT NULL DEFAULT 1,
  payload         jsonb NOT NULL,
  occurred_at     timestamptz NOT NULL DEFAULT now(),
  dispatched_at   timestamptz
);
CREATE INDEX outbox_undispatched ON outbox_events (id) WHERE dispatched_at IS NULL;
CREATE INDEX outbox_by_resource ON outbox_events (organization_id, resource_id, id);

CREATE TABLE idempotency_keys (
  organization_id uuid NOT NULL REFERENCES organizations(id),
  actor_id        uuid NOT NULL REFERENCES users(id),
  operation       text NOT NULL,
  key             text NOT NULL CHECK (length(key) BETWEEN 8 AND 128),
  request_hash    text NOT NULL,
  response_status int,
  response_body   jsonb,
  created_at      timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (organization_id, actor_id, operation, key)
);

CREATE TABLE audit_events (
  id              bigserial PRIMARY KEY,
  organization_id uuid REFERENCES organizations(id),
  actor_id        uuid REFERENCES users(id),
  action          text NOT NULL,
  resource_type   text,
  resource_id     uuid,
  context         jsonb NOT NULL DEFAULT '{}'::jsonb,  -- redacted; no transcripts, tokens or URLs
  occurred_at     timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX audit_by_org_time ON audit_events (organization_id, occurred_at DESC);

-- ---------------------------------------------------------------- credits (accounting semantics live in the API transaction code)
CREATE TABLE credit_grants (
  organization_id uuid NOT NULL REFERENCES organizations(id),
  id              uuid NOT NULL DEFAULT gen_random_uuid(),
  quantity        bigint NOT NULL CHECK (quantity > 0),
  expires_at      timestamptz NOT NULL,
  policy_version  text NOT NULL,
  source_event_id text NOT NULL,
  created_at      timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (organization_id, id),
  UNIQUE (organization_id, source_event_id)
);

CREATE TABLE credit_reservations (
  organization_id uuid NOT NULL REFERENCES organizations(id),
  id              uuid NOT NULL DEFAULT gen_random_uuid(),
  operation_id    text NOT NULL,
  quantity        bigint NOT NULL CHECK (quantity > 0),
  state           text NOT NULL CHECK (state IN ('reserved','settled','released')),
  created_at      timestamptz NOT NULL DEFAULT now(),
  resolved_at     timestamptz,
  PRIMARY KEY (organization_id, id),
  UNIQUE (organization_id, operation_id)
);

CREATE TABLE credit_allocations (
  organization_id uuid NOT NULL,
  reservation_id  uuid NOT NULL,
  grant_id        uuid NOT NULL,
  quantity        bigint NOT NULL CHECK (quantity > 0),
  PRIMARY KEY (organization_id, reservation_id, grant_id),
  FOREIGN KEY (organization_id, reservation_id) REFERENCES credit_reservations(organization_id, id),
  FOREIGN KEY (organization_id, grant_id) REFERENCES credit_grants(organization_id, id)
);

CREATE TABLE credit_entries (
  organization_id uuid NOT NULL,
  id              uuid NOT NULL DEFAULT gen_random_uuid(),
  grant_id        uuid NOT NULL,
  reservation_id  uuid,
  delta           bigint NOT NULL,
  kind            text NOT NULL CHECK (kind IN ('grant','settle','adjust','expire')),
  settlement_key  text NOT NULL,
  created_at      timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (organization_id, id),
  UNIQUE (organization_id, settlement_key),
  FOREIGN KEY (organization_id, grant_id) REFERENCES credit_grants(organization_id, id),
  FOREIGN KEY (organization_id, reservation_id) REFERENCES credit_reservations(organization_id, id)
);

CREATE TABLE webhook_events (
  provider     text NOT NULL,
  event_id     text NOT NULL,
  payload_hash text NOT NULL,
  received_at  timestamptz NOT NULL DEFAULT now(),
  processed_at timestamptz,
  PRIMARY KEY (provider, event_id)
);

-- ---------------------------------------------------------------- immutability guards
CREATE FUNCTION forbid_update() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION '% rows are immutable', TG_TABLE_NAME USING ERRCODE = 'restrict_violation';
END $$;

CREATE TRIGGER clip_revisions_immutable BEFORE UPDATE ON clip_revisions
  FOR EACH ROW EXECUTE FUNCTION forbid_update();
CREATE TRIGGER transcript_versions_immutable BEFORE UPDATE ON transcript_versions
  FOR EACH ROW EXECUTE FUNCTION forbid_update();

-- Asset identity (object key, checksum, size) cannot change once set.
CREATE FUNCTION assets_identity_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.object_key <> OLD.object_key OR NEW.size_bytes <> OLD.size_bytes
     OR (OLD.sha256 IS NOT NULL AND NEW.sha256 IS DISTINCT FROM OLD.sha256) THEN
    RAISE EXCEPTION 'asset identity is immutable' USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER assets_identity BEFORE UPDATE ON assets
  FOR EACH ROW EXECUTE FUNCTION assets_identity_guard();

-- Terminal states cannot be resurrected by late worker callbacks (DELETE-01).
CREATE FUNCTION terminal_state_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.deleted_at IS NOT NULL AND NEW.deleted_at IS NULL THEN
    RAISE EXCEPTION '% % was deleted and cannot be restored', TG_TABLE_NAME, OLD.id USING ERRCODE = 'restrict_violation';
  END IF;
  IF OLD.state IN ('CANCELED','DELETED') AND NEW.state <> OLD.state THEN
    RAISE EXCEPTION '% % is terminal (%)', TG_TABLE_NAME, OLD.id, OLD.state USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER projects_terminal BEFORE UPDATE ON projects
  FOR EACH ROW EXECUTE FUNCTION terminal_state_guard();
CREATE TRIGGER exports_terminal BEFORE UPDATE ON exports
  FOR EACH ROW EXECUTE FUNCTION terminal_state_guard();
CREATE TRIGGER assets_terminal BEFORE UPDATE ON assets
  FOR EACH ROW EXECUTE FUNCTION terminal_state_guard();
