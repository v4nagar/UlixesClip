-- M9 Developer API (spec §13): scoped workspace API keys stored hashed, per-key quotas, request logs.

-- A key belongs to one workspace and acts on behalf of the member who created it, never with more than its scope:
-- effective role = min(creator's current role, scope role). Removing or demoting the creator narrows or disables it.
CREATE TABLE api_keys (
  organization_id uuid NOT NULL REFERENCES organizations(id),
  id              uuid NOT NULL DEFAULT gen_random_uuid(),
  name            text NOT NULL CHECK (length(name) BETWEEN 1 AND 80),
  prefix          text NOT NULL UNIQUE CHECK (prefix ~ '^[a-z0-9]{12}$'),  -- public lookup part of the key
  secret_hash     text NOT NULL CHECK (secret_hash ~ '^[0-9a-f]{64}$'),     -- sha256 of the secret part; the secret is never stored
  scope           text NOT NULL CHECK (scope IN ('read', 'write')),
  rate_limit_per_minute int NOT NULL DEFAULT 120 CHECK (rate_limit_per_minute BETWEEN 1 AND 6000),
  created_by      uuid NOT NULL REFERENCES users(id),
  created_at      timestamptz NOT NULL DEFAULT now(),
  expires_at      timestamptz,
  last_used_at    timestamptz,
  revoked_at      timestamptz,
  revoked_by      uuid REFERENCES users(id),
  PRIMARY KEY (organization_id, id)
);
CREATE INDEX api_keys_by_org ON api_keys (organization_id, created_at DESC);

-- Fixed one-minute windows, shared by every API process (a per-process counter would multiply the quota).
CREATE TABLE api_key_usage (
  organization_id uuid NOT NULL,
  key_id          uuid NOT NULL,
  window_start    timestamptz NOT NULL,
  requests        int NOT NULL,
  PRIMARY KEY (organization_id, key_id, window_start),
  FOREIGN KEY (organization_id, key_id) REFERENCES api_keys (organization_id, id)
);

-- One row per request made with a key (including refused ones). No bodies, query strings, IPs or secrets.
CREATE TABLE api_key_requests (
  organization_id uuid NOT NULL,
  id              bigserial,
  key_id          uuid NOT NULL,
  request_id      text NOT NULL,
  method          text NOT NULL,
  route           text NOT NULL,          -- route pattern, e.g. /v1/projects/:id (never the concrete URL)
  status          int NOT NULL,
  error_code      text,
  duration_ms     int NOT NULL,
  occurred_at     timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (organization_id, id),
  FOREIGN KEY (organization_id, key_id) REFERENCES api_keys (organization_id, id)
);
CREATE INDEX api_key_requests_by_key ON api_key_requests (organization_id, key_id, occurred_at DESC);
CREATE INDEX api_key_requests_by_time ON api_key_requests (occurred_at);
