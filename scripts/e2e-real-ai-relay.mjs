#!/usr/bin/env node
// A relay from the app's keyless LM Studio profile to the real Anthropic
// model, for the real-model runs of the macOS real-app checks
// (scripts/e2e-weave-macos.sh, e2e-pregloss-macos.sh with
// LANTERN_E2E_ANTHROPIC_API_KEY set). The app keeps talking to 127.0.0.1
// exactly as it talks to the stand-in service (scripts/e2e-fake-ai.mjs);
// only this process holds the API key, read from
// LANTERN_E2E_ANTHROPIC_API_KEY, so the key never reaches the app, its
// database, the keychain, a file or a log.
//
//   LANTERN_E2E_ANTHROPIC_API_KEY=… node scripts/e2e-real-ai-relay.mjs <port> [requests.log]
//
// - POST …/chat/completions: the OpenAI-compatible request (system and user
//   messages, `stream` on or off) goes to the Messages API as one request and
//   comes back in the OpenAI shape, streamed as it arrives when the app asked
//   for a stream. The model the app names is ignored: `MODEL` below is the
//   only place the real model is named.
// - GET …/models lists that one model.
// Only the path, sizes, status, token counts and timing are logged, never a
// header, a prompt or an answer. At most `MAX_REQUESTS` requests are
// forwarded, so a runaway loop cannot spend much.
import { appendFileSync } from "node:fs";
import { createServer } from "node:http";
import { pathToFileURL } from "node:url";

export const MODEL = "claude-haiku-5-5";
export const KEY_ENV = "LANTERN_E2E_ANTHROPIC_API_KEY";
const API_URL = "https://api.anthropic.com/v1/messages";
export const MAX_OUTPUT_TOKENS = 4096;
const MAX_REQUESTS = 40;
const RETRY_STATUS = new Set([429, 500, 502, 503, 504, 529]);
const RETRY_DELAYS_MS = [2000, 6000];

const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

const textOf = (content) =>
  typeof content === "string"
    ? content
    : Array.isArray(content)
      ? content.map((part) => (typeof part === "string" ? part : part?.text ?? "")).join("")
      : "";

/** The OpenAI-compatible body as a Messages API body. */
export function toAnthropic(body, stream) {
  const system = [];
  const messages = [];
  for (const message of Array.isArray(body.messages) ? body.messages : []) {
    const text = textOf(message.content);
    if (["system", "developer"].includes(message.role)) {
      if (text) system.push(text);
      continue;
    }
    const role = message.role === "assistant" ? "assistant" : "user";
    const last = messages.at(-1);
    // The Messages API wants turns to alternate.
    if (last?.role === role) last.content += `\n\n${text}`;
    else messages.push({ role, content: text });
  }
  const asked = Number(body.max_tokens ?? body.max_completion_tokens);
  return {
    model: MODEL,
    max_tokens: Number.isFinite(asked) && asked > 0 ? Math.min(asked, MAX_OUTPUT_TOKENS) : MAX_OUTPUT_TOKENS,
    // The app's own calls want a plain JSON answer; thinking would only add
    // time and cost. Sampling options are left at the model's defaults.
    thinking: { type: "disabled" },
    ...(system.length ? { system: system.join("\n\n") } : {}),
    messages,
    stream,
  };
}

const FINISH = { end_turn: "stop", stop_sequence: "stop", max_tokens: "length", refusal: "content_filter" };

/** An upstream error, in the OpenAI error shape, without anything sent to it. */
async function errorBody(response) {
  let message = `upstream status ${response.status}`;
  try {
    const parsed = JSON.parse(await response.text());
    if (parsed?.error?.message) message = String(parsed.error.message).slice(0, 300);
  } catch {
    // keep the status line
  }
  return { error: { message, type: "upstream_error", code: String(response.status) } };
}

function chunk(delta, finish = null, usage) {
  return `data: ${JSON.stringify({
    id: "relay",
    object: "chat.completion.chunk",
    model: MODEL,
    choices: usage ? [] : [{ index: 0, delta, finish_reason: finish }],
    ...(usage ? { usage } : {}),
  })}\n\n`;
}

/** Streams the Messages API events to the app as chat.completion chunks. */
async function relayStream(response, res, stats) {
  res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" });
  res.write(chunk({ role: "assistant", content: "" }));
  const decoder = new TextDecoder();
  let buffer = "";
  const handle = (data) => {
    let event;
    try {
      event = JSON.parse(data);
    } catch {
      return;
    }
    if (event.type === "message_start") stats.input = event.message?.usage?.input_tokens ?? 0;
    else if (event.type === "content_block_delta" && event.delta?.type === "text_delta") {
      stats.chars += event.delta.text.length;
      res.write(chunk({ content: event.delta.text }));
    } else if (event.type === "message_delta") {
      stats.output = event.usage?.output_tokens ?? stats.output;
      stats.stop = event.delta?.stop_reason ?? stats.stop;
    } else if (event.type === "error") {
      stats.stop = "error";
      res.write(`data: ${JSON.stringify({ error: { message: String(event.error?.message ?? "upstream error").slice(0, 300), type: event.error?.type ?? "upstream_error" } })}\n\n`);
    }
  };
  for await (const piece of response.body) {
    buffer += decoder.decode(piece, { stream: true });
    let cut;
    while ((cut = buffer.indexOf("\n\n")) !== -1) {
      const block = buffer.slice(0, cut);
      buffer = buffer.slice(cut + 2);
      const data = block.split("\n").filter((line) => line.startsWith("data:")).map((line) => line.slice(5).trim()).join("");
      if (data) handle(data);
    }
  }
  if (stats.stop === "error") return res.end();
  res.write(chunk({}, FINISH[stats.stop] ?? "stop"));
  res.write(chunk(null, null, { prompt_tokens: stats.input, completion_tokens: stats.output, total_tokens: stats.input + stats.output }));
  res.end("data: [DONE]\n\n");
}

