-- M4: reversible editor. Revisions record what produced them so undo/redo targets can be derived from immutable history.
ALTER TABLE clip_revisions
  ADD COLUMN base_revision int CHECK (base_revision > 0),
  ADD COLUMN restored_from int CHECK (restored_from > 0),
  ADD COLUMN operation     jsonb;   -- the validated typed operation (type + payload), for history display and audit

ALTER TABLE clip_revisions
  ADD CONSTRAINT clip_revisions_base_precedes CHECK (base_revision IS NULL OR base_revision < revision),
  ADD CONSTRAINT clip_revisions_restore_precedes CHECK (restored_from IS NULL OR restored_from < revision);
