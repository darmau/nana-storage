-- 人物整理：用户重新确认的可信代表脸（锚点），以及每次整理之前的归属快照。
-- 不重新计算人脸向量，也不删除照片；旧代码不读这些表，可以兼容部署期间的新旧版本。
CREATE TABLE face_anchors (
  face_id    TEXT PRIMARY KEY REFERENCES faces(id) ON DELETE CASCADE,
  person_id  TEXT NOT NULL REFERENCES people(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL
);
CREATE INDEX face_anchors_person ON face_anchors(person_id, face_id);

CREATE TABLE face_cleanups (
  id          TEXT PRIMARY KEY,
  person_id   TEXT NOT NULL REFERENCES people(id) ON DELETE CASCADE,
  created_at  INTEGER NOT NULL,
  reverted_at INTEGER
);
CREATE INDEX face_cleanups_person ON face_cleanups(person_id, created_at DESC);

-- 每次整理同时记录新增锚点和移出成员之前的完整状态。
-- previous_anchor_person_id 为 NULL 表示这张脸以前不是任何人物的锚点；
-- reject_existed 用来准确恢复本次整理新增或删除的 face_rejects。
CREATE TABLE face_cleanup_changes (
  cleanup_id               TEXT NOT NULL REFERENCES face_cleanups(id) ON DELETE CASCADE,
  face_id                  TEXT NOT NULL REFERENCES faces(id) ON DELETE CASCADE,
  action                   TEXT NOT NULL CHECK (action IN ('anchor', 'remove')),
  previous_person_id       TEXT,
  previous_assigned        INTEGER NOT NULL,
  previous_state           INTEGER NOT NULL,
  previous_anchor_person_id TEXT,
  reject_existed           INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (cleanup_id, face_id)
);
CREATE INDEX face_cleanup_changes_face ON face_cleanup_changes(face_id);
