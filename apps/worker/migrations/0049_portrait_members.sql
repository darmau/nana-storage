-- Face clusters can disappear during a rebuild. Only their suggestion links expire.
CREATE TABLE portrait_sources (
 person_id TEXT PRIMARY KEY REFERENCES people(id) ON DELETE CASCADE,
 portrait_id TEXT NOT NULL REFERENCES portraits(id) ON DELETE CASCADE
);
CREATE INDEX portrait_sources_by_portrait ON portrait_sources(portrait_id);
CREATE TABLE portrait_members (
 portrait_id TEXT NOT NULL REFERENCES portraits(id) ON DELETE CASCADE,
 asset_id TEXT NOT NULL REFERENCES assets(id) ON DELETE CASCADE,
 included INTEGER NOT NULL CHECK(included IN (0,1)),
 PRIMARY KEY(portrait_id,asset_id)
);
CREATE INDEX portrait_members_by_asset ON portrait_members(asset_id);
