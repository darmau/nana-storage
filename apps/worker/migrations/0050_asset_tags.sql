-- Tags are independent of descriptions. Keep the canonical array on the asset
-- and an exact-match inverted index, maintained atomically by a trigger.
ALTER TABLE assets ADD COLUMN tags_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(tags_json) AND json_type(tags_json) = 'array');
CREATE TABLE asset_tags (
  asset_id TEXT NOT NULL REFERENCES assets(id) ON DELETE CASCADE,
  tag TEXT NOT NULL,
  PRIMARY KEY (asset_id, tag)
);
CREATE INDEX asset_tags_tag_asset ON asset_tags(tag, asset_id);
CREATE TRIGGER asset_tags_update AFTER UPDATE OF tags_json ON assets
WHEN NEW.tags_json != OLD.tags_json
BEGIN
  DELETE FROM asset_tags WHERE asset_id = NEW.id AND tag NOT IN (SELECT value FROM json_each(NEW.tags_json));
  INSERT OR IGNORE INTO asset_tags(asset_id, tag) SELECT NEW.id, value FROM json_each(NEW.tags_json);
END;
CREATE TRIGGER asset_tags_insert AFTER INSERT ON assets
WHEN NEW.tags_json != '[]'
BEGIN
  INSERT OR IGNORE INTO asset_tags(asset_id, tag) SELECT NEW.id, value FROM json_each(NEW.tags_json);
END;
