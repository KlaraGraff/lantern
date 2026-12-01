-- 生词「确认收藏」的时间（issue #68）。
--
-- 学习统计里的「新存的词」原来按 created_at 算，但 created_at 是这个词第一次
-- 被查、进观察区（watchlist，migration 044）的时间；第三次查词或手动收藏才把它
-- 提升为 confirmed。先查过、后来才收藏的词因此被算到了第一次查词那天。
--
-- 规则只有一条，由下面三个触发器维护，所有写入路径（本机命令、MCP、同步回放、
-- 快照恢复）都一样，不需要每处代码自己记得写：
--   confirmed 的行一定有 confirmed_at；watchlist 的行一定没有。
-- - 直接以 confirmed 插入：confirmed_at = created_at。
-- - 从 watchlist 提升：confirmed_at = 这次提升写入的 updated_at。提升在同步里是
--   `vocab.list_status.set`，本机写入和对端回放用的是同一个事件时间戳，所以各台
--   设备算出同一个值，不需要新的同步事件。
-- - 退回 watchlist：清空。
-- 写入时已经带了 confirmed_at（快照恢复）就用带来的值。
--
-- 已有数据：没有记录过提升时间，只能按 created_at 回填，和升级前的统计结果一致。
-- 只加可空列、回填、建触发器，不删数据、不改其他列；旧版本 App 不认识这一列，
-- 读写都不受影响。

ALTER TABLE vocab_words ADD COLUMN confirmed_at INTEGER;

UPDATE vocab_words SET confirmed_at = created_at
 WHERE list_status = 'confirmed' AND confirmed_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_vocab_words_confirmed_at
  ON vocab_words(confirmed_at) WHERE confirmed_at IS NOT NULL;

CREATE TRIGGER IF NOT EXISTS vocab_words_confirmed_at_insert
AFTER INSERT ON vocab_words
WHEN NEW.list_status = 'confirmed' AND NEW.confirmed_at IS NULL
BEGIN
  UPDATE vocab_words SET confirmed_at = NEW.created_at WHERE id = NEW.id;
END;

CREATE TRIGGER IF NOT EXISTS vocab_words_confirmed_at_promote
AFTER UPDATE OF list_status ON vocab_words
WHEN NEW.list_status = 'confirmed' AND NEW.confirmed_at IS NULL
BEGIN
  UPDATE vocab_words SET confirmed_at = NEW.updated_at WHERE id = NEW.id;
END;

CREATE TRIGGER IF NOT EXISTS vocab_words_confirmed_at_demote
AFTER UPDATE OF list_status ON vocab_words
WHEN NEW.list_status <> 'confirmed' AND NEW.confirmed_at IS NOT NULL
BEGIN
  UPDATE vocab_words SET confirmed_at = NULL WHERE id = NEW.id;
END;
