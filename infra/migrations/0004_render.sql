-- M3: previews and exports.
ALTER TABLE exports ADD COLUMN cache_key text;
ALTER TABLE exports ADD COLUMN verification jsonb;          -- probe/decode results of the delivered file
ALTER TABLE exports ADD COLUMN reused_from uuid;            -- export whose identical render was reused
CREATE INDEX exports_cache ON exports (organization_id, cache_key) WHERE state = 'READY' AND deleted_at IS NULL;
CREATE INDEX exports_by_clip ON exports (organization_id, clip_id, created_at DESC) WHERE deleted_at IS NULL;
