-- 全库整理准备阶段改为按人物顺序扫描，并持久化游标。
-- 旧查询每批都扫整个 assets 再排序；四十万张脸时会超过 D1 单条查询 30 秒上限。
ALTER TABLE face_rebuild_people ADD COLUMN prepared_after TEXT;
ALTER TABLE face_rebuild_people ADD COLUMN prepared_done INTEGER NOT NULL DEFAULT 0;
ALTER TABLE face_rebuilds ADD COLUMN unassigned_after TEXT;
ALTER TABLE face_rebuilds ADD COLUMN unassigned_done INTEGER NOT NULL DEFAULT 0;

-- person_id + id 同时覆盖人物内和未归类人脸的游标扫描，避免临时排序。
CREATE INDEX faces_person_prepare ON faces(person_id, id);

-- 未完成的人物仍按收藏、命名、照片数的原优先级出队。
DROP INDEX face_rebuild_people_queue;
CREATE INDEX face_rebuild_people_queue
  ON face_rebuild_people(run_id, prepared_done, priority, person_count DESC, person_id);
