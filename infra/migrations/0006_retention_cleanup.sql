-- M5: retention, source deletion and physical cleanup.
-- Soft deletion (deleted_at) already removes access immediately; purged_at records that the sweeper removed the bytes.
ALTER TABLE assets   ADD COLUMN deletion_reason text CHECK (deletion_reason IN ('user', 'retention', 'upload_abandoned', 'upload_expired')),
                     ADD COLUMN purged_at timestamptz;
ALTER TABLE projects ADD COLUMN purged_at timestamptz;
ALTER TABLE exports  ADD COLUMN purged_at timestamptz;

CREATE INDEX assets_retention_due ON assets (retention_until) WHERE deleted_at IS NULL;
CREATE INDEX assets_purge_due ON assets (deleted_at) WHERE deleted_at IS NOT NULL AND purged_at IS NULL;
CREATE INDEX projects_purge_due ON projects (deleted_at) WHERE deleted_at IS NOT NULL AND purged_at IS NULL;

-- When a source is deleted (by the user or by retention), everything still waiting on it stops with a visible reason:
-- queued work is canceled, queued exports fail, pending previews fail, and projects still processing end as FAILED
-- (or READY when only previews were outstanding). Rendered exports stay downloadable. Shared by the API and the sweeper.
CREATE FUNCTION settle_after_source_deleted(p_org uuid, p_asset uuid, p_reason text) RETURNS int LANGUAGE plpgsql AS $$
DECLARE
  msg text := CASE p_reason WHEN 'retention' THEN 'The source video reached the end of its retention period and was deleted.'
                            ELSE 'The source video was deleted.' END;
  n int;
BEGIN
  UPDATE jobs j SET state = 'CANCELED', finished_at = now(), updated_at = now(),
                    error = jsonb_build_object('code', 'source.deleted', 'message', msg, 'retryable', false)
  WHERE j.organization_id = p_org AND j.state IN ('QUEUED', 'RETRY_WAIT') AND (
        j.resource_id = p_asset
     OR j.resource_id IN (SELECT id FROM projects WHERE organization_id = p_org AND asset_id = p_asset)
     OR j.resource_id IN (SELECT c.id FROM clips c JOIN projects p ON p.organization_id = c.organization_id AND p.id = c.project_id
                          WHERE p.organization_id = p_org AND p.asset_id = p_asset)
     OR j.resource_id IN (SELECT e.id FROM exports e JOIN clips c ON c.organization_id = e.organization_id AND c.id = e.clip_id
                          JOIN projects p ON p.organization_id = c.organization_id AND p.id = c.project_id
                          WHERE p.organization_id = p_org AND p.asset_id = p_asset));

  UPDATE exports e SET state = 'FAILED', failure = jsonb_build_object('code', 'source.deleted', 'message', msg), updated_at = now()
  FROM clips c JOIN projects p ON p.organization_id = c.organization_id AND p.id = c.project_id
  WHERE e.organization_id = p_org AND c.organization_id = e.organization_id AND c.id = e.clip_id
    AND p.asset_id = p_asset AND e.state = 'QUEUED' AND e.deleted_at IS NULL;

  UPDATE clips c SET preview_state = 'FAILED', updated_at = now(),
         preview = COALESCE(c.preview, '{}'::jsonb) || jsonb_build_object('error', jsonb_build_object('code', 'source.deleted', 'message', msg, 'revision', c.current_revision))
  FROM projects p
  WHERE c.organization_id = p_org AND p.organization_id = c.organization_id AND p.id = c.project_id
    AND p.asset_id = p_asset AND c.preview_state = 'PENDING' AND c.deleted_at IS NULL;

  WITH changed AS (
    UPDATE projects SET
      state = CASE WHEN state = 'PREVIEWING' THEN 'READY' WHEN state = 'CANCEL_REQUESTED' THEN 'CANCELED' ELSE 'FAILED' END,
      failure = CASE WHEN state IN ('QUEUED', 'ANALYZING', 'CURATING') THEN jsonb_build_object('code', 'source.deleted', 'message', msg) ELSE failure END,
      stage_detail = CASE WHEN state = 'PREVIEWING' THEN stage_detail || jsonb_build_object('note', msg) ELSE stage_detail END,
      updated_at = now()
    WHERE organization_id = p_org AND asset_id = p_asset AND deleted_at IS NULL
      AND state IN ('QUEUED', 'ANALYZING', 'CURATING', 'PREVIEWING', 'CANCEL_REQUESTED')
    RETURNING id, state)
  INSERT INTO outbox_events (organization_id, topic, resource_type, resource_id, payload)
  SELECT p_org, 'project.' || lower(state), 'project', id, jsonb_build_object('state', state, 'reason', 'source.deleted') FROM changed;
  GET DIAGNOSTICS n = ROW_COUNT;

  INSERT INTO outbox_events (organization_id, topic, resource_type, resource_id, payload)
  VALUES (p_org, 'asset.deleted', 'asset', p_asset, jsonb_build_object('reason', p_reason));
  RETURN n;
END $$;
