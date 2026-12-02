-- M2: clip suggestion details and analysis caching.
ALTER TABLE clips ADD COLUMN source_start_us bigint;
ALTER TABLE clips ADD COLUMN source_end_us bigint;
ALTER TABLE clips ADD COLUMN score_details jsonb NOT NULL DEFAULT '{}'::jsonb;   -- features, weights, evidence word ids
ALTER TABLE clips ADD COLUMN transcript_version_id uuid;
ALTER TABLE clips ADD CONSTRAINT clips_interval CHECK (source_end_us IS NULL OR source_end_us > source_start_us);

-- Reuse verified transcripts for identical (tenant, source checksum, interval, model, language) inputs.
CREATE INDEX analysis_runs_cache ON analysis_runs (organization_id, input_hash) WHERE status = 'SUCCEEDED';
