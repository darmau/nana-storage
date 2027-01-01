-- NULL tag disables binding. NULL threshold applies the tag only to confirmed positives.
ALTER TABLE smart_sets ADD COLUMN tag TEXT;
ALTER TABLE smart_sets ADD COLUMN auto_threshold REAL CHECK (auto_threshold BETWEEN 0.3 AND 1);
ALTER TABLE smart_sets ADD COLUMN review_threshold REAL NOT NULL DEFAULT 0.6 CHECK (review_threshold BETWEEN 0.3 AND 1);
