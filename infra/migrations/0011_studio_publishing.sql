-- A post references either an immutable export revision or a validated Studio MP4.
ALTER TABLE publish_tasks
  ADD COLUMN asset_id uuid,
  ADD FOREIGN KEY (organization_id, asset_id) REFERENCES assets(organization_id, id),
  ALTER COLUMN export_id DROP NOT NULL,
  ALTER COLUMN clip_id DROP NOT NULL,
  ALTER COLUMN revision DROP NOT NULL,
  ADD CHECK (
    (asset_id IS NULL AND export_id IS NOT NULL AND clip_id IS NOT NULL AND revision IS NOT NULL)
    OR (asset_id IS NOT NULL AND export_id IS NULL AND clip_id IS NULL AND revision IS NULL)
  );
