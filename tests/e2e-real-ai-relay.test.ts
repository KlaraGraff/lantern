import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { MAX_OUTPUT_TOKENS, MODEL, startRelay, toAnthropic } from "../scripts/e2e-real-ai-relay.mjs";

// scripts/e2e-real-ai-relay.mjs stands between the app's keyless LM Studio
// profile and the Anthropic Messages API in a real-model run of the macOS
// real-app checks. These tests put a stub upstream where the API would be:
// no real model, no real key. They pin the translation both ways (OpenAI
// chat request in, Messages API request out; Messages API answer in, OpenAI
// answer out, streamed or whole), that the key goes only into the upstream
// request's header, and that the log holds sizes and timing, never the key
// or the text.

const KEY = "sk-test-relay-key-0123456789";
const SYSTEM = "You help a Chinese adult who is learning English.";
const PASSAGE = "他犹豫了一下，还是推开了那扇沉重的门。";
const ANSWER = '{"items":[["犹豫","hesitate","hesitate","B1",1]]}';

interface Seen {
  headers: IncomingMessage["headers"];
  body: Record<string, unknown>;
}

type Reply = (body: Record<string, unknown>) => { status: number; type: string; text: string };

function sse(events: Array<Record<string, unknown>>) {
  return events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join("");
}

/** The Messages API's streamed answer, cut at odd places as a network would. */
function streamedAnswer(text: string, stop = "end_turn") {
  return sse([
    { type: "message_start", message: { usage: { input_tokens: 120, output_tokens: 1 } } },
    { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
    ...(text.match(/[\s\S]{1,7}/g) ?? []).map((piece) => ({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: piece } })),
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason: stop }, usage: { output_tokens: 30 } },
    { type: "message_stop" },
  ]);
}

const answerWith: Reply = (body) =>
  body.stream
    ? { status: 200, type: "text/event-stream", text: streamedAnswer(ANSWER) }
    : {
      status: 200,
      type: "application/json",
      text: JSON.stringify({ content: [{ type: "text", text: ANSWER }], stop_reason: "end_turn", usage: { input_tokens: 120, output_tokens: 30 } }),
    };

