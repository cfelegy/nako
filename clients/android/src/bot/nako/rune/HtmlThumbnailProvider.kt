package bot.nako.rune

import android.app.Presentation
import android.content.ContentProvider
import android.content.ContentValues
import android.content.Context
import android.database.Cursor
import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.PixelFormat
import android.hardware.display.DisplayManager
import android.media.ImageReader
import android.net.Uri
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.os.ParcelFileDescriptor
import android.system.Os
import android.system.OsConstants
import android.view.WindowManager
import android.webkit.WebView
import java.io.FileInputStream
import java.io.FileOutputStream
import java.util.concurrent.CompletableFuture
import java.util.concurrent.TimeUnit
import kotlin.concurrent.thread

// WebView startup, page loading and drawing all need a UI thread. Use this private
// process's main thread, never the one that dispatches chat gestures.
class HtmlThumbnailProvider : ContentProvider() {
    companion object {
        private val endpoint = Uri.parse("content://bot.nako.rune.html-thumbnail/render")

        // Called by the existing thumbnail worker. A page can exceed Binder's 1 MB limit.
        fun render(context: Context, html: ByteArray): ByteArray? = runCatching {
            context.contentResolver.openFileDescriptor(endpoint, "rw")?.use { socket ->
                FileOutputStream(socket.fileDescriptor).write(html)
                Os.shutdown(socket.fileDescriptor, OsConstants.SHUT_WR)
                FileInputStream(socket.fileDescriptor).readBytes().takeIf { it.isNotEmpty() }
            }
        }.getOrNull()
    }

    override fun onCreate(): Boolean {
        if (Build.VERSION.SDK_INT >= 28) WebView.setDataDirectorySuffix("html-thumbnail")
        return true
    }

    override fun openFile(uri: Uri, mode: String): ParcelFileDescriptor {
        require(uri == endpoint && mode == "rw")
        val (client, server) = ParcelFileDescriptor.createSocketPair()
        thread(name = "html-thumbnail") {
            runCatching {
                server.use {
                    val html = FileInputStream(it.fileDescriptor).readBytes()
                    val bitmap = snapshot(html)
                    bitmap.compress(Bitmap.CompressFormat.PNG, 100, FileOutputStream(it.fileDescriptor))
                }
            }
        }
        return client
    }

    private fun snapshot(html: ByteArray): Bitmap {
        val main = Handler(Looper.getMainLooper())
        val result = CompletableFuture<Bitmap>()
        main.post {
            if (result.isDone) return@post
            val context = requireNotNull(context)
            // Use a private, fixed-density viewport. Detached pages can pause animations.
            val surface = ImageReader.newInstance(600, 400, PixelFormat.RGBA_8888, 2)
            surface.setOnImageAvailableListener({ it.acquireLatestImage()?.close() }, main)
            val display = context.getSystemService(DisplayManager::class.java).createVirtualDisplay(
                "HTML thumbnail", 600, 400, 160, surface.surface,
                DisplayManager.VIRTUAL_DISPLAY_FLAG_PRESENTATION or DisplayManager.VIRTUAL_DISPLAY_FLAG_OWN_CONTENT_ONLY,
            )
            if (display == null) {
                surface.close()
                result.cancel(false)
                return@post
            }
            val window = Presentation(context, display.display)
            window.window?.addFlags(WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE)
            val web = htmlPage(window.context, html, ready = { view ->
                main.postDelayed({
                    if (result.isDone) return@postDelayed
                    if (view.width == 0 || view.height == 0) {
                        result.cancel(false)
                        return@postDelayed
                    }
                    val bitmap = Bitmap.createBitmap(480, 320, Bitmap.Config.ARGB_8888)
                    val canvas = Canvas(bitmap)
                    canvas.scale(480f / view.width, 320f / view.height)
                    view.draw(canvas)
                    result.complete(bitmap)
                }, 350)
            }) { result.cancel(false) }
            result.whenComplete { _, _ ->
                main.post {
                    window.dismiss()
                    web.destroy()
                    display.release()
                    surface.close()
                }
            }
            window.setContentView(web)
            try {
                window.show()
            } catch (_: WindowManager.InvalidDisplayException) {
                result.cancel(false)
            }
        }
        return try {
            result.get(10, TimeUnit.SECONDS)
        } finally {
            result.cancel(false)
        }
    }

    override fun getType(uri: Uri) = "image/png"
    override fun query(uri: Uri, projection: Array<out String>?, selection: String?,
                       selectionArgs: Array<out String>?, sortOrder: String?): Cursor? = null
    override fun insert(uri: Uri, values: ContentValues?): Uri? = null
    override fun delete(uri: Uri, selection: String?, selectionArgs: Array<out String>?) = 0
    override fun update(uri: Uri, values: ContentValues?, selection: String?, selectionArgs: Array<out String>?) = 0
}
