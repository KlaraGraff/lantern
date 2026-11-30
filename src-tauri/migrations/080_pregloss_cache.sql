-- 英文书难词预注：按章节分块缓存大模型返回的候选超集。
-- 键里带分块内容哈希和提示词版本：书改了或提示词升级都自然失效，重读同一块不再花钱。
-- 不同步（同 explanations 的缓存），换设备重新生成。
CREATE TABLE IF NOT EXISTS pregloss_cache (
  book_id TEXT NOT NULL REFERENCES books(id) ON DELETE CASCADE,
  section_index INTEGER NOT NULL,
  chunk_hash TEXT NOT NULL,
  prompt_version INTEGER NOT NULL,
  chunk_char_start INTEGER,
  items_json TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (book_id, section_index, chunk_hash, prompt_version)
);
