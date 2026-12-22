package bot.nako.rune

import android.app.Activity
import android.app.Dialog
import android.content.Context
import android.webkit.WebResourceRequest
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.FrameLayout

class HtmlPreview(private val activity: Activity) {
    private var viewer: Dialog? = null
    private external fun bind()

    init { bind() }

    fun close() {
        viewer?.dismiss()
    }

    fun show(html: ByteArray, name: String): Boolean {
        if (activity.isFinishing || activity.isDestroyed || !activity.hasWindowFocus()) return false
        val dialog = Dialog(activity, android.R.style.Theme_DeviceDefault_NoActionBar)
        val web = htmlPage(activity, html) { dialog.dismiss() }
        web.contentDescription = name
        val root = FrameLayout(activity)
        root.addView(web)
        root.setOnApplyWindowInsetsListener { view, insets ->
            @Suppress("DEPRECATION")
            view.setPadding(insets.systemWindowInsetLeft, insets.systemWindowInsetTop,
                insets.systemWindowInsetRight, insets.systemWindowInsetBottom)
            insets
        }
        dialog.setContentView(root)
        dialog.setOnDismissListener {
            if (viewer === dialog) viewer = null
            root.removeView(web)
            web.destroy()
        }
        viewer = dialog
        dialog.show()
        return true
    }

    fun thumbnail(html: ByteArray): ByteArray? = HtmlThumbnailProvider.render(activity, html)
}

// Only the authenticated Rune client fetches the attachment. The page gets the
// bytes under an opaque origin, not the Portal URL, cookies or a native bridge.
internal fun htmlPage(
    context: Context,
    html: ByteArray,
    ready: ((WebView) -> Unit)? = null,
    failed: () -> Unit,
): WebView {
    val view = WebView(context)
    view.settings.apply {
        allowFileAccess = false
        allowContentAccess = false
        javaScriptEnabled = true
        mediaPlaybackRequiresUserGesture = true
        blockNetworkLoads = ready != null
    }
    view.webViewClient = object : WebViewClient() {
        override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest) = true

        override fun onRenderProcessGone(view: WebView, detail: android.webkit.RenderProcessGoneDetail): Boolean {
            failed()
            return true
        }

        override fun onPageFinished(view: WebView, url: String) {
            ready?.invoke(view)
        }
    }
    // loadData turns the entire page into a URL, which Chromium rejects past 2 MiB.
    view.loadDataWithBaseURL(null, html.toString(Charsets.UTF_8), "text/html", "UTF-8", null)
    return view
}
