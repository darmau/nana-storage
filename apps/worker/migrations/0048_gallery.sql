-- Manual collections survive face index rebuilds. No changes to assets.
CREATE TABLE portraits (id TEXT PRIMARY KEY, name TEXT NOT NULL);
CREATE TABLE portrait_folders (
 portrait_id TEXT NOT NULL REFERENCES portraits(id) ON DELETE CASCADE,
 folder_id TEXT NOT NULL REFERENCES folders(id) ON DELETE CASCADE,
 recursive INTEGER NOT NULL DEFAULT 1,
 PRIMARY KEY(portrait_id, folder_id)
);
CREATE INDEX portrait_folder ON portrait_folders(folder_id);
CREATE TABLE gallery_visits (
 path TEXT PRIMARY KEY, label TEXT NOT NULL, asset_id TEXT REFERENCES assets(id) ON DELETE SET NULL,
 position INTEGER NOT NULL DEFAULT 0, visited INTEGER NOT NULL, visits INTEGER NOT NULL DEFAULT 1, pinned INTEGER NOT NULL DEFAULT 0
);
