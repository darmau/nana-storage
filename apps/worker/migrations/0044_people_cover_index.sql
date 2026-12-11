-- 人物封面按人物直接取最佳的一张，不再对整库人脸做窗口排序。
-- 顺序与 covers() 的自动封面规则一致：人工确认优先，然后按画质，最后按 id 保持稳定。
CREATE INDEX faces_person_cover ON faces(
  person_id,
  assigned DESC,
  px * score * MIN(sharpness, 200) DESC,
  id
);
