-- 原图压缩支持 PNG（转为同尺寸 WebP）：候选部分索引同时覆盖 JPEG 和 PNG。
-- 新索引仍兼容只查 JPEG 的旧代码；已压缩 / 不压缩索引本来就和 MIME 无关，不用改。
DROP INDEX asset_files_compress;
CREATE INDEX asset_files_compress ON asset_files(size DESC, id)
  WHERE role = 'original' AND mime IN ('image/jpeg', 'image/png') AND compress_state IS NULL;