async function relayWhole(response, res, stats) {
  const message = await response.json();
  const content = (message.content ?? []).filter((block) => block.type === "text").map((block) => block.text).join("");
  stats.input = message.usage?.input_tokens ?? 0;
  stats.output = message.usage?.output_tokens ?? 0;
  stats.chars = content.length;
  stats.stop = message.stop_reason;
  res.writeHead(200, { "Content-Type": "application/json" });
  res.end(JSON.stringify({
    id: "relay",
    object: "chat.completion",
    model: MODEL,
    choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: FINISH[message.stop_reason] ?? "stop" }],
    usage: { prompt_tokens: stats.input, completion_tokens: stats.output, total_tokens: stats.input + stats.output },
  }));
}

const sendJson = (res, status, value) => {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(value));
};

/**
 * Starts the relay. `upstreamUrl` and `retryDelays` are for the unit tests'
 * stub upstream (tests/e2e-real-ai-relay.test.ts); a run leaves them alone.
 */
export function startRelay({ port, key, logFile, upstreamUrl = API_URL, maxRequests = MAX_REQUESTS, retryDelays = RETRY_DELAYS_MS, quiet = false }) {
  if (!key) throw new Error(`relay: no ${KEY_ENV}`);
  let forwarded = 0;
  const log = (line) => {
    if (!quiet) console.log(`relay: ${line}`);
    if (logFile) appendFileSync(logFile, `${new Date().toISOString()} ${line}\n`);
  };
  const upstream = async (payload) => {
    for (let attempt = 0; ; attempt += 1) {
      const response = await fetch(upstreamUrl, {
        method: "POST",
        headers: { "content-type": "application/json", "x-api-key": key, "anthropic-version": "2023-06-01" },
        body: JSON.stringify(payload),
      });
      if (response.ok || !RETRY_STATUS.has(response.status) || attempt >= retryDelays.length) return response;
      await response.arrayBuffer().catch(() => {});
      log(`upstream ${response.status}, retrying`);
      await sleep(retryDelays[attempt]);
    }
  };
  const server = createServer((req, res) => {
    let raw = "";
    req.on("data", (data) => (raw += data));
    req.on("end", async () => {
      const path = (req.url ?? "").split("?")[0];
      const started = Date.now();
      if (req.method === "GET" && path.endsWith("/models")) {
        log(`GET ${path}`);
        return sendJson(res, 200, { object: "list", data: [{ id: MODEL, object: "model" }] });
      }
      if (req.method !== "POST" || !path.endsWith("/chat/completions")) {
        log(`${req.method} ${path} -> 404`);
        return sendJson(res, 404, { error: { message: `no ${path} here` } });
      }
      let body;
      try {
        body = JSON.parse(raw);
      } catch {
        log(`POST ${path} in=${raw.length}B -> 400 (not JSON)`);
        return sendJson(res, 400, { error: { message: "request body is not JSON" } });
      }
      if (forwarded >= maxRequests) {
        log(`POST ${path} in=${raw.length}B -> 429 (relay cap of ${maxRequests} requests reached)`);
        return sendJson(res, 429, { error: { message: "relay request cap reached", type: "rate_limit_error" } });
      }
      forwarded += 1;
      const number = forwarded;
      const stream = body.stream !== false;
      const stats = { input: 0, output: 0, chars: 0, stop: null };
      let status = 0;
      try {
        const response = await upstream(toAnthropic(body, stream));
        status = response.status;
        if (!response.ok) sendJson(res, response.status, await errorBody(response));
        else if (stream) await relayStream(response, res, stats);
        else await relayWhole(response, res, stats);
      } catch (error) {
        status = status || 502;
        if (!res.headersSent) sendJson(res, 502, { error: { message: `relay failed: ${error?.name ?? "error"}` } });
        else res.end();
      }
      log(`#${number} POST ${path} stream=${stream} in=${raw.length}B -> ${status} stop=${stats.stop} out=${stats.chars} chars tokens=${stats.input}/${stats.output} ${((Date.now() - started) / 1000).toFixed(1)}s`);
    });
  });
  return new Promise((done, fail) => {
    server.once("error", fail);
    server.listen(port, "127.0.0.1", () => {
      log(`listening on http://127.0.0.1:${server.address().port}, model ${MODEL}`);
      done(server);
    });
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const key = process.env[KEY_ENV] ?? "";
  if (!key) {
    console.error(`relay: no ${KEY_ENV}`);
    process.exit(2);
  }
  await startRelay({ port: Number(process.argv[2] ?? 4891), key, logFile: process.argv[3] });
}
