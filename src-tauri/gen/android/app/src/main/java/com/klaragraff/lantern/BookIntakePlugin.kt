package com.klaragraff.lantern

import android.app.Activity
import android.content.ClipData
import android.content.ContentResolver
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.provider.OpenableColumns
import android.webkit.MimeTypeMap
import androidx.activity.result.ActivityResult
import androidx.core.content.FileProvider
import app.tauri.Logger
import app.tauri.annotation.ActivityCallback
import app.tauri.annotation.Command
import app.tauri.annotation.InvokeArg
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Channel
import app.tauri.plugin.Invoke
import app.tauri.plugin.JSArray
import app.tauri.plugin.JSObject
import app.tauri.plugin.Plugin
import java.io.File
import java.util.UUID

/**
 * Books other apps opened in Lantern, queued per process. MainActivity offers
 * every fresh intent here (first launch, and a new activity in a process that
 * outlived its previous one); the plugin's `onNewIntent` covers the running
 * activity. The plugin drains it once Rust is listening.
 */
object BookIntakeIntents {
  private val queue = mutableListOf<Intent>()
  private var listener: (() -> Unit)? = null

  /** From `MainActivity.onCreate`, only when it was not restored from saved state. */
  fun offer(intent: Intent?) {
    if (intent == null) return
    // Reopened from Recents, the activity gets its original intent again;
    // that book was imported the first time.
    if ((intent.flags and Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY) != 0) return
    if (intent.action == Intent.ACTION_MAIN) return
    val notify = synchronized(this) {
      queue.add(intent)
      listener
    }
    notify?.invoke()
  }

  internal fun drain(): List<Intent> = synchronized(this) {
    val out = queue.toList()
    queue.clear()
    out
  }

  internal fun listen(onOffer: () -> Unit) {
    synchronized(this) { listener = onOffer }
  }
}

@InvokeArg
class OpenHandlerArgs {
  lateinit var handler: Channel
}

@InvokeArg
class ShareFileArgs {
  lateinit var path: String
}

/**
 * Books arriving from outside the app: the system file picker, and other apps'
 * "Open with" / "Share" (see the intent filters in AndroidManifest.xml).
 *
 * Both hand over `content://` URIs, which Rust cannot open as paths. Each one is
 * copied here, through ContentResolver, into `cacheDir/book-intake/<random>/`
 * under the provider's display name, and Rust imports that copy with the same
 * code as every other platform, then deletes the folder
 * (`platform/android/book_intake.rs`). The webview never sees a URI or a path.
 */
@TauriPlugin
class BookIntakePlugin(private val activity: Activity) : Plugin(activity) {
  private val lock = Any()
  private var handler: Channel? = null
  private val pending = mutableListOf<Uri>()

  init {
    // Copies left by an earlier process that died mid-import. Nothing has been
    // copied yet in this one: the plugin is created before any command runs.
    // Once per process, in case Tauri ever creates the plugin again.
    if (!swept) {
      swept = true
      try {
        File(activity.cacheDir, "book-intake").deleteRecursively()
      } catch (_: Exception) {
      }
    }
  }

