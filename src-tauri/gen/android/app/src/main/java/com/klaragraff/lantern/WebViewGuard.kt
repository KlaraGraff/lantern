package com.klaragraff.lantern

import android.app.Activity
import android.content.ActivityNotFoundException
import android.content.Intent
import android.net.Uri
import android.webkit.WebSettings
import androidx.appcompat.app.AlertDialog
import androidx.webkit.WebViewCompat

/**
 * The reader's JavaScript needs Chrome 91 or newer: on older System WebViews
 * (common on phones that no longer get Play updates) the page stays blank with
 * no message, because the script fails to parse before any of our code runs.
 * So the check lives here, in native code, and asks the person to update.
 */
object WebViewGuard {
  const val MIN_MAJOR = 91
  private const val WEBVIEW_PACKAGE = "com.google.android.webview"

  /** "...Chrome/91.0.4472.88 Mobile..." -> 91. Null when the user agent has no Chrome token. */
  fun majorFromUserAgent(userAgent: String?): Int? {
    val at = userAgent?.indexOf("Chrome/") ?: -1
    if (at < 0) return null
    return userAgent!!.substring(at + "Chrome/".length).takeWhile { it.isDigit() }.toIntOrNull()
  }

  fun isTooOld(major: Int?): Boolean = major != null && major < MIN_MAJOR

  // The engine's own Chrome version, from the user agent it reports: right for
  // whichever app provides the WebView (Google's, Chrome itself on Android 7–9,
  // or a vendor build), where a package version number is not.
  private fun installedMajor(activity: Activity): Int? = try {
    majorFromUserAgent(WebSettings.getDefaultUserAgent(activity))
  } catch (_: RuntimeException) {
    null
  }

  /** Shows the dialog once per launch when the WebView is too old. */
  fun checkAndWarn(activity: Activity) {
    val major = installedMajor(activity)
    if (!isTooOld(major)) return
    val updatePackage = try {
      WebViewCompat.getCurrentWebViewPackage(activity)?.packageName
    } catch (_: RuntimeException) {
      null
    } ?: WEBVIEW_PACKAGE
    AlertDialog.Builder(activity)
      .setTitle(R.string.webview_old_title)
      .setMessage(activity.getString(R.string.webview_old_message, major, MIN_MAJOR))
      .setCancelable(true)
      .setPositiveButton(R.string.webview_old_update) { _, _ ->
        val market = Intent(Intent.ACTION_VIEW, Uri.parse("market://details?id=$updatePackage"))
        try {
          activity.startActivity(market)
        } catch (_: ActivityNotFoundException) {
          try {
            activity.startActivity(
              Intent(Intent.ACTION_VIEW, Uri.parse("https://play.google.com/store/apps/details?id=$updatePackage"))
            )
          } catch (_: ActivityNotFoundException) {
          }
        }
      }
      .setNegativeButton(R.string.webview_old_dismiss, null)
      .show()
  }
}
