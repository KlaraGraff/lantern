# Discussion answers that survive a cut: kept as they arrive, picked up again

Status: F1 in progress (this branch). F2 waits for E1 (error classes) to merge.
Decision: maple, 2026-12-05, audit item 3 — 「网络恢复后自动续上……像 ChatGPT、Claude 那样重开也能看到」.
Proposal: https://claude.ai/artifact/DAVFkAejC2fVRRAGTAuDZx (第 3 条). Audit: item 3.

## Problem

A discussion answer lived only in the webview while it streamed. `useAiChat` saved it once,
when the provider confirmed the end of the stream. So:

- a stream that broke after some text left the half answer on screen, looking complete, and
  never saved it — reopening the discussion lost it;
- leaving the reader, switching discussion or starting a new one cancelled the request;
- quitting mid-answer lost everything written so far.

## What changes (F1)

The backend owns a discussion answer from the first token to the moment it settles.

| Moment | Where the answer is | Synced? |
| --- | --- | --- |
| Writing | `chat_answer_drafts` (local table, migration 091), written about every 1.5 s, plus the live copy in memory | No |
| Finished | `chat_messages`, one `chat.message.add` (or `.replace` for a re-answer / a continuation) | Once |
| Cut off (error, Stop, app quit) | `chat_messages` with `metadata.incomplete` = why, same single event | Once |

- **Closing is not stopping.** Unmounting the panel, leaving the reader, switching or starting
  a discussion only stops listening. Only Stop (`ai_chat_stop`) and deleting the discussion end
  the request.
- **Picking up again.** `ai_chat_answer_snapshot(chatId)` returns the answer being written in
  that discussion (text so far, sequence number, request id). The hook listens on
  `ai-stream-chunk-{requestId}`, reads the snapshot, and applies only events with a higher
  `seq`. Every forwarded chunk carries `seq`; the last one carries the settled message id,
  metadata and full text, so the webview ends up holding exactly what was stored. The snapshot
  only ever reports the last event already sent: the final event is numbered after the answer
  is stored and has left the registry, so a look taken while it is being stored still takes it.
- **Quit mid-answer.** At start, drafts still marked writing are settled as cut off
  (`incomplete: "interrupted"`): 「上次没写完 · 接着写」. A new answer that had not written a
  word yet (a thinking model can take a while) stores no message and sends no event; its draft
  stays as a local mark (`state = 'unanswered'`), the snapshot returns it with `writing: false`,
  and the panel shows an empty answer with the same row under the question. Its 接着写 asks the
  question again. The mark goes when the next answer in that discussion starts, with the
  discussion, or after 30 days.
- **One answer per discussion at a time.** `ai_chat` claims the discussion before it routes
  (another request there is refused with `AI_CHAT_ANSWER_BUSY`), and the composer stays locked
  until the final event, so a new question is never stored before the answer it follows. Two
  views can show one discussion (the reader's panel and the discussion page): before it saves
  a question, `send` looks at the snapshot, and if another view's answer is being written it
  saves nothing, picks that answer up, and the question goes back into the composer.
- **Continue (接着写).** Offered on a cut-off answer that is the last message. The request is the
  one the answer was written from (kept in its draft row while the message is incomplete), or a
  fresh route when that is gone (another device), plus the text so far and an instruction to
  carry on from the exact point. The first characters of the continuation are held back only
  while they could still be a repeat of the end of the text so far (at most 200), then the
  repeat is cut and the rest shows at once. The message is then replaced, with the marker
  removed when it finished. A continuation that ends normally with nothing new (or only a
  repeat) finds the answer already whole: the marker goes all the same.
- **Too long.** Peers refuse a `chat.message.replace` over 128 KiB, and any answer may later be
  continued or asked again, so no answer is stored longer: what was written past that is cut
  (never the text being continued) and the answer is marked `too_long`
  (「回答太长，后面的没能存下」), with no 接着写.
- **Stop.** Keeps what was written, marked `stopped` (a re-answer that is stopped puts the old
  answer back, as before). Pressed while the route is still being chosen, it ends the answer at
  once. The webview waits for the final event; if none comes within 5 s it reads the discussion
  back from storage.
- **A re-answer that breaks** keeps its new text, marked `dropped`, rather than the old answer:
  it is what the reader asked for, and 接着写 finishes it.
- **Deleting a discussion** ends its live answer, keeping nothing; an answer whose discussion
  was deleted on another device is dropped when it settles.

`metadata.incomplete` is a key inside the message's metadata string, so the sync wire does not
change (no version bump). Builds without this change show the text without the marker.

## F2 (after E1)

- Tell a dropped network apart from the service ending the stream (E1's classes).
- Network gone: 「网断了，连上后自动接着写」; watch for it to return (system events plus a light
  probe of the service address, backing off, capped) and continue by itself.
- Service ended the stream: continue once on its own, then say why.
- Three failed continuations in a row: stop, say why, offer 接着写.
- Exact prefix continuation where the service supports it: DeepSeek's Chat Prefix Completion
  (`/beta`, `prefix: true`), Anthropic's prefilled assistant turn. Others keep the prompt form.

## Checks

- Rust: settle paths (finished, error with and without text, Stop, re-answer, continuation,
  a continuation with nothing new, too long), startup recovery, overlap trimming, one sync
  event per answer and none while writing, a snapshot taken while the answer is being stored.
- Hook (`tests/ai-chat-session.test.ts`): closing does not cancel, reattach applies only newer
  events, final event replaces the text, Stop waits for the final event, a question to a
  discussion another view is answering is not saved, a `too_long` answer is not continued.
- Real app on Linux with the audit's fake AI service: `drop` mid-answer, close and reopen the
  panel mid-answer, quit mid-answer (with and without text) and relaunch; with sync queued
  (`.sync_setting` pointing at a folder that is not there), `_pending_publish` holds one event
  per settled answer.
- Browser harness: `?cutoff=dropped` (or `stopped`, `interrupted`) ends the sample discussion on
  a cut-off answer, for the row and 接着写.

## Design prompt

The cut-off line reuses the spoiler notice's row under an answer: a caption in muted ink stating
what happened (「没写完，回答中途断了」 / 「上次没写完」 / 「已停下」, the Stop button's own word), and on the last answer a
quiet amber text action 「接着写」 at the end of the row. No new colour, icon or container; light
and dark the same way; one line on a phone.
