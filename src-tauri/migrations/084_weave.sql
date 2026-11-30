-- 中文书里换英文词：按章节分块缓存大模型返回的候选超集（中文片段 → 英文）。
-- 键同 pregloss_cache：分块内容哈希 + 提示词版本，书改了或提示词升级自然失效。
-- 不同步，换设备重新生成。
CREATE TABLE IF NOT EXISTS weave_cache (
  book_id TEXT NOT NULL REFERENCES books(id) ON DELETE CASCADE,
  section_index INTEGER NOT NULL,
  chunk_hash TEXT NOT NULL,
  prompt_version INTEGER NOT NULL,
  chunk_char_start INTEGER,
  items_json TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (book_id, section_index, chunk_hash, prompt_version)
);

-- 新词「全书只带一次中文」的那一处：第一次换上它的章节和那个中文片段的第几次出现。
-- 先到先得，之后不改。本机记录，不同步。
CREATE TABLE IF NOT EXISTS weave_anchor (
  book_id TEXT NOT NULL REFERENCES books(id) ON DELETE CASCADE,
  lemma TEXT NOT NULL,
  quote TEXT NOT NULL,
  section_index INTEGER NOT NULL,
  ordinal INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (book_id, lemma)
);
