-- 新版压缩使用任意长边上限；compress_target 保留旧版“总像素上限”，不能原地改写：
-- 迁移先于新代码部署，旧代码在部署窗口内仍然要能正确处理已经排队的任务。
ALTER TABLE asset_files ADD COLUMN compress_edge INTEGER;
