package expo.modules.breezeviewer

import android.content.Context
import android.content.pm.ActivityInfo
import android.graphics.Bitmap
import android.view.WindowManager
import android.net.Uri
import android.net.http.SslError
import android.os.Build
import android.view.ViewGroup
import android.webkit.CookieManager
import android.webkit.PermissionRequest
import android.webkit.RenderProcessGoneDetail
import android.webkit.SslErrorHandler
import android.webkit.WebChromeClient
import android.webkit.WebMessage
import android.webkit.WebMessagePort
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import expo.modules.kotlin.AppContext
import expo.modules.kotlin.records.Field
import expo.modules.kotlin.records.Record
import expo.modules.kotlin.types.OptimizedRecord
import expo.modules.kotlin.viewevent.EventDispatcher
import expo.modules.kotlin.views.ExpoView
import java.io.ByteArrayInputStream

@OptimizedRecord
internal data class ViewerMessage(@Field val data: String) : Record

/**
 * An offline, single-origin WebView. It has no JavaScriptInterface, browser
 * navigation, network fetch, file access, authentication cookie or app bearer.
 * WebRTC media/data is peer traffic; all signaling goes through one message
 * port transferred to the exact embedded frontend origin.
 */
class BreezeViewerView(context: Context, appContext: AppContext) : ExpoView(context, appContext) {
  private companion object {
    const val ORIGIN = "https://appassets.androidplatform.net"
    const val ROOT = "/breeze-viewer/"
    const val ENTRY = ORIGIN + ROOT + "index.html"
    const val MAX_MESSAGE = 2 * 1024 * 1024 + 4096
    val ASSET = Regex("assets/[A-Za-z0-9_.-]+\\.(js|css)")
    const val CSP = "default-src 'none'; script-src 'self'; style-src 'self'; " +
      "img-src 'self' data: blob:; media-src blob:; connect-src 'none'; " +
      "frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'"
  }

  private val onMessage by EventDispatcher<ViewerMessage>()
  private val onFatal by EventDispatcher<ViewerMessage>()
  private var disposed = false
  private var port: WebMessagePort? = null
  private var previousOrientation: Int? = null
  private var addedSecureFlag = false
  private val webView = WebView(context)

