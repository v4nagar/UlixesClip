-- M7: billing (Stripe test mode), entitlements, signed webhook receipts, social accounts (YouTube) and publish tasks.
-- Spec §5 (Subscription, Webhook receipt, Social account, Publish task), §11 (billing), §12 (publishing).

-- ---------------------------------------------------------------- entitlements
-- The reconciled entitlement a workspace currently has. Written only from provider state (never from a browser return).
ALTER TABLE organizations
  ADD COLUMN entitlement_plan    text  NOT NULL DEFAULT 'free',
  ADD COLUMN entitlements        jsonb NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN entitlement_version int   NOT NULL DEFAULT 0;

-- Editors may publish only when separately granted (spec §11). Owners and admins always may.
ALTER TABLE memberships ADD COLUMN can_publish boolean NOT NULL DEFAULT false;

-- ---------------------------------------------------------------- billing
CREATE TABLE billing_accounts (
  organization_id uuid PRIMARY KEY REFERENCES organizations(id),
  provider        text NOT NULL CHECK (provider IN ('stripe')),
  customer_id     text NOT NULL,
  livemode        boolean NOT NULL DEFAULT false,
  created_at      timestamptz NOT NULL DEFAULT now(),
  UNIQUE (provider, customer_id)
);

CREATE TABLE subscriptions (
  provider             text NOT NULL CHECK (provider IN ('stripe')),
  subscription_id      text NOT NULL,
  organization_id      uuid NOT NULL REFERENCES organizations(id),
  customer_id          text NOT NULL,
  status               text NOT NULL,
  price_id             text,
  plan_id              text,
  current_period_end   timestamptz,
  cancel_at_period_end boolean NOT NULL DEFAULT false,
  reconciled_at        timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (provider, subscription_id)
);
CREATE INDEX subscriptions_by_org ON subscriptions (organization_id);

-- One row per provider event id: duplicates are acknowledged without effect; failures are retried.
CREATE TABLE webhook_receipts (
  provider        text NOT NULL,
  event_id        text NOT NULL,
  event_type      text NOT NULL,
  payload_hash    text NOT NULL,          -- sha256 of the raw body
  payload         jsonb NOT NULL,         -- billing metadata only (Stripe never sends card numbers in events)
  livemode        boolean NOT NULL DEFAULT false,
  organization_id uuid REFERENCES organizations(id),
  status          text NOT NULL CHECK (status IN ('received','processed','ignored','failed')),
  attempts        int  NOT NULL DEFAULT 0,
  error           text,
  received_at     timestamptz NOT NULL DEFAULT now(),
  processed_at    timestamptz,
  PRIMARY KEY (provider, event_id)
);
CREATE INDEX webhook_receipts_retry ON webhook_receipts (received_at) WHERE status IN ('received','failed');

-- ---------------------------------------------------------------- social accounts
CREATE TABLE oauth_states (
  state           text PRIMARY KEY,       -- random, single use
  organization_id uuid NOT NULL REFERENCES organizations(id),
  user_id         uuid NOT NULL REFERENCES users(id),
  provider        text NOT NULL,
  code_verifier   text NOT NULL,          -- PKCE; useless without the client secret and the code
  expires_at      timestamptz NOT NULL,
  used_at         timestamptz
);

CREATE TABLE social_accounts (
  organization_id     uuid NOT NULL REFERENCES organizations(id),
  id                  uuid NOT NULL DEFAULT gen_random_uuid(),
  provider            text NOT NULL CHECK (provider IN ('youtube')),
  external_account_id text NOT NULL,      -- YouTube channel id
  display_name        text NOT NULL,
  scopes              text[] NOT NULL,
  token_ciphertext    text,               -- AES-256-GCM sealed {access_token, refresh_token}; NULL once disconnected
  token_key_id        text,
  access_expires_at   timestamptz,
  status              text NOT NULL CHECK (status IN ('connected','needs_reauth','disconnected')),
  connected_by        uuid REFERENCES users(id),
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now(),
  disconnected_at     timestamptz,
  PRIMARY KEY (organization_id, id),
  UNIQUE (organization_id, provider, external_account_id),
  CHECK (status = 'disconnected' OR token_ciphertext IS NOT NULL)
);

-- ---------------------------------------------------------------- publish tasks
CREATE TABLE publish_tasks (
  organization_id   uuid NOT NULL REFERENCES organizations(id),
  id                uuid NOT NULL DEFAULT gen_random_uuid(),
  export_id         uuid NOT NULL,
  clip_id           uuid NOT NULL,
  revision          int  NOT NULL,          -- exact export revision snapshot
  account_id        uuid NOT NULL,
  metadata          jsonb NOT NULL,         -- {title, description, privacy}
  state             text NOT NULL CHECK (state IN ('DRAFT','APPROVED','SCHEDULED','UPLOADING','PLATFORM_PROCESSING','PUBLISHED',
                                                   'NEEDS_REAUTH','RETRY_WAIT','FAILED','CANCELED','UNKNOWN_EXTERNAL_RESULT')),
  approved_by       uuid REFERENCES users(id),
  approved_at       timestamptz,
  scheduled_at      timestamptz,            -- UTC instant
  timezone          text,                   -- original IANA zone
  scheduled_local   text,                   -- wall-clock time as entered, e.g. 2026-12-04T09:30
  upload_session    text,                   -- sealed resumable-upload session URI (a bearer capability)
  upload_bytes      bigint,
  upload_acked      bigint NOT NULL DEFAULT 0, -- bytes YouTube confirmed (308 Range)
  final_chunk_sent  boolean NOT NULL DEFAULT false, -- set BEFORE the last chunk goes out: after that, a lost reply may mean a video exists
  external_id       text,                   -- YouTube video id, stored as soon as it is known
  external_url      text,
  poll_count        int NOT NULL DEFAULT 0,
  last_error        jsonb,
  published_at      timestamptz,
  created_by        uuid REFERENCES users(id),
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (organization_id, id),
  FOREIGN KEY (organization_id, export_id) REFERENCES exports(organization_id, id),
  FOREIGN KEY (organization_id, account_id) REFERENCES social_accounts(organization_id, id)
);
CREATE INDEX publish_tasks_by_org ON publish_tasks (organization_id, created_at DESC, id DESC);
CREATE UNIQUE INDEX publish_tasks_external ON publish_tasks (account_id, external_id) WHERE external_id IS NOT NULL;

ALTER TABLE jobs DROP CONSTRAINT jobs_type_check;
ALTER TABLE jobs ADD CONSTRAINT jobs_type_check
  CHECK (type IN ('asset.probe','project.analyze','clip.preview','export.render','cleanup','publish.upload'));
