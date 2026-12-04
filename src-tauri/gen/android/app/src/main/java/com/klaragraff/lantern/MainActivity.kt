package com.klaragraff.lantern

import android.app.ActivityManager
import android.graphics.Color
import android.os.Bundle
import android.view.View
import android.webkit.JavascriptInterface
import android.webkit.WebView
import androidx.activity.OnBackPressedCallback
import androidx.activity.SystemBarStyle
import androidx.activity.enableEdgeToEdge
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat

/**
 * The Android shell around the WebView (package 7). Four jobs, each answered
 * by the web layer through the `LanternAndroid` bridge below
 * (`src/services/android-shell.ts` is the other half):
 *
 * - **Safe area.** The app draws edge to edge, like the iPhone build, but
 *   Android's WebView reports `env(safe-area-inset-*)` as 0 there. The system
 *   bar and cutout insets are read here and handed to the page as CSS pixels;
 *   `index.css` prefers them over `env()`.
 * - **Keyboard.** Edge-to-edge turns off `adjustResize`'s automatic resizing,
 *   so the WebView is lifted above the keyboard by padding its parent. The
 *   page then sees a shorter viewport, which is what `keyboard-viewport.ts`
 *   already handles on the iPhone.
 * - **Back.** The system back button or gesture asks the page first (close
 *   the topmost card or panel, then leave the page); only when the page has
 *   nothing left to close does the app go to the background. Tauri's
 *   AppPlugin registers its own back callback, which Android asks first; the
 *   page listens for its "back-button" event (android-shell.ts), so that
 *   callback lands in the same `__lanternSystemBack` as this one.
 * - **Status and navigation bar icons.** Dark or light to match whatever the
 *   page paints under each bar, which the page reports.
 */
class MainActivity : TauriActivity() {
  // Back is ours, not the WebView history's (WryActivity's default).
  override val handleBackNavigation: Boolean = false

  private var webView: WebView? = null
  private lateinit var content: View

  /** The insets as the page wants them, JSON in CSS pixels. Read from the bridge thread. */
  @Volatile private var insetsJson: String = """{"top":0,"right":0,"bottom":0,"left":0}"""

  /** Last bar style pushed, so repeated reports cost nothing. */
  private var barStyle: Pair<Boolean, Boolean>? = null

  override fun onCreate(savedInstanceState: Bundle?) {
    enableEdgeToEdge()
    super.onCreate(savedInstanceState)
    WebViewGuard.checkAndWarn(this)
    // A book opened from another app ("Open with", "Share"). Not when the
    // system restores the activity: its intent was handled before.
    if (savedInstanceState == null) BookIntakeIntents.offer(intent)

    content = findViewById(android.R.id.content)
    ViewCompat.setOnApplyWindowInsetsListener(content) { view, insets ->
      val bars = insets.getInsets(
        WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout(),
      )
      val keyboard =
        if (insets.isVisible(WindowInsetsCompat.Type.ime())) {
          insets.getInsets(WindowInsetsCompat.Type.ime()).bottom
        } else {
          0
        }
      // What adjustResize used to do: the WebView ends where the keys begin.
      view.setPadding(0, 0, 0, keyboard)

      val density = resources.displayMetrics.density
      fun css(px: Int) = Math.round(px / density * 10f) / 10f
      // The navigation bar sits behind the keyboard, so a page sized above the
      // keys owes it no room.
      val bottom = if (keyboard > 0) 0f else css(bars.bottom)
      // Three-button navigation takes taps across its whole bar; a gesture
      // handle does not, and a floating bar may ride inside its band.
      val buttons = insets.getInsets(WindowInsetsCompat.Type.tappableElement()).bottom > 0
      insetsJson =
        """{"top":${css(bars.top)},"right":${css(bars.right)},"bottom":$bottom,"left":${css(bars.left)},"buttons":$buttons}"""
      pushInsets()
      // Consumed: the page gets the numbers from us, and a WebView that also
      // applied them would count them twice.
      WindowInsetsCompat.CONSUMED
    }

    onBackPressedDispatcher.addCallback(
      this,
      object : OnBackPressedCallback(true) {
        override fun handleOnBackPressed() {
          val view = webView
          if (view == null) {
            leaveApp()
            return
          }
          // The page answers asynchronously (it has to see whether anything
          // closed); it calls `LanternAndroid.leaveApp()` when nothing did.
          // "0" means the page is not listening at all — still loading, or
          // failed — and then back leaves straight away.
          view.evaluateJavascript(
            "(function(){if(typeof window.__lanternSystemBack==='function'){window.__lanternSystemBack();return 1}return 0})()",
          ) { result -> if (result != "1") leaveApp() }
        }
      },
    )
  }

  override fun onWebViewCreate(webView: WebView) {
    this.webView = webView
    webView.addJavascriptInterface(Bridge(), "LanternAndroid")
    ViewCompat.requestApplyInsets(content)
  }

  private fun pushInsets() {
    webView?.evaluateJavascript(
      "window.__lanternAndroidInsets&&window.__lanternAndroidInsets($insetsJson)",
      null,
    )
  }

  /** Background, not finish: the Android 12+ behaviour for a launcher's root activity. */
  private fun leaveApp() {
    moveTaskToBack(true)
  }

  private fun applyBarStyle(topDark: Boolean, bottomDark: Boolean) {
    if (barStyle == Pair(topDark, bottomDark)) return
    barStyle = Pair(topDark, bottomDark)
    // Transparent bars with dark or light icons. The page paints under both
    // bars, so the icons follow the page, not the system's night mode.
    fun style(dark: Boolean) =
      if (dark) SystemBarStyle.dark(Color.TRANSPARENT)
      else SystemBarStyle.light(Color.TRANSPARENT, Color.TRANSPARENT)
    enableEdgeToEdge(style(topDark), style(bottomDark))
  }

  /**
   * Phones that drop frames under the glass bars' backdrop blur get the
   * opaque paper bars instead (decided 2026-12-03: two tiers by device, no
   * setting). Measured on the package-0 emulators: blur cost 20–40% of the
   * frame rate. Under 3.5 GiB catches the 2–3 GB phones and spares the 4 GB
   * ones (which report about 3.7).
   */
  private fun isLowEndDevice(): Boolean {
    val manager = getSystemService(ActivityManager::class.java) ?: return false
    if (manager.isLowRamDevice) return true
    val memory = ActivityManager.MemoryInfo()
    manager.getMemoryInfo(memory)
    return memory.totalMem < 3584L * 1024 * 1024
  }

  /**
   * Called from the page on WebView's bridge thread; anything touching views
   * goes back to the main thread. Every method is harmless to call from any
   * frame — the book's own iframes see this object too.
   */
  inner class Bridge {
    @JavascriptInterface
    fun insets(): String = insetsJson

    @JavascriptInterface
    fun setBarStyle(topDark: Boolean, bottomDark: Boolean) {
      runOnUiThread { applyBarStyle(topDark, bottomDark) }
    }

    @JavascriptInterface
    fun leaveApp() {
      runOnUiThread { this@MainActivity.leaveApp() }
    }

    @JavascriptInterface
    fun solidGlass(): Boolean = isLowEndDevice()
  }
}
