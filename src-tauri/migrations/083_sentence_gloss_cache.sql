-- 英文书难句译文：按章节分块缓存大模型挑出的难句和译文。
-- 和 pregloss_cache 同样的键：分块内容哈希 + 提示词版本，重读同一块不再花钱。
-- 一块里没有难句也存一行空列表，免得每次打开都再问一遍。不同步，换设备重新生成。
CREATE TABLE IF NOT EXISTS sentence_gloss_cache (
  book_id TEXT NOT NULL REFERENCES books(id) ON DELETE CASCADE,
  section_index INTEGER NOT NULL,
  chunk_hash TEXT NOT NULL,
  prompt_version INTEGER NOT NULL,
  chunk_char_start INTEGER,
  items_json TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (book_id, section_index, chunk_hash, prompt_version)
);
