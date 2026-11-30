#!/usr/bin/env node
// A stand-in AI service for the real-app checks, so no real model or API key
// is involved. It speaks enough of the OpenAI-compatible protocol for a
// keyless LM Studio profile (`e2e_dock_morph_phase` points one at it):
//
//   node scripts/e2e-fake-ai.mjs <port> [requests.log]
//
// - POST …/chat/completions and …/responses stream a fixed answer: a learning
//   card request (its user message is the card's JSON payload) gets
//   tests/fixtures/e2e/learning-card-answer.json; a pregloss request (its
//   system message is `commands::pregloss::prompt`) gets the items of
//   tests/fixtures/e2e/pregloss-answer.json whose quotes are in the passage
//   it was sent, as the app drops any quote that is not; a sentence
//   translation request (its system message is
//   `commands::sentence_gloss::prompt`, its user message numbered `[n] …`
//   sentences) gets the first sentence of at least 25 words, as a C2 syntax
//   sentence with a fixed Chinese line; a weave request (its system message
//   is `commands::weave::prompt`) gets the rows of
//   tests/fixtures/e2e/weave-answer.json whose Chinese word is in the passage;
//   anything else a short line of text. The answer goes out in small pieces, as a real model streams
//   (or whole, to a request that asks for no stream).
// - GET …/models lists one model.
// Every request is appended to [requests.log] (path, and the first 300
// characters of the last user message) so the check can show what was asked.
import { appendFileSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const port = Number(process.argv[2] ?? 4891);
const logFile = process.argv[3];
const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const CARD = JSON.stringify(JSON.parse(readFileSync(join(root, "tests/fixtures/e2e/learning-card-answer.json"), "utf8")));
const PREGLOSS = JSON.parse(readFileSync(join(root, "tests/fixtures/e2e/pregloss-answer.json"), "utf8")).items;
const PREGLOSS_MARK = "You prepare reading glosses";
const SENTENCE_MARK = "Pick only the sentences";
const SENTENCE_MIN_WORDS = 25;
const SENTENCE_TRANSLATION = "这是一句难句的中文译文，用来测试排版。";
const WEAVE = JSON.parse(readFileSync(join(root, "tests/fixtures/e2e/weave-answer.json"), "utf8")).items;
const WEAVE_MARK = "by swapping a few";
const CHAT = "E2E simulated answer: this reply comes from the test's stand-in AI service, not a real model.";
const MODEL = "e2e-simulated";

const log = (line) => {
  console.log(`fake-ai: ${line}`);
  if (logFile) appendFileSync(logFile, `${new Date().toISOString()} ${line}\n`);
};

/** The text of the last user turn, in either request shape. */
function lastUserText(body) {
  const turns = body.messages ?? body.input ?? [];
  const user = [...(Array.isArray(turns) ? turns : [])].reverse().find((turn) => turn.role === "user");
  const content = user?.content;
  if (typeof content === "string") return content;
  if (Array.isArray(content)) return content.map((part) => part.text ?? "").join("");
  return typeof body.input === "string" ? body.input : "";
}

const textOf = (content) =>
  typeof content === "string" ? content : Array.isArray(content) ? content.map((part) => part.text ?? "").join("") : "";

/** Whole-word occurrence, so "drew on" does not match inside "drew one". */
const quoted = (text, quote) =>
  new RegExp(`(^|[^\\p{L}\\p{N}])${quote.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}($|[^\\p{L}\\p{N}])`, "u").test(text);

function answerFor(body) {
  const turns = Array.isArray(body.messages ?? body.input) ? (body.messages ?? body.input) : [];
  const everything = [body.instructions ?? "", ...turns.map((turn) => textOf(turn.content))].join("\n");
  // Before pregloss: a sentence request's passage can hold any words at all.
  if (everything.includes(SENTENCE_MARK)) {
    // "[1] …\n[2] …": split at each number, as a sentence may hold a line break.
    const parts = lastUserText(body).split(/^\[(\d+)\] /m);
    const sentences = [];
    for (let index = 1; index + 1 < parts.length; index += 2) sentences.push({ n: Number(parts[index]), text: parts[index + 1] });
    const hard = sentences.find(({ text }) => text.trim().split(/\s+/).length >= SENTENCE_MIN_WORDS);
    const items = hard ? [{ n: hard.n, level: "C2", reason: "syntax", translation: SENTENCE_TRANSLATION }] : [];
    return JSON.stringify({ items });
  }
  if (everything.includes(WEAVE_MARK)) {
    const passage = lastUserText(body);
    return JSON.stringify({ items: WEAVE.filter(([quote]) => passage.includes(quote)) });
  }
  if (everything.includes(PREGLOSS_MARK)) {
    const passage = lastUserText(body);
    return JSON.stringify({ items: PREGLOSS.filter((item) => quoted(passage, item.quote)) });
  }
  try {
    if ("selectedText" in JSON.parse(lastUserText(body))) return CARD;
  } catch {
    // not a card payload
  }
  return CHAT;
}

const pieces = (text) => text.match(/[\s\S]{1,24}/g) ?? [];
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

async function streamChat(res, text) {
  res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" });
  const chunk = (delta, finish = null) =>
    `data: ${JSON.stringify({ id: "e2e", object: "chat.completion.chunk", model: MODEL, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
  res.write(chunk({ role: "assistant", content: "" }));
  for (const piece of pieces(text)) {
    res.write(chunk({ content: piece }));
    await sleep(15);
  }
  res.write(chunk({}, "stop"));
  res.write(`data: ${JSON.stringify({ id: "e2e", object: "chat.completion.chunk", model: MODEL, choices: [], usage: { prompt_tokens: 100, completion_tokens: 100, total_tokens: 200 } })}\n\n`);
  res.end("data: [DONE]\n\n");
}

async function streamResponses(res, text) {
  res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" });
  for (const piece of pieces(text)) {
    res.write(`data: ${JSON.stringify({ type: "response.output_text.delta", delta: piece })}\n\n`);
    await sleep(15);
  }
  const response = {
    status: "completed",
    model: MODEL,
    output: [{ type: "message", status: "completed", content: [{ type: "output_text", text }] }],
    usage: { input_tokens: 100, output_tokens: 100, total_tokens: 200 },
  };
  res.end(`data: ${JSON.stringify({ type: "response.completed", response })}\n\n`);
}

createServer((req, res) => {
  let raw = "";
  req.on("data", (data) => (raw += data));
  req.on("end", async () => {
    const path = (req.url ?? "").split("?")[0];
    let body = {};
    try {
      body = raw ? JSON.parse(raw) : {};
    } catch {
      // logged below as an empty body
    }
    log(`${req.method} ${path} ${JSON.stringify(lastUserText(body).slice(0, 300))}`);
    if (req.method === "GET" && path.endsWith("/models")) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ object: "list", data: [{ id: MODEL, object: "model" }] }));
    } else if (req.method === "POST" && path.endsWith("/chat/completions") && body.stream === false) {
      const content = answerFor(body);
      log(`answered whole: ${content.slice(0, 200)}`);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        id: "e2e", object: "chat.completion", model: MODEL,
        choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }],
        usage: { prompt_tokens: 100, completion_tokens: 100, total_tokens: 200 },
      }));
    } else if (req.method === "POST" && path.endsWith("/chat/completions")) {
      await streamChat(res, answerFor(body));
    } else if (req.method === "POST" && path.endsWith("/responses")) {
      await streamResponses(res, answerFor(body));
    } else {
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: { message: `no ${path} here` } }));
    }
  });
}).listen(port, "127.0.0.1", () => log(`listening on http://127.0.0.1:${port}`));
