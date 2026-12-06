# Discussion answers that survive a cut: kept as they arrive, picked up again

Status: F1 shipped (#323). F2 in progress (this branch), on E1's error classes (#317).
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

## F2: a cut answer waits for its service and carries on by itself

Decision (proposal item 3): no 「再试一次」 while the network is out. The answer says
「网断了，连上后自动接着写」 and carries on once the network is back; a service that ends the
stream itself is asked once more at once, and only then does the answer stop and say why.

### The loop

`launch` no longer streams once. For a streamed answer (`AnswerWork::Stream`; a vocabulary scan
is written whole and keeps one attempt) it runs `write_answer`, a loop of attempts:

1. **Attempt.** The first attempt sends the request as it came. Every later one sends the same
   request followed by the text written so far (`continuation_messages`), with
   `AiRetryMode::Manual`: our own failure just rested the service, and the continuation should
   go to the reader's own route head, not to whichever model is not resting. The request id
   stays the same, so Stop, the snapshot and the event channel do not change; each attempt
   registers it again (a Stop in between is pending and stops the attempt at once).
2. **Ended.** Success, Stop, the discussion deleted, or the provider having said it was done:
   leave the loop and settle as F1 does.
3. **Not a cut.** Only a broken connection is resumed: E1's `network`, `interrupted`, `timeout`
   (the first-byte, idle and total timeouts) and `provider_5xx`. Anything else (quota, key,
   model, request, protocol, policy, …) settles at once, as in F1.
4. **Count.** An attempt that wrote nothing new is a failure. One that wrote something before it
   broke is not: it resets the count to zero. Three failures in a row and the answer stops
   (`dropped`), saying why.
5. **Which side broke.** Probe the service the next attempt goes to
   (`router::next_service`: the model pinned for discussions, else the head of the route):
   a GET on its scheme and host through the shared client (proxy included), 5 s. Any HTTP
   response means the network reaches it, except a gateway's 502, 503 or 504: a local proxy
   (Clash and the like) answers those itself when the network is out, and a CDN does when the
   service behind it is down.
   - Reachable: the service ended the stream itself. Ask again at once, once. If that attempt
     also fails without new text, stop and say why (E1's sentence for the last failure).
   - Not reachable: the network is out, or the whole service is down. Wait.
6. **Wait.** Store the draft at once (a quit while waiting keeps every word), send
   `state: "waiting"`, then probe again after 2 s, 4 s, 8 s, 16 s, then every 30 s, for as long as
   it takes. A probe that answers ends the wait: send `state: "writing"` and go to 1. Stop and
   deleting the discussion end the wait at once; the answer settles with what it has.
7. **Network events.** The webview reports `online` / `offline` (`ai_network_changed`).
   `online` wakes every waiting answer to probe now. `offline` cuts any attempt in flight at
   once, so the answer says it is waiting instead of sitting still until the 75 s idle
   timeout; a cut this way counts like any other. An attempt going to a model on this machine
   or the local network (`router::is_local_service`: a local model server, or an address at
   `localhost`, `.local`, `.lan`, loopback or a private range) is not cut: it works without the
   network, and cutting it would only make it read the whole context again. `navigator.onLine` is never trusted enough to
   skip an attempt or a probe: some systems report offline with a working network.

A quit while waiting is F1's quit: the next launch stores 「上次没写完 · 接着写」.

### Continuing without repeating

- The overlap hold (F1) now holds against the text the attempt continues, not only a manual
  continuation's base: each attempt starts holding when there is text before it. Text still
  held when an attempt fails is dropped (it may be half of a repeat); the next attempt writes
  it again.
- Reasoning from a later attempt is appended after a blank line.
- `continuation_messages` ends the request with one `assistant_prefix` message holding the text
  so far — a role only Lantern's message list has, like `system_cache_variable`, translated at
  the wire:
  - DeepSeek's own API (host `api.deepseek.com`, any provider entry that points there) takes it
    as Chat Prefix Completion: `POST https://api.deepseek.com/beta/chat/completions`, last
    message `{"role": "assistant", "content": …, "prefix": true}`. The model writes the next
    characters, mid-word if need be; nothing to repeat, and the whole prefix reads from the
    cache. DeepSeek documents `reasoning_content` beside `prefix` for thinking mode, so thinking
    models take it too. A refusal of the prefix request itself (400, 404, 405, 410, 415 or
    422) falls back to the prompt form on the usual address, in the same attempt; any other
    failure (a bad key, no balance, a rate limit, a 5xx) is the service's and goes the usual way.
  - Every other service (and the fallback) gets F1's prompt form: the text as the assistant's
    turn, then the instruction to carry on from the exact point. Anthropic's prefill is not
    used: it is refused with extended thinking, and the prompt form already works there.
  - A request with a scoped system part (`system_cache_variable`, DeepSeek V4) keeps that part
    before the question, where the original request had it, so the continuation reads the same
    cached prefix.

### Events and snapshot

- `AnswerEvent.state`: `"waiting"` or `"writing"`, sent only when it changes, numbered like any
  chunk. With `"waiting"`, `failure` is E1's failure text naming the service it waits for
  (`AI_ROUTE_FAILED {"kind":"network","services":[that service]}`).
- `AnswerSnapshot.waiting`: that failure while the answer waits, else `null`, so a panel opened
  during the wait shows the same row.
- The final event's `answer.reason`: E1's failure text when the loop gave up on a cut (three
  failures, or the one retry after a service-side cut failed). Not stored: on this device,
  until the discussion is opened again, the row says why; after that it says 「没写完，回答中途断了」
  as in F1. Peers never see it.
- Nothing about waiting is stored or synced. The one sync event per answer stays where F1 put it.

### In the panel

- While waiting, the inline spinner after the text goes and a quiet row takes its place:
  offline → 「网断了，连上后自动接着写」; otherwise, or when the service is a model on this
  machine or the local network (`isLocalService`) → 「连不上{service}，连上后自动接着写」
  (E1's service name). It follows `online` / `offline` while it is shown. No button: the point
  is that the reader has nothing to do. Stop in the composer still ends the answer.
- A question with no answer yet waits the same way, under the question.
- After the loop gives up: the cut-off row shows E1's sentence for the last failure
  (`aiFailureSentence`) instead of 「没写完，回答中途断了」, with 接着写 as before.
- An empty answer that is waiting does not show the thinking placeholder.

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
  a cut-off answer, for the row and 接着写; `?cutoff=waiting` leaves its answer half written and
  waiting for its service (emulate offline for 「网断了」).
- F2, Rust (`write_answer` with a scripted transport: attempts that emit chunks and fail on cue, a
  probe that answers on cue, millisecond waits): cut mid-answer, network out, network back →
  one answer, nothing repeated, `waiting` then `writing` events in `seq` order, one sync event
  at the end and none while waiting; a service-side cut retries once, then stops with the
  failure; three failed attempts in a row stop, and new text resets the count; Stop and
  deleting the discussion end a wait; `offline` cuts an attempt in flight, but not one going to
  a model on the local network; `online` ends a wait at once; a snapshot taken while waiting
  says so; held text of a failed attempt is dropped. Probe: a 502, 503 or 504 is no answer,
  any other status is. Wire: the DeepSeek prefix body and address, the prompt form for everyone
  else, the fallback on a refused prefix request, the scoped system part before the question.
- F2, hook: `waiting` / `writing` events set and clear the bubble's wait; a snapshot taken while
  waiting shows it; `online` / `offline` reach the backend; the final event's reason reaches
  the cut-off row.
- F2, real app (Linux, the audit's fake AI service): 「写到一半断开」 with the network up (one
  retry, carries on), 「整个服务停掉再起来」 (waits, carries on when it is back, no repeat),
  close and reopen the panel while waiting, quit while waiting and relaunch; `_pending_publish`
  holds one event per answer.

## Design prompt

The cut-off line reuses the spoiler notice's row under an answer: a caption in muted ink stating
what happened (「没写完，回答中途断了」 / 「上次没写完」 / 「已停下」, the Stop button's own word), and on the last answer a
quiet amber text action 「接着写」 at the end of the row. No new colour, icon or container; light
and dark the same way; one line on a phone.

Waiting (F2): the same row, in the same place, while the answer is still open: one caption in
muted ink saying what it is waiting for and that it will carry on by itself (「网断了，连上后自动
接着写」 / 「连不上 DeepSeek，连上后自动接着写」). No button, no spinner, no tint: the text so far
stays as it is, and the row simply goes when writing resumes. After it gives up, the row turns
into the cut-off row with the reason in E1's words and 「接着写」.
