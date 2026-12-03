// In-page half of the real-window UI latency check (scripts/e2e-ui-latency.mjs).
//
// The CI-only build carries this file with `window.__LANTERN_LATENCY_E2E` set
// (scripts/e2e-ui-latency-inject.mjs), so it runs by itself on both macOS and
// Windows and reports through the app log (`log_webview_warning`, scope
// `e2e-latency`):
//   START            the driver is running
//   RESULT i/n ...   a piece of the JSON report
//   DONE
//
// What it measures, in two phases (`idle`, then `load`):
//   ping   `app_build_info` every 50 ms: the cheapest command that runs on the
//          main thread, so its latency is how long the main thread was busy;
//   write  `record_reading_session` every 200 ms: a reader's own write;
//   read   `list_word_marks` every 200 ms: a reader's own read.
// `load` is what a 50-book import leaves running: every book's local index
// rebuilt (`ai_reindex_book`) and its difficulty computed
// (`compute_book_difficulty`), all at once, as import schedules them.
// Throughout both phases the first book is open in the reader and turns a
// page every 400 ms; `frames` is the gap between painted frames meanwhile
// (longest, and how many went over 50 ms), and `readPoolWaits` how many reads
// found every read connection busy (`read_pool_waits`; absent on builds
// before that command).
(() => {
  const config = window.__LANTERN_LATENCY_E2E;
  if (!config || window.__lanternLatencyE2E) return;
  window.__lanternLatencyE2E = true;
  const realSetTimeout = window.setTimeout.bind(window);
  const sleep = (ms) => new Promise((done) => realSetTimeout(done, ms));
  const invoke = (cmd, args) => window.__TAURI_INTERNALS__.invoke(cmd, args);
  const log = (message) => invoke("log_webview_warning", { scope: "e2e-latency", message }).catch(() => {});
  const IDLE_MS = config.idleMs ?? 10_000;
  const LOAD_LIMIT_MS = config.loadLimitMs ?? 600_000;

  function summary(values) {
    if (!values.length) return { n: 0 };
    const sorted = [...values].sort((a, b) => a - b);
    const at = (p) => sorted[Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * p))];
    const r1 = (value) => Math.round(value * 10) / 10;
    return {
      n: sorted.length,
      p50: r1(at(0.5)),
      p95: r1(at(0.95)),
      p99: r1(at(0.99)),
      max: r1(sorted[sorted.length - 1]),
      over100: sorted.filter((value) => value > 100).length,
    };
  }

  /** Calls `call` every `everyMs` until `stop()` is true; returns the latencies. */
  /** Milliseconds since the current phase began; `marks` notes when its steps finished. */
  let phaseStart = 0;
  const sincePhase = () => Math.round(performance.now() - phaseStart);
  let marks = {};

  async function loop(everyMs, call, isDone, errors, slow = null) {
    const latencies = [];
    while (!isDone()) {
      const started = performance.now();
      try {
        await call();
      } catch (error) {
        errors.push(String(error).slice(0, 200));
      }
      const took = performance.now() - started;
      latencies.push(took);
      if (slow && took > 100) slow.push({ at: Math.round(started - phaseStart), ms: Math.round(took) });
      await sleep(Math.max(0, everyMs - took));
    }
    return latencies;
  }

  const view = () => document.querySelector("foliate-view");

  /** Opens `bookId` in the reader and waits for its first page. */
  async function openReader(bookId) {
    history.pushState({}, "", `/reader/${bookId}`);
    dispatchEvent(new PopStateEvent("popstate"));
    const deadline = performance.now() + 90_000;
    while (!(view()?.renderer?.getContents?.() ?? []).some(({ doc }) => doc?.body?.textContent.trim())) {
      if (performance.now() > deadline) throw new Error("the reader did not open");
      await sleep(250);
    }
    await sleep(2_000);
  }

  /** Turns a page every 400 ms (30 forward, 30 back) and times every frame until `isDone()`. */
  async function turnPages(isDone, errors) {
    const gaps = [];
    let last = null;
    const frame = (now) => {
      if (last !== null) gaps.push(now - last);
      last = now;
      if (!isDone()) requestAnimationFrame(frame);
    };
    requestAnimationFrame(frame);
    let turns = 0;
    while (!isDone()) {
      const target = view();
      try {
        if (target) await (Math.floor(turns / 30) % 2 === 0 ? target.next() : target.prev());
      } catch (error) {
        errors.push(`turn: ${String(error).slice(0, 160)}`);
      }
      turns += 1;
      await sleep(400);
    }
    const sorted = [...gaps].sort((a, b) => a - b);
    const r1 = (value) => Math.round(value * 10) / 10;
    return {
      n: gaps.length,
      turns,
      p50: r1(sorted[Math.floor((sorted.length - 1) * 0.5)] ?? 0),
      p99: r1(sorted[Math.floor((sorted.length - 1) * 0.99)] ?? 0),
      max: r1(sorted[sorted.length - 1] ?? 0),
      over50: gaps.filter((gap) => gap > 50).length,
    };
  }

  const readPoolWaits = () => invoke("read_pool_waits").catch(() => null);

  async function phase(name, bookId, background) {
    let done = false;
    const errors = [];
    const waitsBefore = await readPoolWaits();
    let session = 0;
    const startedAt = Date.now() - 3_600_000;
    const slowPings = [];
    phaseStart = performance.now();
    marks = {};
    const loops = Promise.all([
      loop(50, () => invoke("app_build_info"), () => done, errors, slowPings),
      loop(200, () => {
        session += 1;
        return invoke("record_reading_session", {
          input: {
            bookId,
            startedAt,
            endedAt: startedAt + 60_000 + session,
            activeSeconds: 60,
            checkpointKey: `e2e-latency-${name}`,
          },
        });
      }, () => done, errors),
      loop(200, () => invoke("list_word_marks", { bookId }), () => done, errors),
      turnPages(() => done, errors),
    ]);
    const started = performance.now();
    await background();
    const backgroundMs = Math.round(performance.now() - started);
    done = true;
    const [ping, write, read, frames] = await loops;
    const waitsAfter = await readPoolWaits();
    return {
      backgroundMs,
      ping: summary(ping),
      write: summary(write),
      read: summary(read),
      frames,
      // Pings over 100 ms, by when they started (ms into the phase), and
      // when the phase's steps finished, to place them.
      slowPings: slowPings.slice(0, 60),
      marks,
      readPoolWaits: waitsBefore && waitsAfter
        ? {
            foreground: waitsAfter.foreground - waitsBefore.foreground,
            background: waitsAfter.background - waitsBefore.background,
          }
        : null,
      errors: errors.slice(0, 5),
      errorCount: errors.length,
    };
  }

  async function run() {
    await log(`START ${navigator.userAgent}`);
    const report = { failures: [] };
    try {
      let books = [];
      for (let i = 0; i < 120 && books.length === 0; i += 1) {
        try {
          books = (await invoke("list_books", { limit: 500 })).books ?? [];
        } catch {
          // the library is not open yet
        }
        if (!books.length) await sleep(500);
      }
      if (books.length === 0) throw new Error("no books on the shelf");
      report.books = books.length;
      // Let the first page settle, then open the book the phases turn pages in.
      await sleep(5_000);
      await openReader(books[0].id);
      report.idle = await phase("idle", books[0].id, () => sleep(IDLE_MS));
      report.load = await phase("load", books[0].id, async () => {
        const deadline = performance.now() + LOAD_LIMIT_MS;
        const reindex = books.map((book) => invoke("ai_reindex_book", { bookId: book.id }).catch((error) => {
          report.failures.push(`reindex ${book.id}: ${error}`);
        }));
        for (const book of books) {
          await invoke("compute_book_difficulty", { bookId: book.id }).catch((error) => {
            report.failures.push(`difficulty ${book.id}: ${error}`);
          });
        }
        marks.difficultyQueuedAt = sincePhase();
        await Promise.all(reindex);
        marks.reindexDoneAt = sincePhase();
        for (;;) {
          const states = await Promise.all(books.map((book) => invoke("get_book_difficulty", { bookId: book.id }).catch(() => null)));
          if (states.every((state) => state && state.status !== "running")) break;
          if (performance.now() > deadline) {
            report.failures.push("difficulty still running at the time limit");
            break;
          }
          await sleep(500);
        }
      });
    } catch (error) {
      report.failures.push(String(error));
    }
    const text = JSON.stringify(report);
    const size = 3_000;
    const count = Math.ceil(text.length / size);
    for (let index = 0; index < count; index += 1) {
      await log(`RESULT ${index + 1}/${count} ${text.slice(index * size, (index + 1) * size)}`);
    }
    await log("DONE");
  }

  const begin = () => realSetTimeout(() => void run(), 1_000);
  if (document.readyState === "complete") begin();
  else window.addEventListener("load", begin, { once: true });
})();