async function listen(server: Server) {
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

async function withRelay(
  replies: Reply[],
  run: (url: string, seen: Seen[], logFile: string) => Promise<void>,
  options: { maxRequests?: number } = {},
) {
  const seen: Seen[] = [];
  const stub = createServer((req, res) => {
    let raw = "";
    req.on("data", (data) => (raw += data));
    req.on("end", () => {
      const body = JSON.parse(raw) as Record<string, unknown>;
      seen.push({ headers: req.headers, body });
      const reply = (replies[seen.length - 1] ?? replies.at(-1)!)(body);
      res.writeHead(reply.status, { "Content-Type": reply.type });
      // Two writes, so the relay has to join an event cut in half.
      const cut = Math.floor(reply.text.length / 2);
      res.write(reply.text.slice(0, cut));
      setTimeout(() => res.end(reply.text.slice(cut)), 5);
    });
  });
  const upstreamUrl = `${await listen(stub)}/v1/messages`;
  const dir = mkdtempSync(join(tmpdir(), "relay-test-"));
  const logFile = join(dir, "relay-requests.log");
  const relay = await startRelay({ port: 0, key: KEY, logFile, upstreamUrl, retryDelays: [0, 0], quiet: true, ...options });
  try {
    await run(`http://127.0.0.1:${(relay.address() as AddressInfo).port}`, seen, logFile);
  } finally {
    relay.close();
    stub.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

/** What the app sends a keyless LM Studio profile (see openai_compat.rs). */
const appRequest = (extra: Record<string, unknown> = {}) => ({
  model: "e2e-relay",
  messages: [
    { role: "system", content: SYSTEM },
    { role: "user", content: PASSAGE },
  ],
  temperature: 0.3,
  stream: true,
  stream_options: { include_usage: true },
  ...extra,
});

const post = (url: string, body: unknown) =>
  fetch(`${url}/v1/chat/completions`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

/** The `data:` payloads of an OpenAI-style event stream. */
function dataLines(text: string) {
  return text.split("\n\n").map((block) => block.replace(/^data: /, "").trim()).filter(Boolean);
}

test("an OpenAI chat request becomes one Messages API request for the one named model", () => {
  const out = toAnthropic(
    {
      model: "whatever-the-profile-says",
      temperature: 0.3,
      messages: [
        { role: "system", content: "first rule" },
        { role: "system", content: [{ type: "text", text: "second rule" }] },
        { role: "user", content: "one" },
        { role: "user", content: [{ type: "text", text: "two" }] },
        { role: "assistant", content: "three" },
      ],
    },
    true,
  );
  assert.deepEqual(out, {
    model: MODEL,
    max_tokens: MAX_OUTPUT_TOKENS,
    thinking: { type: "disabled" },
    system: "first rule\n\nsecond rule",
    // Turns must alternate: two user messages in a row become one.
    messages: [
      { role: "user", content: "one\n\ntwo" },
      { role: "assistant", content: "three" },
    ],
    stream: true,
  });
  assert.equal(toAnthropic({ messages: [], max_tokens: 50 }, false).max_tokens, 50);
  assert.equal(toAnthropic({ messages: [], max_tokens: 999_999 }, false).max_tokens, MAX_OUTPUT_TOKENS);
  assert.equal("system" in toAnthropic({ messages: [{ role: "user", content: "x" }] }, false), false);
});

test("a streamed request is relayed as chat.completion chunks, and the key goes only upstream", async () => {
  await withRelay([answerWith], async (url, seen, logFile) => {
    const response = await post(url, appRequest());
    assert.equal(response.status, 200);
    assert.match(response.headers.get("content-type") ?? "", /text\/event-stream/);
    const lines = dataLines(await response.text());
    assert.equal(lines.at(-1), "[DONE]");
    const chunks = lines.slice(0, -1).map((line) => JSON.parse(line));
    const text = chunks.map((chunk) => chunk.choices?.[0]?.delta?.content ?? "").join("");
    assert.equal(text, ANSWER);
    assert.deepEqual(chunks.flatMap((chunk) => chunk.choices.map((choice: { finish_reason: string | null }) => choice.finish_reason)).filter(Boolean), ["stop"]);
    assert.deepEqual(chunks.at(-1).usage, { prompt_tokens: 120, completion_tokens: 30, total_tokens: 150 });

    assert.equal(seen.length, 1);
    assert.equal(seen[0].headers["x-api-key"], KEY);
    assert.equal(seen[0].headers["anthropic-version"], "2023-06-01");
    assert.equal(seen[0].headers.authorization, undefined);
    assert.equal(seen[0].body.model, MODEL);
    assert.equal(seen[0].body.system, SYSTEM);
    assert.deepEqual(seen[0].body.messages, [{ role: "user", content: PASSAGE }]);
    assert.equal("temperature" in seen[0].body, false);

    const log = readFileSync(logFile, "utf8");
    assert.match(log, /POST \/v1\/chat\/completions stream=true in=\d+B -> 200 stop=end_turn out=\d+ chars tokens=120\/30 /);
    for (const secret of [KEY, PASSAGE, SYSTEM, ANSWER]) assert.equal(log.includes(secret), false, `the log holds ${secret}`);
  });
});

test("a request with no stream gets one chat.completion", async () => {
  await withRelay([answerWith], async (url, seen) => {
    const response = await post(url, appRequest({ stream: false }));
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.choices[0].message.content, ANSWER);
    assert.equal(body.choices[0].finish_reason, "stop");
    assert.deepEqual(body.usage, { prompt_tokens: 120, completion_tokens: 30, total_tokens: 150 });
    assert.equal(seen[0].body.stream, false);
  });
});

test("a cut-off answer ends with finish_reason length, as the app expects", async () => {
  const cut: Reply = () => ({ status: 200, type: "text/event-stream", text: streamedAnswer('{"items":[', "max_tokens") });
  await withRelay([cut], async (url) => {
    const chunks = dataLines(await (await post(url, appRequest())).text()).slice(0, -1).map((line) => JSON.parse(line));
    assert.ok(chunks.some((chunk) => chunk.choices?.[0]?.finish_reason === "length"));
  });
});

test("an overloaded upstream is retried, a refused request is passed on in the OpenAI error shape", async () => {
  const overloaded: Reply = () => ({ status: 529, type: "application/json", text: JSON.stringify({ error: { type: "overloaded_error", message: "Overloaded" } }) });
  await withRelay([overloaded, answerWith], async (url, seen) => {
    const response = await post(url, appRequest({ stream: false }));
    assert.equal(response.status, 200);
    assert.equal(seen.length, 2);
  });
  const refused: Reply = () => ({ status: 400, type: "application/json", text: JSON.stringify({ error: { type: "invalid_request_error", message: "prompt is too long" } }) });
  await withRelay([refused], async (url, seen) => {
    const response = await post(url, appRequest());
    assert.equal(response.status, 400);
    assert.deepEqual(await response.json(), { error: { message: "prompt is too long", type: "upstream_error", code: "400" } });
    // A 400 is the request's own fault: asking again would be refused again.
    assert.equal(seen.length, 1);
  });
});

test("an error mid-stream reaches the app as an error event", async () => {
  const broken: Reply = () => ({
    status: 200,
    type: "text/event-stream",
    text: sse([
      { type: "message_start", message: { usage: { input_tokens: 10 } } },
      { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: '{"items"' } },
      { type: "error", error: { type: "overloaded_error", message: "Overloaded" } },
    ]),
  });
  await withRelay([broken], async (url) => {
    const lines = dataLines(await (await post(url, appRequest())).text());
    assert.deepEqual(JSON.parse(lines.at(-1)!), { error: { message: "Overloaded", type: "overloaded_error" } });
    assert.equal(lines.includes("[DONE]"), false);
  });
});

test("the relay stops forwarding at its request cap, and serves the model list", async () => {
  await withRelay([answerWith], async (url, seen) => {
    assert.equal((await post(url, appRequest({ stream: false }))).status, 200);
    assert.equal((await post(url, appRequest({ stream: false }))).status, 429);
    assert.equal(seen.length, 1);
    const models = await (await fetch(`${url}/v1/models`)).json();
    assert.deepEqual(models.data.map((model: { id: string }) => model.id), [MODEL]);
    assert.equal((await fetch(`${url}/v1/responses`, { method: "POST", body: "{}" })).status, 404);
  }, { maxRequests: 1 });
});

test("the relay refuses to start without a key", () => {
  assert.throws(() => startRelay({ port: 0, key: "" }), /no LANTERN_E2E_ANTHROPIC_API_KEY/);
});