  @Command
  fun pickBooks(invoke: Invoke) {
    try {
      val intent = Intent(Intent.ACTION_OPEN_DOCUMENT).apply {
        addCategory(Intent.CATEGORY_OPENABLE)
        // Every type: providers label EPUB, FB2 and Markdown inconsistently
        // (often application/octet-stream), so a MIME filter greys out books
        // that open fine. Rust filters by extension and names what it skipped.
        type = "*/*"
        putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true)
      }
      startActivityForResult(invoke, intent, "pickBooksResult")
    } catch (ex: Exception) {
      Logger.error("book-intake: picker failed to open: ${ex.message}")
      invoke.reject(ex.message ?: "BOOK_PICKER_UNAVAILABLE")
    }
  }

  /**
   * 从其他设备导入: one file of any type (a `.lantern` export carries no
   * MIME type providers agree on), copied into the cache like a book.
   */
  @Command
  fun pickFile(invoke: Invoke) {
    try {
      val intent = Intent(Intent.ACTION_OPEN_DOCUMENT).apply {
        addCategory(Intent.CATEGORY_OPENABLE)
        type = "*/*"
      }
      startActivityForResult(invoke, intent, "pickBooksResult")
    } catch (ex: Exception) {
      Logger.error("book-intake: picker failed to open: ${ex.message}")
      invoke.reject(ex.message ?: "TRANSFER_PICKER_UNAVAILABLE")
    }
  }

  /**
   * 导出到其他设备: a fresh `cacheDir/transfer-out/<random>/` for Rust to
   * write the export into. Exports older than a day are removed first; a
   * newer one may still be read by the app it was shared to (a drive app
   * uploading in the background, a mail draft).
   */
  @Command
  fun exportDir(invoke: Invoke) {
    try {
      val root = File(activity.cacheDir, EXPORT_DIR)
      val dayAgo = System.currentTimeMillis() - 24L * 60 * 60 * 1000
      root.listFiles()?.forEach { old ->
        if (old.lastModified() < dayAgo) old.deleteRecursively()
      }
      val dir = File(root, UUID.randomUUID().toString())
      if (!dir.mkdirs()) throw IllegalStateException("cannot create ${dir.path}")
      invoke.resolve(JSObject().apply { put("path", dir.absolutePath) })
    } catch (ex: Exception) {
      invoke.reject(ex.message ?: "TRANSFER_SHARE_FAILED")
    }
  }

  /**
   * Hand an export to the system share sheet: another app (chat, mail, a
   * cloud drive) or "save to Files". Only a file Rust wrote under
   * `exportDir`, shared read-only through the app's FileProvider.
   */
  @Command
  fun shareFile(invoke: Invoke) {
    try {
      val args = invoke.parseArgs(ShareFileArgs::class.java)
      val root = File(activity.cacheDir, EXPORT_DIR).canonicalFile
      val file = File(args.path).canonicalFile
      if (!file.isFile || file.parentFile?.parentFile != root) {
        invoke.reject("TRANSFER_SHARE_FAILED")
        return
      }
      val uri = FileProvider.getUriForFile(activity, "${activity.packageName}.fileprovider", file)
      val send = Intent(Intent.ACTION_SEND).apply {
        type = "application/octet-stream"
        putExtra(Intent.EXTRA_STREAM, uri)
        putExtra(Intent.EXTRA_TITLE, file.name)
        clipData = ClipData.newRawUri(file.name, uri)
        addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
      }
      val chooser = Intent.createChooser(send, file.name).apply {
        addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
      }
      activity.runOnUiThread {
        try {
          activity.startActivity(chooser)
          invoke.resolve()
        } catch (ex: Exception) {
          Logger.error("book-intake: share sheet failed: ${ex.message}")
          invoke.reject(ex.message ?: "TRANSFER_SHARE_FAILED")
        }
      }
    } catch (ex: Exception) {
      Logger.error("book-intake: share failed: ${ex.message}")
      invoke.reject(ex.message ?: "TRANSFER_SHARE_FAILED")
    }
  }

  @ActivityCallback
  fun pickBooksResult(invoke: Invoke, result: ActivityResult) {
    val uris = if (result.resultCode == Activity.RESULT_OK) urisOf(result.data) else emptyList()
    // Copying a large PDF from a cloud provider can take a while; keep it off
    // the main thread.
    Thread {
      try {
        invoke.resolve(copyAll(uris))
      } catch (ex: Exception) {
        invoke.reject(ex.message ?: "BOOK_IMPORT_PATH_INVALID")
      }
    }.start()
  }

  /**
   * Rust calls this once at startup with a channel. Books opened before that
   * (the launch intent) and after it (`onNewIntent`) are copied and sent down
   * the channel; Rust imports them like a drop on the desktop window.
   */
  @Command
  fun setOpenHandler(invoke: Invoke) {
    val args = invoke.parseArgs(OpenHandlerArgs::class.java)
    synchronized(lock) { handler = args.handler }
    invoke.resolve()
    BookIntakeIntents.listen { takeOffered() }
    takeOffered()
  }

  private fun takeOffered() {
    val uris = BookIntakeIntents.drain().flatMap { urisOf(it) }
    if (uris.isEmpty()) return
    synchronized(lock) { pending.addAll(uris) }
    deliverPending()
  }

  override fun onNewIntent(intent: Intent) {
    val uris = urisOf(intent)
    if (uris.isEmpty()) return
    synchronized(lock) { pending.addAll(uris) }
    deliverPending()
  }

  private fun deliverPending() {
    val (channel, uris) = synchronized(lock) {
      val channel = handler ?: return
      if (pending.isEmpty()) return
      val uris = pending.toList()
      pending.clear()
      channel to uris
    }
    Thread {
      try {
        channel.send(copyAll(uris))
      } catch (ex: Exception) {
        Logger.error("book-intake: could not deliver opened books: ${ex.message}")
      }
    }.start()
  }

  /** VIEW (Open with), SEND and SEND_MULTIPLE (Share), and picker results. */
  private fun urisOf(intent: Intent?): List<Uri> {
    if (intent == null) return emptyList()
    val out = mutableListOf<Uri>()
    when (intent.action) {
      Intent.ACTION_VIEW -> intent.data?.let { out.add(it) }
      Intent.ACTION_SEND -> streamExtra(intent)?.let { out.add(it) }
      Intent.ACTION_SEND_MULTIPLE -> out.addAll(streamListExtra(intent))
      Intent.ACTION_MAIN -> {}
      else -> {
        // ACTION_OPEN_DOCUMENT results carry no action.
        val clip = intent.clipData
        if (clip != null) {
          for (i in 0 until clip.itemCount) clip.getItemAt(i).uri?.let { out.add(it) }
        } else {
          intent.data?.let { out.add(it) }
        }
      }
    }
    // content:// only, and never Lantern's own provider: a file:// URI or one
    // of our FileProvider URIs from another app would have Lantern read its
    // own private files on that app's behalf.
    return out.filter {
      it.scheme == ContentResolver.SCHEME_CONTENT &&
        it.authority?.startsWith(activity.packageName) != true
    }
  }

  @Suppress("DEPRECATION")
  private fun streamExtra(intent: Intent): Uri? =
    if (Build.VERSION.SDK_INT >= 33) intent.getParcelableExtra(Intent.EXTRA_STREAM, Uri::class.java)
    else intent.getParcelableExtra(Intent.EXTRA_STREAM)

  @Suppress("DEPRECATION")
  private fun streamListExtra(intent: Intent): List<Uri> =
    (if (Build.VERSION.SDK_INT >= 33) intent.getParcelableArrayListExtra(Intent.EXTRA_STREAM, Uri::class.java)
    else intent.getParcelableArrayListExtra(Intent.EXTRA_STREAM)) ?: emptyList()

  /** `{ files: [{ path, name }], failures: [{ name, error }] }` */
  private fun copyAll(uris: List<Uri>): JSObject {
    val files = JSArray()
    val failures = JSArray()
    for (uri in uris) {
      val name = displayName(uri)
      try {
        val copy = copyToCache(uri, name)
        files.put(JSObject().apply {
          put("path", copy.absolutePath)
          put("name", name)
        })
      } catch (ex: Exception) {
        Logger.error("book-intake: could not read $uri: ${ex.message}")
        failures.put(JSObject().apply {
          put("name", name)
          put("error", "BOOK_IMPORT_READ_FAILED")
        })
      }
    }
    return JSObject().apply {
      put("files", files)
      put("failures", failures)
    }
  }

  private fun copyToCache(uri: Uri, name: String): File {
    val dir = File(File(activity.cacheDir, "book-intake"), UUID.randomUUID().toString())
    if (!dir.mkdirs()) throw IllegalStateException("cannot create ${dir.path}")
    val target = File(dir, name)
    try {
      val input = activity.applicationContext.contentResolver.openInputStream(uri)
        ?: throw IllegalStateException("no stream")
      input.use { source -> target.outputStream().use { source.copyTo(it) } }
    } catch (ex: Exception) {
      dir.deleteRecursively()
      throw ex
    }
    return target
  }

  /**
   * The provider's file name, made safe as a single path segment. Without an
   * extension (some providers drop it), one is taken from the MIME type, since
   * Rust picks the importer by extension.
   */
  private fun displayName(uri: Uri): String {
    var name: String? = null
    if (uri.scheme == ContentResolver.SCHEME_CONTENT) {
      try {
        activity.applicationContext.contentResolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME), null, null, null)?.use { c ->
          if (c.moveToFirst() && !c.isNull(0)) name = c.getString(0)
        }
      } catch (_: Exception) {
      }
    }
    if (name.isNullOrBlank()) name = uri.lastPathSegment
    var safe = sanitize(name ?: "")
    if (safe.isEmpty()) safe = "book"
    val current = safe.substringAfterLast('.', "").lowercase()
    if (current !in BOOK_EXTENSIONS) {
      val mime = try { activity.applicationContext.contentResolver.getType(uri) } catch (_: Exception) { null }
      val ext = mime?.let { MimeTypeMap.getSingleton().getExtensionFromMimeType(it) }
      if (ext != null && ext.lowercase() in BOOK_EXTENSIONS) safe = "$safe.$ext"
    }
    return safe
  }

  companion object {
    @Volatile private var swept = false
    /** Exports waiting for the share sheet, under `cacheDir`. */
    private const val EXPORT_DIR = "transfer-out"
    /** Mobile's IMPORTABLE_BOOK_EXTENSIONS (src-tauri/src/commands/books/mod.rs). */
    private val BOOK_EXTENSIONS = setOf("epub", "pdf", "txt", "md", "markdown", "html", "htm", "fb2", "fbz", "cbz")
  }

  private fun sanitize(raw: String): String {
    val base = raw.substringAfterLast('/')
    val cleaned = base.filter { it >= ' ' && it != '\\' && it != ':' }.trim().trimStart('.')
    // ext4 allows 255 bytes; keep room and the extension.
    if (cleaned.toByteArray().size <= 200) return cleaned
    val dot = cleaned.lastIndexOf('.')
    val ext = if (dot > 0 && cleaned.length - dot <= 10) cleaned.substring(dot) else ""
    var stem = cleaned.substring(0, if (ext.isEmpty()) cleaned.length else dot)
    while ((stem + ext).toByteArray().size > 200) stem = stem.dropLast(1)
    return stem + ext
  }
}
