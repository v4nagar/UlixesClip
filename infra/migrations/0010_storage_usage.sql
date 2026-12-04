-- Storage usage, measured by the sweeper from the storage backend itself (local directory or S3 bucket).
-- POST /v1/uploads refuses a new upload when the last measurement plus uploads started since then plus the new file
-- would exceed STORAGE_QUOTA_GB (D-042). One row for the whole installation.
CREATE TABLE storage_usage (
  id           int PRIMARY KEY CHECK (id = 1),
  driver       text NOT NULL,
  used_bytes   bigint NOT NULL CHECK (used_bytes >= 0),
  object_count bigint NOT NULL CHECK (object_count >= 0),
  measured_at  timestamptz NOT NULL
);

-- Finds the uploads started after the last measurement quickly.
CREATE INDEX upload_sessions_created_at ON upload_sessions (created_at);
