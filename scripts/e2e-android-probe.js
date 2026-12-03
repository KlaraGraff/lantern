// In-page half of the Android emulator probe (scripts/e2e-android-smoke.sh).
// CI-only: scripts/e2e-android-inject.mjs puts it into the built frontend in
// front of the iOS smoke driver, which it reuses. It runs first, then lets the
// driver go (`__lanternBeforeSmoke`), and runs a second part after it
// (`__lanternAfterSmoke`).
//
// Written in ES5 on purpose: its first job is to report the WebView version and
// feature support on old system images, where the app bundle itself may not
// parse. Reports go two ways, so one of them survives an old WebView:
//   console.log("LANTERN-PROBE ...")  -> logcat ("chromium"/"Console" tags)
//   log_webview_warning (scope e2e-ios) -> the app log the shell reads
// Lines: "PROBE <name> <json>" and "STEP <name>" / "ASK <what>" for the shell.
(function () {
  if (window.__lanternAndroidProbe) return;
  window.__lanternAndroidProbe = true;
  var realSetTimeout = window.setTimeout.bind(window);
  function sleep(ms) {
    return new Promise(function (done) { realSetTimeout(done, ms); });
  }
  function hasInvoke() {
    return !!(window.__TAURI_INTERNALS__ && window.__TAURI_INTERNALS__.invoke);
  }
  function invoke(cmd, args) {
    return window.__TAURI_INTERNALS__.invoke(cmd, args);
  }
  function say(message) {
    try { console.log("LANTERN-PROBE " + message); } catch (e) { /* ignore */ }
    if (hasInvoke()) {
      return invoke("log_webview_warning", { scope: "e2e-ios", message: message }).catch(function () {});
    }
    return Promise.resolve();
  }
  function probe(name, value) {
    var text = JSON.stringify(value);
    // Chunked like the driver's RESULT lines, so logcat's ~4 KB line limit holds.
    var size = 3000, count = Math.max(1, Math.ceil(text.length / size)), chain = Promise.resolve();
    for (var i = 0; i < count; i += 1) {
      (function (index) {
        chain = chain.then(function () {
          return say("PROBE " + name + " " + (index + 1) + "/" + count + " " + text.slice(index * size, (index + 1) * size));
        });
      })(i);
    }
    return chain;
  }
  function withTimeout(promise, ms) {
    return Promise.race([
      promise,
      new Promise(function (_, fail) { realSetTimeout(function () { fail(new Error("timeout " + ms + "ms")); }, ms); }),
    ]);
  }
  function supports(prop, value) {
    try { return !!(window.CSS && CSS.supports && CSS.supports(prop, value)); } catch (e) { return false; }
  }
  function supportsSelector(sel) {
    try { return !!(window.CSS && CSS.supports && CSS.supports("selector(" + sel + ")")); } catch (e) { return false; }
  }
  function syntaxOk(source) {
    try { new Function(source); return true; } catch (e) { return false; }
  }
  var errors = [];
  window.addEventListener("error", function (event) {
    errors.push(String(event.message || event.error).slice(0, 300) + " @" + (event.filename || "") + ":" + (event.lineno || ""));
  });

  function environment() {
    var safe = null;
    try {
      var probeEl = document.createElement("div");
      probeEl.style.cssText = "position:fixed;visibility:hidden;padding:env(safe-area-inset-top) env(safe-area-inset-right) env(safe-area-inset-bottom) env(safe-area-inset-left)";
      document.documentElement.appendChild(probeEl);
      var cs = getComputedStyle(probeEl);
      safe = { top: cs.paddingTop, right: cs.paddingRight, bottom: cs.paddingBottom, left: cs.paddingLeft };
      probeEl.parentNode.removeChild(probeEl);
    } catch (e) { safe = String(e); }
    var chrome = /Chrome\/(\d+)/.exec(navigator.userAgent);
    return {
      userAgent: navigator.userAgent,
      chromeMajor: chrome ? Number(chrome[1]) : null,
      viewport: { width: window.innerWidth, height: window.innerHeight, dpr: window.devicePixelRatio },
      safeArea: safe,
      tauri: hasInvoke(),
      css: {
        backdropFilter: supports("backdrop-filter", "blur(1px)") || supports("-webkit-backdrop-filter", "blur(1px)"),
        colorMix: supports("color", "color-mix(in srgb, red, blue)"),
        oklch: supports("color", "oklch(0.5 0.1 100)"),
        has: supportsSelector(":has(a)"),
        layer: typeof CSSLayerBlockRule !== "undefined",
        property: typeof CSSPropertyRule !== "undefined",
        containerQueries: supports("container-type", "inline-size"),
        nesting: supportsSelector("&"),
        dvh: supports("height", "100dvh"),
        textWrapPretty: supports("text-wrap", "pretty"),
      },
      js: {
        optionalChaining: syntaxOk("var a = {}; return a?.b;"),
        nullish: syntaxOk("return null ?? 1;"),
        privateFields: syntaxOk("class A { #x = 1; m() { return this.#x; } }"),
        staticBlocks: syntaxOk("class A { static { } }"),
        regexLookbehind: syntaxOk("return /(?<=a)b/;"),
        arrayAt: typeof [].at === "function",
        findLast: typeof [].findLast === "function",
        structuredClone: typeof structuredClone === "function",
        resizeObserver: typeof ResizeObserver === "function",
        intlSegmenter: !!(window.Intl && Intl.Segmenter),
      },
      speechSynthesis: "speechSynthesis" in window,
      memoryGB: navigator.deviceMemory || null,
      cores: navigator.hardwareConcurrency || null,
    };
  }

  // One rAF-paced run: scroll the shelf for `ms` and record frame intervals.
  function frameRun(scroller, ms) {
    return new Promise(function (done) {
      var times = [], start = null, dir = 1;
      function frame(t) {
        if (start === null) start = t;
        times.push(t);
        if (scroller) {
          var max = scroller.scrollHeight - scroller.clientHeight;
          if (scroller.scrollTop >= max - 2) dir = -1;
          if (scroller.scrollTop <= 0) dir = 1;
          scroller.scrollTop += dir * 6;
        }
        if (t - start < ms) requestAnimationFrame(frame);
        else {
          var gaps = [];
          for (var i = 1; i < times.length; i += 1) gaps.push(times[i] - times[i - 1]);
          gaps.sort(function (a, b) { return a - b; });
          var total = times[times.length - 1] - times[0];
          var long = gaps.filter(function (g) { return g > 25; }).length;
          done({
            frames: gaps.length,
            fps: total > 0 ? Math.round((gaps.length * 1000 / total) * 10) / 10 : null,
            p50: gaps.length ? Math.round(gaps[Math.floor(gaps.length * 0.5)] * 10) / 10 : null,
            p95: gaps.length ? Math.round(gaps[Math.floor(gaps.length * 0.95)] * 10) / 10 : null,
            longFrames: long,
          });
        }
      }
      requestAnimationFrame(frame);
    });
  }

  function glassFps() {
    var scroller = document.querySelector("main .overflow-auto");
    var glassCount = 0;
    var all = document.querySelectorAll("*");
    for (var i = 0; i < all.length; i += 1) {
      var cs = getComputedStyle(all[i]);
      var f = cs.backdropFilter || cs.webkitBackdropFilter || "";
      if (f && f !== "none") glassCount += 1;
    }
    var result = { scroller: !!scroller, glassElements: glassCount };
    var off = document.createElement("style");
    off.textContent = "*,*::before,*::after{backdrop-filter:none!important;-webkit-backdrop-filter:none!important}";
    // Warm up, then alternate on/off twice so drift in the emulator evens out.
    return frameRun(scroller, 1500)
      .then(function () { return frameRun(scroller, 4000); })
      .then(function (r) { result.glassOn1 = r; document.head.appendChild(off); return sleep(300); })
      .then(function () { return frameRun(scroller, 4000); })
      .then(function (r) { result.glassOff1 = r; off.parentNode.removeChild(off); return sleep(300); })
      .then(function () { return frameRun(scroller, 4000); })
      .then(function (r) { result.glassOn2 = r; document.head.appendChild(off); return sleep(300); })
      .then(function () { return frameRun(scroller, 4000); })
      .then(function (r) {
        result.glassOff2 = r;
        off.parentNode.removeChild(off);
        if (scroller) scroller.scrollTop = 0;
        return result;
      });
  }

  function settle(promise) {
    return promise.then(
      function (value) {
        var summary = value;
        if (value && value.byteLength !== undefined) {
          summary = "bytes:" + value.byteLength;
        } else if (value && typeof value === "object") {
          summary = {};
          for (var key in value) {
            var v = value[key];
            summary[key] = typeof v === "string" ? v.slice(0, 160) : (v && v.byteLength !== undefined ? "bytes:" + v.byteLength : v);
          }
        }
        return { ok: true, value: summary };
      },
      function (error) { return { ok: false, error: String((error && error.message) || error).slice(0, 300) }; }
    );
  }

  function network() {
    // reqwest (rustls-platform-verifier 0.7) and Edge read-aloud's websocket
    // (verifier 0.6) are the two TLS paths src-tauri/src/android_tls.rs sets up.
    var out = {};
    return settle(withTimeout(invoke("speech_dictionary_audio", { text: "hello", accent: "us" }), 40000))
      .then(function (r) { out.youdaoAudioHttps = r; return settle(withTimeout(invoke("speech_edge_audio", { text: "Hello there.", accent: "us" }), 40000)); })
      .then(function (r) { out.edgeTtsWss = r; return settle(withTimeout(invoke("dictionary_lookup_word", { word: "serendipity" }), 40000)); })
      .then(function (r) { out.dictionaryLookup = r; return out; });
  }

  function voices() {
    if (!("speechSynthesis" in window)) return Promise.resolve({ present: false });
    return new Promise(function (done) {
      var list = speechSynthesis.getVoices();
      if (list.length) return done({ present: true, voices: list.length });
      speechSynthesis.onvoiceschanged = function () { done({ present: true, voices: speechSynthesis.getVoices().length }); };
      realSetTimeout(function () { done({ present: true, voices: speechSynthesis.getVoices().length }); }, 3000);
    });
  }

  function navigate(path) {
    history.pushState({}, "", path);
    dispatchEvent(new PopStateEvent("popstate"));
    return sleep(500);
  }

  var before = Promise.resolve()
    .then(function () { return say("STEP launch"); })
    .then(function () { return probe("env", environment()); })
    .then(function () {
      // Wait for the app to render something (or give up after 60 s and say so).
      var end = Date.now() + 60000;
      function poll() {
        var text = document.body ? document.body.innerText.replace(/\s+/g, " ").trim() : "";
        if (text.length > 0 && hasInvoke()) return probe("rendered", { msSinceNavigationStart: Math.round(performance.now()), text: text.slice(0, 160), errors: errors.slice(0, 10) });
        if (Date.now() > end) return probe("rendered", { msSinceNavigationStart: null, text: text.slice(0, 160), errors: errors.slice(0, 10), tauri: hasInvoke() });
        return sleep(100).then(poll);
      }
      return poll();
    })
    .then(function () { return hasInvoke() ? sleep(2500).then(network).then(function (r) { return probe("network", r); }) : null; })
    .then(voices)
    .then(function (r) { return probe("speech", r); })
    .then(function () { return say("STEP glass"); })
    .then(glassFps)
    .then(function (r) { return probe("glass", r); })
    .catch(function (error) { return probe("probeError", String((error && error.stack) || error).slice(0, 600)); });
  window.__lanternBeforeSmoke = before;

  // After the smoke driver: the system back key, then import through the
  // system file picker (content:// URI), each needing the shell to act.
  window.__lanternAfterSmoke = function (bookId) {
    var result = {};
    return Promise.resolve()
      .then(function () { return navigate("/"); })
      .then(function () { return sleep(1500); })
      .then(function () {
        var picked = settle(withTimeout(invoke("import_book_from_dialog"), 90000));
        return sleep(2500).then(function () { return say("ASK picker"); }).then(function () { return picked; });
      })
      .then(function (r) { return probe("picker", r); })
      .then(function () { return settle(invoke("list_books", { limit: 20 })); })
      .then(function (r) {
        var books = r.ok && r.value && r.value.books ? r.value.books.map(function (b) { return b.title; }) : r;
        return probe("booksAfterPicker", books);
      })
      .then(function () { return probe("lateErrors", errors.slice(0, 20)); })
      // Last, because on some setups the back key closes the app.
      .then(function () { return bookId ? navigate("/reader/" + bookId) : null; })
      .then(function () { return sleep(4000); })
      .then(function () {
        result.beforeBack = window.location.pathname;
        return say("ASK back");
      })
      .then(function () { return sleep(5000); })
      .then(function () {
        result.afterBack = window.location.pathname;
        return probe("back", result);
      })
      .catch(function (error) { return probe("afterError", String((error && error.stack) || error).slice(0, 600)); });
  };
})();
