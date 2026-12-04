package com.klaragraff.lantern

import android.app.Activity
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.speech.tts.TextToSpeech
import android.speech.tts.UtteranceProgressListener
import android.speech.tts.Voice
import app.tauri.annotation.Command
import app.tauri.annotation.InvokeArg
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.JSArray
import app.tauri.plugin.JSObject
import app.tauri.plugin.Plugin
import java.util.Locale

/**
 * The system text-to-speech engine, for a WebView that has no `speechSynthesis`.
 *
 * Registered from `src/platform/android/speech.rs`; the JavaScript side is
 * `src/components/speech/android-speech.ts`, which rebuilds the Web Speech API
 * on these three commands so nothing above it knows the difference.
 *
 * - `voices` lists the installed voices.
 * - `speak` answers only when the utterance is over — finished, stopped or
 *   failed — and says how far it got, so a pause can be resumed from the word
 *   it reached even though Android's engine has no pause of its own.
 * - `stop` silences everything up to a given utterance id. Ids only grow, so a
 *   `speak` that arrives after a `stop` meant for it (the two can cross on the
 *   way here) is answered as stopped instead of being spoken.
 */
@InvokeArg
class SpeakArgs {
  var id: Long = 0
  var text: String = ""
  var lang: String? = null
  var voice: String? = null
  var rate: Float = 1f
  var pitch: Float = 1f
  var volume: Float = 1f
}

@InvokeArg
class StopArgs {
  var through: Long = 0
}

@TauriPlugin
class SpeechPlugin(private val activity: Activity) : Plugin(activity) {
  private val lock = Any()
  private var engine: TextToSpeech? = null
  /** null while the engine is still binding; then whether it came up. */
  private var ready: Boolean? = null
  /** Work that arrived before the engine was ready. */
  private val waiting = mutableListOf<() -> Unit>()
  /** The utterance being spoken and the call to answer when it ends. */
  private var current: Spoken? = null
  /** Every id at or below this has been stopped. */
  private var stoppedThrough = 0L

  private class Spoken(
    val id: Long,
    val invoke: Invoke,
    /** Engine utterance ids, one per part, in order. */
    val parts: List<String>,
    /** Where each part starts in the original text. */
    val offsets: List<Int>,
  ) {
    /** Character offset in the original text of the last word the engine reached. */
    var reached = 0
    var finished = false
  }

  /** Which binding attempt is current; a late answer from an older one is ignored. */
  private var attempt = 0
  private val main = Handler(Looper.getMainLooper())

  /**
   * Binds the engine on first use rather than at launch: most sessions never
   * speak. A failed bind is retried on the next call (the user may have
   * installed or enabled an engine since), and a bind that never answers is
   * given up after `INIT_TIMEOUT_MS` so no call waits forever.
   */
  private fun withEngine(work: () -> Unit) {
    synchronized(lock) {
      if (ready == true) {
        // Fall through to run it outside the lock.
      } else {
        waiting.add(work)
        if (engine == null) bind()
        return
      }
    }
    work()
  }

  /** Must hold `lock`. */
  private fun bind() {
    val mine = ++attempt
    ready = null
    // The answer is posted rather than handled in place: the constructor can
    // answer synchronously, before `engine` is stored, and `bind` runs under
    // `lock`, so a posted `settleInit` always finds the engine in place.
    engine = TextToSpeech(activity.applicationContext) { status ->
      val ok = status == TextToSpeech.SUCCESS
      main.post { settleInit(mine, ok) }
    }
    main.postDelayed({ settleInit(mine, false) }, INIT_TIMEOUT_MS)
  }

  private fun settleInit(which: Int, ok: Boolean) {
    val queued: List<() -> Unit>
    synchronized(lock) {
      // A superseded attempt, or one already decided (init answered, or timed out).
      if (which != attempt || ready != null) return
      ready = ok
      if (ok) {
        engine?.setOnUtteranceProgressListener(progress)
      } else {
        // Leave nothing behind, so the next call binds afresh.
        try { engine?.shutdown() } catch (e: Exception) {}
        engine = null
        attempt++
      }
      queued = waiting.toList()
      waiting.clear()
    }
    // Each queued call finds the engine with `usable()` and answers either way.
    queued.forEach { it() }
  }

  private fun usable(): TextToSpeech? = synchronized(lock) { if (ready == true) engine else null }

  @Command
  fun voices(invoke: Invoke) {
    withEngine {
      val tts = usable()
      val result = JSObject()
      val list = JSArray()
      if (tts != null) {
        val installed: Set<Voice> = try { tts.voices ?: emptySet() } catch (e: Exception) { emptySet() }
        val fallback = try { tts.defaultVoice } catch (e: Exception) { null }
        // The engine's own default first, then voices that work offline, so
        // "the first voice for this accent" is one that speaks without a network.
        installed
          .filter { !it.features.contains(TextToSpeech.Engine.KEY_FEATURE_NOT_INSTALLED) }
          .sortedWith(compareBy<Voice>({ it.name != fallback?.name }, { it.isNetworkConnectionRequired }, { it.name }))
          .forEach { voice ->
            val entry = JSObject()
            entry.put("id", voice.name)
            entry.put("lang", voice.locale.toLanguageTag())
            entry.put("local", !voice.isNetworkConnectionRequired)
            entry.put("default", voice.name == fallback?.name)
            list.put(entry)
          }
      }
      result.put("available", tts != null)
      result.put("voices", list)
      invoke.resolve(result)
    }
  }

