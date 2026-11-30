-- 预注的读者反馈和内部水平估计。
-- 反馈按（词元、义项）记：熟词僻义和常用义分开，点「这个我会」不会把生僻用法一起藏掉。
-- 只调内部估计，永远不写 settings.cefr_level。
CREATE TABLE IF NOT EXISTS pregloss_feedback (
  lemma TEXT NOT NULL,
  sense TEXT NOT NULL DEFAULT '',
  known INTEGER NOT NULL,
  source TEXT NOT NULL,
  book_id TEXT,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (lemma, sense)
);

CREATE TABLE IF NOT EXISTS pregloss_estimate (
  language TEXT PRIMARY KEY,
  theta REAL NOT NULL,
  evidence INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
