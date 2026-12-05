package com.klaragraff.lantern

import android.app.Activity
import android.content.Context
import android.net.ConnectivityManager
import android.net.Network
import android.net.NetworkCapabilities
import android.os.Build
import app.tauri.Logger
import app.tauri.annotation.Command
import app.tauri.annotation.InvokeArg
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Channel
import app.tauri.plugin.Invoke
import app.tauri.plugin.JSObject
import app.tauri.plugin.Plugin

@InvokeArg
class NetworkWatchArgs {
  lateinit var handler: Channel
}

/**
 * Whether the connection is metered (package 10: on mobile data the
 * cloud-drive sync keeps book files on the phone until Wi-Fi, unless the
 * reader allowed it). Rust asks once at startup with a channel
 * (`platform/network.rs`); every change of the default network's metered
 * state goes down it as `{ "metered": bool }`.
 *
 * "Metered" is the system's own answer: mobile data, and any Wi-Fi the user
 * marked as metered (a phone's hotspot). No network at all reads as not
 * metered: nothing moves then anyway.
 */
@TauriPlugin
class NetworkPlugin(private val activity: Activity) : Plugin(activity) {
  private val lock = Any()
  private var handler: Channel? = null
  private var callback: ConnectivityManager.NetworkCallback? = null
  private var last: Boolean? = null
  private var current: Network? = null

  private val manager: ConnectivityManager?
    get() = activity.applicationContext.getSystemService(Context.CONNECTIVITY_SERVICE) as? ConnectivityManager

  @Command
  fun watch(invoke: Invoke) {
    val args = invoke.parseArgs(NetworkWatchArgs::class.java)
    synchronized(lock) { handler = args.handler }
    val connectivity = manager
    if (connectivity != null && callback == null) {
      // The default network's own callbacks are the answer. A switch (Wi-Fi
      // off, mobile data the new default) arrives as the new network's
      // capabilities, and the old one's `onLost` may come after them: asking
      // `activeNetwork` then can read null mid-switch and undo the answer.
      // So a loss counts only for the network last reported as the default.
      val cb = object : ConnectivityManager.NetworkCallback() {
        override fun onCapabilitiesChanged(network: Network, caps: NetworkCapabilities) {
          val metered = isMetered(caps)
          synchronized(lock) { current = network }
          Logger.info("network: default $network metered=$metered")
          report(metered)
        }

        override fun onLost(network: Network) {
          val wasDefault = synchronized(lock) {
            (current == null || current == network).also { if (it) current = null }
          }
          Logger.info("network: lost $network (default: $wasDefault)")
          if (wasDefault) report(false)
        }
      }
      try {
        connectivity.registerDefaultNetworkCallback(cb)
        callback = cb
      } catch (ex: Exception) {
        Logger.error("network: cannot watch the connection: ${ex.message}")
      }
    }
    val now = currentlyMetered()
    synchronized(lock) { last = now }
    invoke.resolve(JSObject().apply { put("metered", now) })
  }

  private fun currentlyMetered(): Boolean {
    val connectivity = manager ?: return false
    val network = connectivity.activeNetwork ?: return false
    val caps = connectivity.getNetworkCapabilities(network) ?: return false
    return isMetered(caps)
  }

  private fun isMetered(caps: NetworkCapabilities): Boolean {
    if (caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_NOT_METERED)) return false
    // A carrier's unmetered plan, when the system knows of one (Android 11+).
    if (Build.VERSION.SDK_INT >= 30 &&
      caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_TEMPORARILY_NOT_METERED)
    ) return false
    return true
  }

  private fun report(metered: Boolean) {
    val channel = synchronized(lock) {
      if (last == metered) return
      last = metered
      handler
    } ?: return
    try {
      channel.send(JSObject().apply { put("metered", metered) })
    } catch (ex: Exception) {
      Logger.error("network: could not report a change: ${ex.message}")
    }
  }
}