  @Command
  fun speak(invoke: Invoke) {
    val args = invoke.parseArgs(SpeakArgs::class.java)
    withEngine {
      val tts = usable()
      if (tts == null) {
        invoke.reject("no text-to-speech engine", "unavailable")
        return@withEngine
      }
      synchronized(lock) {
        if (args.id <= stoppedThrough) {
          invoke.resolve(outcome("stopped", 0))
          return@withEngine
        }
        finishCurrent("interrupted")

        val limit = maxOf(1, TextToSpeech.getMaxSpeechInputLength() - 1)
        val pieces = split(args.text, limit)
        if (pieces.isEmpty()) {
          invoke.resolve(outcome("done", 0))
          return@withEngine
        }

        applyVoice(tts, args)
        tts.setSpeechRate(args.rate.coerceIn(0.1f, 10f))
        tts.setPitch(args.pitch.coerceIn(0.1f, 2f))

        val ids = pieces.indices.map { "${args.id}:$it" }
        val spoken = Spoken(args.id, invoke, ids, pieces.map { it.first })
        current = spoken
        val params = Bundle().apply {
          putFloat(TextToSpeech.Engine.KEY_PARAM_VOLUME, args.volume.coerceIn(0f, 1f))
        }
        pieces.forEachIndexed { index, (_, text) ->
          val mode = if (index == 0) TextToSpeech.QUEUE_FLUSH else TextToSpeech.QUEUE_ADD
          if (tts.speak(text, mode, params, ids[index]) != TextToSpeech.SUCCESS) {
            tts.stop()
            finishCurrent("error")
            return@withEngine
          }
        }
      }
    }
  }

  @Command
  fun stop(invoke: Invoke) {
    val args = invoke.parseArgs(StopArgs::class.java)
    synchronized(lock) {
      if (args.through > stoppedThrough) stoppedThrough = args.through
      val spoken = current
      if (spoken != null && spoken.id <= stoppedThrough) {
        engine?.stop()
        finishCurrent("stopped")
      }
    }
    invoke.resolve()
  }

  override fun onDestroy() {
    synchronized(lock) {
      finishCurrent("stopped")
      engine?.shutdown()
      engine = null
      ready = null
      attempt++
    }
  }

  /** Must hold `lock`. Answers the current utterance's call once. */
  private fun finishCurrent(how: String) {
    val spoken = current ?: return
    current = null
    if (spoken.finished) return
    spoken.finished = true
    if (how == "error") spoken.invoke.reject("speech failed", "unavailable")
    else spoken.invoke.resolve(outcome(how, spoken.reached))
  }

  private fun outcome(how: String, reached: Int): JSObject {
    val result = JSObject()
    result.put("outcome", how)
    result.put("reached", reached)
    return result
  }

  private fun applyVoice(tts: TextToSpeech, args: SpeakArgs) {
    val wanted = args.voice?.let { name -> tts.voices?.firstOrNull { it.name == name } }
    if (wanted != null && tts.setVoice(wanted) == TextToSpeech.SUCCESS) return
    val lang = args.lang?.takeIf { it.isNotBlank() }
    val locale = if (lang != null) Locale.forLanguageTag(lang) else Locale.getDefault()
    tts.setLanguage(locale)
  }

  private val progress = object : UtteranceProgressListener() {
    override fun onStart(utteranceId: String?) {}

    override fun onRangeStart(utteranceId: String?, start: Int, end: Int, frame: Int) {
      synchronized(lock) {
        val spoken = current ?: return
        val part = spoken.parts.indexOf(utteranceId)
        if (part >= 0) spoken.reached = spoken.offsets[part] + start
      }
    }

    override fun onDone(utteranceId: String?) {
      synchronized(lock) {
        val spoken = current ?: return
        val part = spoken.parts.indexOf(utteranceId)
        if (part < 0) return
        // Parts that finish before the last one only move the mark forward.
        if (part + 1 < spoken.offsets.size) {
          spoken.reached = spoken.offsets[part + 1]
          return
        }
        finishCurrent("done")
      }
    }

    override fun onStop(utteranceId: String?, interrupted: Boolean) {
      synchronized(lock) {
        val spoken = current ?: return
        if (spoken.parts.contains(utteranceId)) finishCurrent("stopped")
      }
    }

    @Deprecated("Deprecated in Java")
    override fun onError(utteranceId: String?) = failed(utteranceId)

    override fun onError(utteranceId: String?, errorCode: Int) = failed(utteranceId)

    private fun failed(utteranceId: String?) {
      synchronized(lock) {
        val spoken = current ?: return
        if (spoken.parts.contains(utteranceId)) finishCurrent("error")
      }
    }
  }

  companion object {
    /** How long a bind may go unanswered before the calls waiting on it fail. */
    const val INIT_TIMEOUT_MS = 10_000L

    /**
     * Cuts text the engine would refuse as too long into pieces at whitespace,
     * keeping where each piece starts so progress maps back onto the original.
     */
    fun split(text: String, limit: Int): List<Pair<Int, String>> {
      val pieces = mutableListOf<Pair<Int, String>>()
      var start = 0
      while (start < text.length) {
        while (start < text.length && text[start].isWhitespace()) start++
        if (start >= text.length) break
        var end = minOf(text.length, start + limit)
        if (end < text.length) {
          val space = text.lastIndexOf(' ', end)
          if (space > start) end = space
        }
        pieces.add(start to text.substring(start, end))
        start = end
      }
      return pieces
    }
  }
}
