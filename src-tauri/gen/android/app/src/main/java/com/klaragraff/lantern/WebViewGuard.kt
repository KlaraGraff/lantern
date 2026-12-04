package com.klaragraff.lantern

import android.app.Activity
import android.content.ActivityNotFoundException
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.webkit.WebView
import androidx.appcompat.app.AlertDialog

/**
 * The reader's JavaScript needs Chrome 91 or newer: on older System WebViews
 * (common on phones that no longer get Play updates) the page stays blank with
 * no message, because the script fails to parse before any of our code runs.
 * So the check lives here, in native code, and asks the person to update.
 */
object WebViewGuard {
  const val MIN_MAJOR = 91
  private const val WEBVIEW_PACKAGE = "com.google.android.webview"

  /** "91.0.4472.88" -> 91. Null when the string has no leading number. */
  fun majorVersion(versionName: String?): Int? =
    versionName?.trim()?.takeWhile { it.isDigit() }?.toIntOrNull()

  fun isTooOld(major: Int?): Boolean = major != null && major < MIN_MAJOR

  @Suppress("DEPRECATION")
  private fun installedMajor(activity: Activity): Int? {
    val name = try {
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
        WebView.getCurrentWebViewPackage()?.versionName
      } else {
        activity.packageManager.getPackageInfo(WEBVIEW_PACKAGE, 0).versionName
      }
    } catch (_: PackageManager.NameNotFoundException) {
      null
    } catch (_: RuntimeException) {
      null
    }
    return majorVersion(name)
  }

  /** Shows the dialog once per launch when the WebView is too old. */
  fun checkAndWarn(activity: Activity) {
    val major = installedMajor(activity)
    if (!isTooOld(major)) return
    val updatePackage = try {
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
        WebView.getCurrentWebViewPackage()?.packageName
      } else null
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