  init {
    webView.settings.apply {
      javaScriptEnabled = true
      allowFileAccess = false
      allowContentAccess = false
      @Suppress("DEPRECATION")
      allowFileAccessFromFileURLs = false
      @Suppress("DEPRECATION")
      allowUniversalAccessFromFileURLs = false
      mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
      domStorageEnabled = false
      databaseEnabled = false
      javaScriptCanOpenWindowsAutomatically = false
      setSupportMultipleWindows(false)
      mediaPlaybackRequiresUserGesture = false
      setSupportZoom(false)
      cacheMode = WebSettings.LOAD_NO_CACHE
      if (Build.VERSION.SDK_INT >= 26) safeBrowsingEnabled = true
    }
    CookieManager.getInstance().setAcceptThirdPartyCookies(webView, false)
    webView.keepScreenOn = true
    webView.webChromeClient = object : WebChromeClient() {
      override fun onPermissionRequest(request: PermissionRequest) = request.deny()
    }
    webView.webViewClient = object : WebViewClient() {
      override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean = true

      override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest): WebResourceResponse {
        val url = request.url
        if (request.method != "GET" || url.scheme != "https" ||
            url.host != "appassets.androidplatform.net" || url.port != -1 ||
            url.userInfo != null || url.query != null || url.fragment != null) return denied()
        val path = url.encodedPath ?: return denied()
        if (!path.startsWith(ROOT)) return denied()
        val name = path.removePrefix(ROOT)
        if (name != "index.html" && !ASSET.matches(name)) return denied()
        val mime = when {
          name == "index.html" -> "text/html"
          name.endsWith(".js") -> "text/javascript"
          else -> "text/css"
        }
        return try {
          WebResourceResponse(mime, "UTF-8", 200, "OK", mapOf(
            "Content-Security-Policy" to CSP,
            "X-Content-Type-Options" to "nosniff",
            "Cache-Control" to "no-store",
          ), context.assets.open("breeze-viewer/$name"))
        } catch (_: Exception) { denied() }
      }

      override fun onPageStarted(view: WebView, url: String, favicon: Bitmap?) {
        if (url != ENTRY) {
          view.stopLoading()
          fail("Unexpected remote viewer navigation.")
        }
      }

      override fun onPageFinished(view: WebView, url: String) {
        if (disposed || url != ENTRY || port != null) return
        try {
          val channels = view.createWebMessageChannel()
          port = channels[0]
          channels[0].setWebMessageCallback(object : WebMessagePort.WebMessageCallback() {
            override fun onMessage(messagePort: WebMessagePort, message: WebMessage) {
              val data = message.data ?: return
              if (!disposed && data.length <= MAX_MESSAGE) this@BreezeViewerView.onMessage(ViewerMessage(data))
            }
          })
          view.postWebMessage(WebMessage("breeze-viewer", arrayOf(channels[1])), Uri.parse(ORIGIN))
        } catch (_: Exception) { fail("Could not initialize the remote viewer.") }
      }

      override fun onReceivedError(view: WebView, request: WebResourceRequest, error: WebResourceError) {
        if (request.isForMainFrame) fail("Could not load the bundled remote viewer.")
      }

      override fun onReceivedSslError(view: WebView, handler: SslErrorHandler, error: SslError) {
        handler.cancel()
        fail("The remote viewer rejected an unexpected TLS connection.")
      }

      override fun onRenderProcessGone(view: WebView, detail: RenderProcessGoneDetail): Boolean {
        fail("The Android remote viewer stopped.")
        dispose(rendererGone = true)
        return true
      }
    }
    addView(webView, ViewGroup.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT))
    webView.loadUrl(ENTRY)
  }

  override fun onAttachedToWindow() {
    super.onAttachedToWindow()
    // Only this screen may rotate. Restore the existing app preference on
    // disposal; do not change app.json or the rest of the mobile screens.
    val activity = appContext.currentActivity
    if (previousOrientation == null && activity != null) {
      previousOrientation = activity.requestedOrientation
      activity.requestedOrientation = ActivityInfo.SCREEN_ORIENTATION_UNSPECIFIED
      if ((activity.window.attributes.flags and WindowManager.LayoutParams.FLAG_SECURE) == 0) {
        activity.window.addFlags(WindowManager.LayoutParams.FLAG_SECURE)
        addedSecureFlag = true
      }
    }
  }

  override fun onDetachedFromWindow() {
    if (!disposed) fail("Remote viewer was detached. Reconnect to continue.")
    dispose()
    super.onDetachedFromWindow()
  }

  fun sendMessage(payload: String) {
    check(!disposed && payload.length <= MAX_MESSAGE)
    val channel = checkNotNull(port)
    channel.postMessage(WebMessage(payload))
  }

  private fun denied() = WebResourceResponse("text/plain", "UTF-8", 403,
    "Forbidden", mapOf("Cache-Control" to "no-store"), ByteArrayInputStream(ByteArray(0)))

  private fun fail(message: String) {
    if (!disposed) onFatal(ViewerMessage(message))
  }

  fun dispose(rendererGone: Boolean = false) {
    if (disposed) return
    disposed = true
    previousOrientation?.let { appContext.currentActivity?.requestedOrientation = it }
    previousOrientation = null
    if (addedSecureFlag) appContext.currentActivity?.window?.clearFlags(WindowManager.LayoutParams.FLAG_SECURE)
    addedSecureFlag = false
    try { port?.close() } catch (_: Exception) { }
    port = null
    removeView(webView)
    if (!rendererGone) webView.stopLoading()
    webView.destroy()
  }
}
