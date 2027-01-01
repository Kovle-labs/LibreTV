package com.libretv.android

import android.annotation.SuppressLint
import android.content.Intent
import android.content.pm.ActivityInfo
import android.graphics.Color
import android.graphics.drawable.GradientDrawable
import android.net.Uri
import android.os.Bundle
import android.text.InputType
import android.util.TypedValue
import android.view.Gravity
import android.view.View
import android.view.ViewGroup
import android.webkit.CookieManager
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.Button
import android.widget.EditText
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.ProgressBar
import android.widget.TextView
import androidx.activity.OnBackPressedCallback
import androidx.appcompat.app.AppCompatActivity
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat
import com.libretv.android.cast.CastBridge
import com.libretv.android.cast.CastController
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.launch

class MainActivity : AppCompatActivity() {

    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main)
    private lateinit var castController: CastController

    private lateinit var rootContainer: FrameLayout
    private lateinit var mainColumn: LinearLayout
    private lateinit var statusBarSpacer: View
    private lateinit var navBarSpacer: View
    private lateinit var webContainer: FrameLayout
    private lateinit var webView: WebView
    private lateinit var progressBar: ProgressBar
    private lateinit var setupContainer: LinearLayout
    private lateinit var urlInput: EditText
    private lateinit var errorText: TextView
    private lateinit var fullscreenContainer: FrameLayout

    private var customView: View? = null
    private var customViewCallback: WebChromeClient.CustomViewCallback? = null
    private var isDarkTheme: Boolean = true
    private var serverUrl: String = ""
    private var topInsetPx: Int = 0
    private var bottomInsetPx: Int = 0
    private val launchToken: Long = System.currentTimeMillis()

    companion object {
        private const val PREFS_NAME = "libretv_prefs"
        private const val KEY_SERVER_URL = "server_url"

        private val DARK_HEADER = Color.parseColor("#141C29")
        private val DARK_PAGE = Color.parseColor("#0B101A")
        private val LIGHT_HEADER = Color.parseColor("#FFFFFF")
        private val LIGHT_PAGE = Color.parseColor("#F6F7F9")

        private const val THEME_SYNC_SCRIPT =
            "(function(){" +
                "function report(){" +
                "  try{" +
                "    var dark=document.documentElement.classList.contains('dark');" +
                "    if(window.libretvCast&&window.libretvCast.request){" +
                "      window.libretvCast.request(JSON.stringify({id:'theme',method:'setTheme',params:{theme:dark?'dark':'light'}}));" +
                "    }" +
                "  }catch(e){}" +
                "}" +
                "report();" +
                "if(!window.__libretvThemeObserved){" +
                "  window.__libretvThemeObserved=true;" +
                "  new MutationObserver(report).observe(document.documentElement,{attributes:true,attributeFilter:['class']});" +
                "}" +
                "})();"
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        WindowCompat.setDecorFitsSystemWindows(window, false)
        window.statusBarColor = Color.TRANSPARENT
        window.navigationBarColor = Color.TRANSPARENT

        castController = CastController(applicationContext)
        serverUrl = getSharedPreferences(PREFS_NAME, MODE_PRIVATE).getString(KEY_SERVER_URL, "") ?: ""

        buildUi()
        setContentView(rootContainer)
        setupInsets()
        applyThemeColors(isDarkTheme)

        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() {
                if (customView != null) {
                    exitFullScreen()
                    return
                }
                if (setupContainer.visibility == View.VISIBLE && serverUrl.isNotEmpty()) {
                    showWebMode()
                    return
                }
                if (webView.canGoBack()) {
                    webView.goBack()
                    return
                }
                isEnabled = false
                onBackPressedDispatcher.onBackPressed()
            }
        })

        if (serverUrl.isEmpty()) {
            showSetupMode()
        } else {
            showWebMode()
            loadServerHome()
        }
    }

    private fun dp(value: Int): Int =
        TypedValue.applyDimension(TypedValue.COMPLEX_UNIT_DIP, value.toFloat(), resources.displayMetrics).toInt()

    @SuppressLint("SetJavaScriptEnabled")
    private fun buildUi() {
        rootContainer = FrameLayout(this).apply {
            layoutParams = ViewGroup.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT,
            )
        }

        mainColumn = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            layoutParams = FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT,
                FrameLayout.LayoutParams.MATCH_PARENT,
            )
        }

        statusBarSpacer = View(this).apply {
            layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, 0)
            setOnLongClickListener {
                if (serverUrl.isNotEmpty()) {
                    urlInput.setText(serverUrl)
                    errorText.visibility = View.GONE
                    showSetupMode()
                }
                true
            }
        }

        webContainer = FrameLayout(this).apply {
            layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, 0, 1f)
        }

        webView = WebView(this).apply {
            layoutParams = FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT,
                FrameLayout.LayoutParams.MATCH_PARENT,
            )
            setBackgroundColor(Color.TRANSPARENT)
            settings.javaScriptEnabled = true
            settings.domStorageEnabled = true
            settings.databaseEnabled = true
            settings.mediaPlaybackRequiresUserGesture = false
            settings.mixedContentMode = WebSettings.MIXED_CONTENT_COMPATIBILITY_MODE
            settings.allowFileAccess = false
            settings.setSupportMultipleWindows(false)
            CookieManager.getInstance().setAcceptCookie(true)
            CookieManager.getInstance().setAcceptThirdPartyCookies(this, true)
        }

        val bridge = CastBridge(
            controller = castController,
            webView = webView,
            scope = scope,
            onThemeChange = { dark ->
                runOnUiThread {
                    if (isDarkTheme != dark) {
                        isDarkTheme = dark
                        applyThemeColors(dark)
                    }
                }
            },
        )
        webView.addJavascriptInterface(bridge, "libretvCast")

        webView.webViewClient = object : WebViewClient() {
            override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
                val url = request.url?.toString() ?: return false
                if (isAllowedUrl(url)) return false
                if (request.isForMainFrame) {
                    try {
                        startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(url)))
                    } catch (_: Throwable) {}
                }
                return true
            }

            override fun onPageFinished(view: WebView, url: String) {
                super.onPageFinished(view, url)
                progressBar.animate().alpha(0f).setDuration(200).start()
                view.evaluateJavascript(THEME_SYNC_SCRIPT, null)
            }
        }

        webView.webChromeClient = object : WebChromeClient() {
            override fun onProgressChanged(view: WebView, newProgress: Int) {
                progressBar.progress = newProgress
                if (newProgress in 1..99) {
                    progressBar.alpha = 1f
                } else if (newProgress >= 100) {
                    progressBar.animate().alpha(0f).setDuration(200).start()
                }
            }

            override fun onShowCustomView(view: View, callback: CustomViewCallback) {
                enterFullScreen(view, callback)
            }

            override fun onHideCustomView() {
                exitFullScreen()
            }
        }

        progressBar = ProgressBar(this, null, android.R.attr.progressBarStyleHorizontal).apply {
            max = 100
            progress = 0
            alpha = 0f
            layoutParams = FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT,
                dp(2),
                Gravity.TOP,
            )
            progressDrawable.setTint(Color.parseColor("#00B8E6"))
        }

        webContainer.addView(webView)
        webContainer.addView(progressBar)

        navBarSpacer = View(this).apply {
            layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, 0)
        }

        mainColumn.addView(statusBarSpacer)
        mainColumn.addView(webContainer)
        mainColumn.addView(navBarSpacer)

        setupContainer = buildSetupView()

        fullscreenContainer = FrameLayout(this).apply {
            layoutParams = FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT,
                FrameLayout.LayoutParams.MATCH_PARENT,
            )
            setBackgroundColor(Color.BLACK)
            visibility = View.GONE
        }

        rootContainer.addView(mainColumn)
        rootContainer.addView(setupContainer)
        rootContainer.addView(fullscreenContainer)
    }

    private fun buildSetupView(): LinearLayout {
        val layout = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            gravity = Gravity.CENTER
            setPadding(dp(24), dp(24), dp(24), dp(24))
            layoutParams = FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT,
                FrameLayout.LayoutParams.MATCH_PARENT,
            )
            setBackgroundColor(DARK_PAGE)
            visibility = View.GONE
        }

        val title = TextView(this).apply {
            text = "LibreTV"
            textSize = 28f
            setTextColor(Color.parseColor("#00CCFF"))
            gravity = Gravity.CENTER
        }

        val subtitle = TextView(this).apply {
            text = "输入你的 LibreTV 服务器地址"
            textSize = 14f
            setTextColor(Color.parseColor("#8599B2"))
            gravity = Gravity.CENTER
            setPadding(0, dp(8), 0, dp(20))
        }

        val inputBg = GradientDrawable().apply {
            setColor(Color.parseColor("#16202E"))
            cornerRadius = dp(10).toFloat()
            setStroke(dp(1), Color.parseColor("#223045"))
        }

        urlInput = EditText(this).apply {
            hint = "https://tv.example.com"
            setHintTextColor(Color.parseColor("#7A8CA6"))
            setTextColor(Color.parseColor("#E6F2FF"))
            setSingleLine(true)
            inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_URI
            background = inputBg
            setPadding(dp(14), dp(12), dp(14), dp(12))
            layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, dp(48))
        }

        errorText = TextView(this).apply {
            textSize = 12f
            setTextColor(Color.parseColor("#F87171"))
            setPadding(0, dp(8), 0, 0)
            visibility = View.GONE
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT,
                LinearLayout.LayoutParams.WRAP_CONTENT,
            )
        }

        val btnBg = GradientDrawable().apply {
            setColor(Color.parseColor("#00B8E6"))
            cornerRadius = dp(10).toFloat()
        }

        val enterBtn = Button(this).apply {
            text = "进入 LibreTV"
            textSize = 15f
            isAllCaps = false
            setTextColor(Color.parseColor("#08131F"))
            background = btnBg
            layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, dp(48)).apply {
                topMargin = dp(14)
            }
            setOnClickListener {
                val normalized = normalizeServerUrl(urlInput.text.toString())
                if (normalized.isEmpty()) {
                    errorText.text = "请输入合法的 http:// 或 https:// 地址"
                    errorText.visibility = View.VISIBLE
                    return@setOnClickListener
                }
                errorText.visibility = View.GONE
                serverUrl = normalized
                getSharedPreferences(PREFS_NAME, MODE_PRIVATE).edit().putString(KEY_SERVER_URL, normalized).apply()
                showWebMode()
                loadServerHome()
            }
        }

        val hint = TextView(this).apply {
            text = "需与电视连接同一 Wi-Fi；支持 DLNA 电视投屏\n进入后长按顶部状态栏可随时修改服务器地址"
            textSize = 12f
            setTextColor(Color.parseColor("#7A8CA6"))
            gravity = Gravity.CENTER
            setPadding(0, dp(16), 0, 0)
        }

        layout.addView(title)
        layout.addView(subtitle)
        layout.addView(urlInput)
        layout.addView(errorText)
        layout.addView(enterBtn)
        layout.addView(hint)
        return layout
    }

    private fun setupInsets() {
        ViewCompat.setOnApplyWindowInsetsListener(rootContainer) { _, insets ->
            val bars = insets.getInsets(WindowInsetsCompat.Type.systemBars())
            topInsetPx = bars.top
            bottomInsetPx = bars.bottom
            if (customView == null) {
                statusBarSpacer.layoutParams =
                    LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, topInsetPx)
                navBarSpacer.layoutParams =
                    LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, bottomInsetPx)
            }
            insets
        }
    }

    private fun applyThemeColors(dark: Boolean) {
        val headerBg = if (dark) DARK_HEADER else LIGHT_HEADER
        val pageBg = if (dark) DARK_PAGE else LIGHT_PAGE
        rootContainer.setBackgroundColor(pageBg)
        statusBarSpacer.setBackgroundColor(headerBg)
        navBarSpacer.setBackgroundColor(pageBg)
        val controller = WindowInsetsControllerCompat(window, window.decorView)
        controller.isAppearanceLightStatusBars = !dark
        controller.isAppearanceLightNavigationBars = !dark
    }

    private fun showSetupMode() {
        setupContainer.visibility = View.VISIBLE
        mainColumn.visibility = View.GONE
    }

    private fun showWebMode() {
        setupContainer.visibility = View.GONE
        mainColumn.visibility = View.VISIBLE
    }

    private fun loadServerHome() {
        if (serverUrl.isNotEmpty()) {
            webView.loadUrl("$serverUrl/?_t=$launchToken")
        }
    }

    private fun enterFullScreen(view: View, callback: WebChromeClient.CustomViewCallback) {
        if (customView != null) {
            callback.onCustomViewHidden()
            return
        }
        customView = view
        customViewCallback = callback
        fullscreenContainer.addView(
            view,
            FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT,
                FrameLayout.LayoutParams.MATCH_PARENT,
            ),
        )
        fullscreenContainer.visibility = View.VISIBLE
        mainColumn.visibility = View.GONE
        requestedOrientation = ActivityInfo.SCREEN_ORIENTATION_SENSOR_LANDSCAPE
        val controller = WindowInsetsControllerCompat(window, window.decorView)
        controller.systemBarsBehavior = WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
        controller.hide(WindowInsetsCompat.Type.systemBars())
    }

    private fun exitFullScreen() {
        val view = customView ?: return
        fullscreenContainer.removeView(view)
        fullscreenContainer.visibility = View.GONE
        mainColumn.visibility = View.VISIBLE
        customView = null
        try { customViewCallback?.onCustomViewHidden() } catch (_: Throwable) {}
        customViewCallback = null
        requestedOrientation = ActivityInfo.SCREEN_ORIENTATION_UNSPECIFIED
        val controller = WindowInsetsControllerCompat(window, window.decorView)
        controller.show(WindowInsetsCompat.Type.systemBars())
        applyThemeColors(isDarkTheme)
    }

    private fun isAllowedUrl(url: String): Boolean {
        if (url.startsWith("about:") || url.startsWith("blob:")) return true
        val base = serverUrl
        if (base.isEmpty()) return false
        return url == base ||
            url.startsWith("$base/") ||
            url.startsWith("$base?") ||
            url.startsWith("$base#")
    }

    private fun normalizeServerUrl(raw: String): String {
        val trimmed = raw.trim().trimEnd('/')
        val uri = try { Uri.parse(trimmed) } catch (_: Throwable) { return "" }
        val scheme = uri.scheme?.lowercase() ?: return ""
        if (scheme != "http" && scheme != "https") return ""
        val host = uri.host?.lowercase() ?: return ""
        if (host.isEmpty()) return ""
        val port = uri.port
        val isDefault = port <= 0 || (scheme == "http" && port == 80) || (scheme == "https" && port == 443)
        return if (isDefault) "$scheme://$host" else "$scheme://$host:$port"
    }

    override fun onDestroy() {
        super.onDestroy()
        scope.launch { castController.stop() }
        scope.cancel()
        webView.destroy()
    }
}
