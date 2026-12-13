-- 清空回收站的进行中状态：用户点“清空回收站”时写一行 cutoff（= 点击时刻），
-- 之后独立的 nana-purge 队列逐批删除 deleted_at <= cutoff 的条目，全部删完后删掉这一行。
-- 单行（id 恒为 1）：存在即表示“清空进行中”。cutoff 同时决定回收站列表里哪些条目置灰（deleted_at <= cutoff）。
-- 不依赖任何定时器：队列消息由用户点击时一次性投递，消费者逐批处理，没有自我触发、没有循环。
CREATE TABLE trash_purge (
  id         INTEGER PRIMARY KEY CHECK (id = 1),
  cutoff     INTEGER NOT NULL,
  started_at INTEGER NOT NULL
);
