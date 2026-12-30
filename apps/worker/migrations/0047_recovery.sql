-- Permanent deletion claims survive partial R2 failures. Retrying deletion is idempotent.
ALTER TABLE assets ADD COLUMN purge_claimed INTEGER NOT NULL DEFAULT 0;
ALTER TABLE trash_purge ADD COLUMN progress_at INTEGER NOT NULL DEFAULT 0;
ALTER TABLE trash_purge ADD COLUMN failures INTEGER NOT NULL DEFAULT 0;
ALTER TABLE face_rebuilds ADD COLUMN rollback_after TEXT;
ALTER TABLE face_rebuilds ADD COLUMN restored INTEGER NOT NULL DEFAULT 0;
ALTER TABLE face_rebuilds ADD COLUMN skipped INTEGER NOT NULL DEFAULT 0;
ALTER TABLE face_rebuilds ADD COLUMN busy_until INTEGER NOT NULL DEFAULT 0;
