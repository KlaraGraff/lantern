-- Migration 091 — discussion answers that survive a cut.
--
-- A discussion answer is written here while it streams, about every 1.5 s,
-- and only reaches `chat_messages` (and the sync log) once it settles:
-- finished, or cut off and marked `incomplete` in its metadata. This table is
-- local to the device. It never enters a sync event or a snapshot: a peer that
-- received a half-written row would keep it for ever, because `chat.message.add`
-- is insert-or-ignore.
--
-- `message_id` is the `chat_messages` row the answer becomes (a new id, or the
-- answer being replaced or continued). `state`:
--   'writing'    a request is live. A row still writing at launch is an answer
--                the app quit in the middle of, settled then as "interrupted".
--   'cut'        settled cut off. The row keeps `request` (the exact messages
--                the answer was written from) so 接着写 can continue it against
--                the same sources; `content` is emptied, the message has it.
--   'unanswered' the app quit before a new answer wrote anything: no message
--                exists, and the discussion offers 接着写 under the question,
--                on this device only, until the next answer in it starts.
-- A row is deleted when its answer finishes, when the next answer in its
-- discussion starts (for 'unanswered'), or by the startup sweep once it can no
-- longer be used.
CREATE TABLE IF NOT EXISTS chat_answer_drafts (
    message_id TEXT PRIMARY KEY,
    chat_id TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('new', 'replace', 'continue')),
    request_id TEXT NOT NULL,
    content TEXT NOT NULL DEFAULT '',
    reasoning TEXT NOT NULL DEFAULT '',
    metadata TEXT,
    request TEXT,
    state TEXT NOT NULL DEFAULT 'writing' CHECK (state IN ('writing', 'cut', 'unanswered')),
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_chat_answer_drafts_chat ON chat_answer_drafts(chat_id);
