-- 全库人物归属重建：复用现有 faces.embedding，不重跑人脸模型。
-- 一次运行先分批保存快照，再按人物优先级重建；paused_from 用来准确恢复 preparing / running。
CREATE TABLE face_rebuilds (
  id           TEXT PRIMARY KEY,
  status       TEXT NOT NULL CHECK (status IN ('preparing', 'running', 'paused', 'done', 'reverted')),
  paused_from  TEXT CHECK (paused_from IN ('preparing', 'running')),
  total        INTEGER NOT NULL DEFAULT 0,
  processed    INTEGER NOT NULL DEFAULT 0,
  created_at   INTEGER NOT NULL,
  updated_at   INTEGER NOT NULL,
  completed_at INTEGER,
  reverted_at  INTEGER
);
CREATE INDEX face_rebuilds_latest ON face_rebuilds(created_at DESC);

-- 运行开始时的人物优先级和照片数。准备期间成员逐渐移出，原始统计仍保持不变。
CREATE TABLE face_rebuild_people (
  run_id       TEXT NOT NULL REFERENCES face_rebuilds(id) ON DELETE CASCADE,
  person_id    TEXT NOT NULL REFERENCES people(id) ON DELETE CASCADE,
  priority     INTEGER NOT NULL,
  person_count INTEGER NOT NULL,
  PRIMARY KEY (run_id, person_id)
);
CREATE INDEX face_rebuild_people_queue ON face_rebuild_people(run_id, priority, person_count DESC, person_id);

-- 没有手动标注或可信锚点的旧人物，只保留最多三张高质量自动成员作为身份种子。
-- 其他自动成员都重新竞争，避免旧的整组错误归属原样复制到新结果里。
CREATE TABLE face_rebuild_seeds (
  run_id  TEXT NOT NULL REFERENCES face_rebuilds(id) ON DELETE CASCADE,
  face_id TEXT NOT NULL REFERENCES faces(id) ON DELETE CASCADE,
  PRIMARY KEY (run_id, face_id)
);

-- 每张被重置的脸同时是回滚快照和优先队列。processed = 1 只表示已做过本轮识别，
-- 推迟的脸仍沿用现有 faces.state，由 Cron 做最后处理。
CREATE TABLE face_rebuild_faces (
  run_id            TEXT NOT NULL REFERENCES face_rebuilds(id) ON DELETE CASCADE,
  face_id           TEXT NOT NULL REFERENCES faces(id) ON DELETE CASCADE,
  previous_person_id TEXT,
  previous_assigned INTEGER NOT NULL,
  previous_state    INTEGER NOT NULL,
  priority          INTEGER NOT NULL,
  person_count      INTEGER NOT NULL DEFAULT 0,
  processed         INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (run_id, face_id)
);
CREATE INDEX face_rebuild_faces_queue ON face_rebuild_faces(run_id, processed, priority, person_count DESC, face_id);
