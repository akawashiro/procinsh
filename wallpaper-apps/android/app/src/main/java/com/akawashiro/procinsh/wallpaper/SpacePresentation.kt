package com.akawashiro.procinsh.wallpaper

import android.app.Presentation
import android.content.Context
import android.graphics.Color
import android.net.Uri
import android.net.http.SslError
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.view.Display
import android.view.Gravity
import android.view.View
import android.view.ViewGroup.LayoutParams.MATCH_PARENT
import android.view.WindowManager
import android.webkit.RenderProcessGoneDetail
import android.webkit.SslErrorHandler
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.FrameLayout
import android.widget.TextView
import java.net.URI
import kotlin.math.roundToInt

internal class SpacePresentation(
    context: Context,
    display: Display,
    private val address: URI?,
) : Presentation(context, display, android.R.style.Theme_Material_NoActionBar) {
    private val handler = Handler(Looper.getMainLooper())
    private val backgroundColor = Color.rgb(3, 9, 14)
    private lateinit var content: FrameLayout
    private lateinit var status: TextView
    private var webView: WebView? = null
    private var loadFailed = false
    private var closed = false
    private val reload = Runnable { loadPage() }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        window?.apply {
            addFlags(
                WindowManager.LayoutParams.FLAG_HARDWARE_ACCELERATED or
                    WindowManager.LayoutParams.FLAG_NOT_TOUCHABLE,
            )
        }
        content = FrameLayout(context).apply { setBackgroundColor(backgroundColor) }
        status = TextView(context).apply {
            gravity = Gravity.CENTER
            setTextColor(Color.WHITE)
            setBackgroundColor(backgroundColor)
            textSize = 16f
            val padding = (24 * resources.displayMetrics.density).roundToInt()
            setPadding(padding, padding, padding, padding)
        }
        content.addView(status, MATCH_PARENT, MATCH_PARENT)
        setContentView(content)
        if (address == null) showStatus(R.string.missing_url)
        else loadPage()
    }

    override fun onStart() {
        super.onStart()
        window?.setLayout(MATCH_PARENT, MATCH_PARENT)
    }

    fun close() {
        closed = true
        handler.removeCallbacks(reload)
        webView?.let(::destroyWebView)
        dismiss()
    }

    private fun loadPage() {
        if (closed || address == null) return
        handler.removeCallbacks(reload)
        loadFailed = false
        showStatus(R.string.loading)
        val view = webView ?: WebView(this.context).apply {
            configureWebView(this, address)
            content.addView(this, 0, FrameLayout.LayoutParams(MATCH_PARENT, MATCH_PARENT))
            webView = this
        }
        view.loadUrl(tourUrl(address))
    }

    @android.annotation.SuppressLint("SetJavaScriptEnabled")
    private fun configureWebView(view: WebView, address: URI) {
        view.setBackgroundColor(backgroundColor)
        view.settings.apply {
            javaScriptEnabled = true
            domStorageEnabled = true
            allowFileAccess = false
            allowContentAccess = false
            setGeolocationEnabled(false)
        }
        view.webViewClient = object : WebViewClient() {
            override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
                if (!request.isForMainFrame || sameOrigin(address, request.url)) return false
                fail(R.string.wrong_page)
                return true
            }

            override fun onPageFinished(view: WebView, url: String) {
                if (closed || webView !== view || loadFailed || !sameOrigin(address, Uri.parse(url))) {
                    return
                }
                view.evaluateJavascript(WALLPAPER_STYLE) { result ->
                    if (!closed && webView === view && !loadFailed) {
                        if (result == "true") status.visibility = View.GONE
                        else fail(R.string.wrong_page)
                    }
                }
            }

            override fun onReceivedError(
                view: WebView,
                request: WebResourceRequest,
                error: WebResourceError,
            ) {
                if (!request.isForMainFrame || loadFailed) return
                if (error.errorCode == ERROR_FAILED_SSL_HANDSHAKE) fail(R.string.certificate_error)
                else fail(R.string.connection_error, retry = true)
            }

            override fun onReceivedHttpError(
                view: WebView,
                request: WebResourceRequest,
                errorResponse: WebResourceResponse,
            ) {
                if (!request.isForMainFrame) return
                if (errorResponse.statusCode == 404) fail(R.string.wrong_page)
                else fail(R.string.connection_error, retry = errorResponse.statusCode >= 500)
            }

            override fun onReceivedSslError(view: WebView, handler: SslErrorHandler, error: SslError) {
                handler.cancel()
                fail(R.string.certificate_error)
            }

            override fun onRenderProcessGone(view: WebView, detail: RenderProcessGoneDetail): Boolean {
                destroyWebView(view)
                if (!closed) fail(R.string.render_error)
                return true
            }
        }
    }

    private fun destroyWebView(view: WebView) {
        if (webView === view) webView = null
        content.removeView(view)
        view.destroy()
    }

    private fun showStatus(message: Int) {
        status.setText(message)
        status.visibility = View.VISIBLE
    }

    private fun fail(message: Int, retry: Boolean = false) {
        if (closed) return
        loadFailed = true
        showStatus(message)
        handler.removeCallbacks(reload)
        if (retry) handler.postDelayed(reload, 5_000)
    }

    private companion object {
        val WALLPAPER_STYLE = """
            (() => {
                if (!document.querySelector('#world') || !document.querySelector('#tour')) return false;
                const style = document.createElement('style');
                style.textContent = 'header, .left-hud, aside, #hover { display: none !important; }';
                document.head.append(style);
                return true;
            })();
        """.trimIndent()
    }
}
