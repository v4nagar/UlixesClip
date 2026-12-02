-- Track completion attempts so a crashed /complete can be safely retried, and part counts for resumable uploads.
ALTER TABLE upload_sessions ADD COLUMN part_count int NOT NULL DEFAULT 1 CHECK (part_count > 0);
ALTER TABLE upload_sessions ADD COLUMN updated_at timestamptz NOT NULL DEFAULT now();
ALTER TABLE upload_sessions ADD COLUMN job_id uuid;

-- Fast lookup of a project's / asset's events for polling.
CREATE INDEX IF NOT EXISTS jobs_by_type_state ON jobs (type, state);
