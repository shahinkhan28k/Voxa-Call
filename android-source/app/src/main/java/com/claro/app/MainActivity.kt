package com.claro.app

import android.Manifest
import android.annotation.SuppressLint
import android.app.Application
import android.app.Dialog
import android.app.DownloadManager
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Color
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Environment
import android.os.Message
import android.view.Gravity
import android.view.View
import android.view.ViewGroup
import android.view.WindowManager
import android.webkit.CookieManager
import android.webkit.JavascriptInterface
import android.webkit.PermissionRequest
import android.webkit.URLUtil
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.Button
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.TextView
import android.widget.Toast
import androidx.activity.ComponentActivity
import androidx.activity.OnBackPressedCallback
import androidx.activity.result.contract.ActivityResultContracts
import androidx.core.content.ContextCompat
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import com.google.firebase.FirebaseApp
import java.io.IOException
import java.net.HttpURLConnection
import java.net.URL
import java.util.concurrent.Executors

class ClaroApplication : Application() {
    override fun onCreate() {
        super.onCreate()
        if (FirebaseApp.getApps(this).isEmpty()) {
            runCatching { FirebaseApp.initializeApp(this) }
        }
    }
}

class MainActivity : ComponentActivity() {

    companion object {
        private val LIVE_CANDIDATE_URLS = listOf(
            "https://ais-pre-s2zlsnnzn6n5ykv4mhd2yh-533598165391.asia-southeast1.run.app",
            "https://voxa-call.onrender.com"
        )
        private const val LOCAL_HOST = "localhost"
        private const val LOCAL_APP_URL = "https://localhost/index.html"
        private const val FIREBASE_AUTH_HOST =
            "ai-studio-applet-webapp-913d5.firebaseapp.com"
    }

    private val probeExecutor = Executors.newSingleThreadExecutor()
    private lateinit var rootLayout: FrameLayout
    private lateinit var webView: WebView
    private lateinit var offlineOverlay: LinearLayout
    private var filePathCallback: ValueCallback<Array<Uri>>? = null
    private var pendingWebPermissionRequest: PermissionRequest? = null
    private var authPopupDialog: Dialog? = null
    private var activeBaseUrl: String = LOCAL_APP_URL

    private val fileChooserLauncher = registerForActivityResult(
        ActivityResultContracts.StartActivityForResult()
    ) { result ->
        val callback = filePathCallback
        filePathCallback = null
        if (callback == null) return@registerForActivityResult

        val uris: Array<Uri>? = if (result.resultCode == RESULT_OK) {
            val data = result.data
            val clip = data?.clipData
            when {
                clip != null && clip.itemCount > 0 ->
                    Array(clip.itemCount) { i -> clip.getItemAt(i).uri }
                data?.data != null -> arrayOf(data.data!!)
                else -> null
            }
        } else {
            null
        }
        callback.onReceiveValue(uris)
    }

    private val runtimePermissionLauncher = registerForActivityResult(
        ActivityResultContracts.RequestMultiplePermissions()
    ) { grants ->
        val req = pendingWebPermissionRequest
        pendingWebPermissionRequest = null
        if (req != null) {
            val allGranted = grants.values.all { it }
            if (allGranted) {
                req.grant(req.resources)
            } else {
                req.deny()
            }
        }
    }

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)

        WindowCompat.setDecorFitsSystemWindows(window, false)

        rootLayout = FrameLayout(this).apply {
            setBackgroundColor(Color.parseColor("#091326"))
        }

        webView = WebView(this).apply {
            layoutParams = FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT
            )
            setBackgroundColor(Color.parseColor("#091326"))
        }

        offlineOverlay = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            gravity = Gravity.CENTER
            setPadding(64, 64, 64, 64)
            setBackgroundColor(Color.parseColor("#091326"))
            visibility = View.GONE

            addView(TextView(this@MainActivity).apply {
                text = "Voxa Connection Interrupted"
                textSize = 20f
                setTextColor(Color.WHITE)
                gravity = Gravity.CENTER
            })
            addView(TextView(this@MainActivity).apply {
                text = "Please check your internet connection and tap Retry."
                textSize = 14f
                setTextColor(Color.parseColor("#94A3B8"))
                gravity = Gravity.CENTER
                setPadding(0, 20, 0, 40)
            })
            addView(Button(this@MainActivity).apply {
                text = "Retry"
                setOnClickListener {
                    visibility = View.GONE
                    webView.loadUrl(LOCAL_APP_URL)
                }
            })
        }

        rootLayout.addView(webView)
        rootLayout.addView(offlineOverlay)
        setContentView(rootLayout)

        ViewCompat.setOnApplyWindowInsetsListener(rootLayout) { v, insets ->
            val bars = insets.getInsets(
                WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.ime()
            )
            v.setPadding(bars.left, bars.top, bars.right, bars.bottom)
            insets
        }

        val prefs = getSharedPreferences("voxa_prefs", MODE_PRIVATE)
        if (prefs.getBoolean("screen_protection", false)) {
            window.addFlags(WindowManager.LayoutParams.FLAG_SECURE)
        }

        CookieManager.getInstance().setAcceptCookie(true)
        CookieManager.getInstance().setAcceptThirdPartyCookies(webView, true)

        configureWebSettings(webView.settings)
        webView.addJavascriptInterface(ClaroAndroidBridge(), "ClaroAndroid")

        webView.setDownloadListener { url, userAgent, contentDisposition, mimetype, _ ->
            if (url.startsWith("http://") || url.startsWith("https://")) {
                runCatching {
                    val req = DownloadManager.Request(Uri.parse(url)).apply {
                        setMimeType(mimetype)
                        addRequestHeader("User-Agent", userAgent)
                        val cookie = CookieManager.getInstance().getCookie(url)
                        if (!cookie.isNullOrBlank()) {
                            addRequestHeader("Cookie", cookie)
                        }
                        val filename = URLUtil.guessFileName(url, contentDisposition, mimetype)
                        setTitle(filename)
                        setNotificationVisibility(DownloadManager.Request.VISIBILITY_VISIBLE_NOTIFY_COMPLETED)
                        setDestinationInExternalPublicDir(Environment.DIRECTORY_DOWNLOADS, filename)
                    }
                    val dm = getSystemService(DOWNLOAD_SERVICE) as DownloadManager
                    dm.enqueue(req)
                    Toast.makeText(this, "Downloading file...", Toast.LENGTH_SHORT).show()
                }.onFailure {
                    runCatching {
                        startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(url)))
                    }
                }
            } else {
                runCatching {
                    startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(url)))
                }
            }
        }

        webView.webViewClient = object : WebViewClient() {
            override fun shouldInterceptRequest(
                view: WebView?,
                request: WebResourceRequest?
            ): WebResourceResponse? {
                val url = request?.url ?: return null
                if (url.scheme == "https" && url.host == LOCAL_HOST) {
                    return serveLocalBundledAsset(url.path)
                }
                return super.shouldInterceptRequest(view, request)
            }

            override fun shouldOverrideUrlLoading(
                view: WebView?,
                request: WebResourceRequest?
            ): Boolean {
                val url = request?.url ?: return false
                val host = url.host.orEmpty()
                if (
                    host == LOCAL_HOST ||
                    host.endsWith(".run.app") ||
                    host == "voxa-call.onrender.com" ||
                    host == FIREBASE_AUTH_HOST ||
                    host == "accounts.google.com"
                ) {
                    return false
                }
                runCatching {
                    startActivity(Intent(Intent.ACTION_VIEW, url))
                }
                return true
            }

            override fun onPageFinished(view: WebView?, url: String?) {
                super.onPageFinished(view, url)
                offlineOverlay.visibility = View.GONE
                CookieManager.getInstance().flush()
            }

            override fun onReceivedHttpError(
                view: WebView?,
                request: WebResourceRequest?,
                errorResponse: WebResourceResponse?
            ) {
                super.onReceivedHttpError(view, request, errorResponse)
                val status = errorResponse?.statusCode ?: 0
                if (
                    request?.isForMainFrame == true &&
                    status >= 400 &&
                    request.url?.host != LOCAL_HOST
                ) {
                    activeBaseUrl = LOCAL_APP_URL
                    runOnUiThread {
                        view?.loadUrl(buildTargetUrl(LOCAL_APP_URL, intent?.getStringExtra("callId")))
                    }
                }
            }

            override fun onReceivedError(
                view: WebView?,
                request: WebResourceRequest?,
                error: WebResourceError?
            ) {
                super.onReceivedError(view, request, error)
                if (request?.isForMainFrame == true) {
                    if (request.url?.host != LOCAL_HOST) {
                        activeBaseUrl = LOCAL_APP_URL
                        runOnUiThread {
                            view?.loadUrl(buildTargetUrl(LOCAL_APP_URL, intent?.getStringExtra("callId")))
                        }
                    } else {
                        offlineOverlay.visibility = View.VISIBLE
                    }
                }
            }
        }

        webView.webChromeClient = object : WebChromeClient() {
            override fun onCreateWindow(
                view: WebView?,
                isDialog: Boolean,
                isUserGesture: Boolean,
                resultMsg: Message?
            ): Boolean {
                val popupWebView = WebView(this@MainActivity).apply {
                    configureWebSettings(settings)
                    CookieManager.getInstance().setAcceptThirdPartyCookies(this, true)
                }
                val dialog = Dialog(
                    this@MainActivity,
                    android.R.style.Theme_DeviceDefault_NoActionBar_Fullscreen
                ).apply {
                    setContentView(popupWebView)
                    setOnDismissListener {
                        popupWebView.destroy()
                        authPopupDialog = null
                    }
                }
                popupWebView.webViewClient = object : WebViewClient() {
                    override fun shouldOverrideUrlLoading(
                        v: WebView?,
                        req: WebResourceRequest?
                    ): Boolean = false
                }
                popupWebView.webChromeClient = object : WebChromeClient() {
                    override fun onCloseWindow(window: WebView?) {
                        dialog.dismiss()
                    }
                }
                authPopupDialog?.dismiss()
                authPopupDialog = dialog
                dialog.show()

                val transport = resultMsg?.obj as? WebView.WebViewTransport ?: return false
                transport.webView = popupWebView
                resultMsg.sendToTarget()
                return true
            }

            override fun onCloseWindow(window: WebView?) {
                authPopupDialog?.dismiss()
            }

            override fun onPermissionRequest(request: PermissionRequest?) {
                if (request == null) return
                val needed = mutableListOf<String>()
                if (request.resources.contains(PermissionRequest.RESOURCE_VIDEO_CAPTURE)) {
                    if (ContextCompat.checkSelfPermission(this@MainActivity, Manifest.permission.CAMERA)
                        != PackageManager.PERMISSION_GRANTED
                    ) {
                        needed.add(Manifest.permission.CAMERA)
                    }
                }
                if (request.resources.contains(PermissionRequest.RESOURCE_AUDIO_CAPTURE)) {
                    if (ContextCompat.checkSelfPermission(this@MainActivity, Manifest.permission.RECORD_AUDIO)
                        != PackageManager.PERMISSION_GRANTED
                    ) {
                        needed.add(Manifest.permission.RECORD_AUDIO)
                    }
                }
                if (needed.isEmpty()) {
                    runOnUiThread { request.grant(request.resources) }
                } else {
                    pendingWebPermissionRequest = request
                    runtimePermissionLauncher.launch(needed.toTypedArray())
                }
            }

            override fun onShowFileChooser(
                webView: WebView?,
                filePathCallback: ValueCallback<Array<Uri>>?,
                fileChooserParams: FileChooserParams?
            ): Boolean {
                this@MainActivity.filePathCallback?.onReceiveValue(null)
                this@MainActivity.filePathCallback = filePathCallback
                val intent = fileChooserParams?.createIntent() ?: Intent(Intent.ACTION_GET_CONTENT).apply {
                    addCategory(Intent.CATEGORY_OPENABLE)
                    type = "*/*"
                }
                return try {
                    fileChooserLauncher.launch(intent)
                    true
                } catch (_: Exception) {
                    this@MainActivity.filePathCallback = null
                    false
                }
            }
        }

        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() {
                if (webView.canGoBack()) {
                    webView.goBack()
                } else {
                    isEnabled = false
                    onBackPressedDispatcher.onBackPressed()
                }
            }
        })

        requestStartupPermissions()

        val initialCallId = intent?.getStringExtra("callId")
        resolveAndLoadAppUrl(initialCallId)
    }

    private fun resolveAndLoadAppUrl(initialCallId: String?) {
        probeExecutor.execute {
            val prefs = getSharedPreferences("voxa_prefs", MODE_PRIVATE)
            val isSignedIn = prefs.getBoolean("signed_in", false)
            val pinnedOrigin = prefs.getString("pinned_app_origin", null)

            val chosen = if (isSignedIn && !pinnedOrigin.isNullOrBlank()) {
                if (pinnedOrigin == LOCAL_APP_URL) {
                    LOCAL_APP_URL
                } else if (isLiveVoxaServer(pinnedOrigin)) {
                    pinnedOrigin
                } else {
                    LOCAL_APP_URL
                }
            } else {
                LIVE_CANDIDATE_URLS.firstOrNull { isLiveVoxaServer(it) } ?: LOCAL_APP_URL
            }

            activeBaseUrl = chosen
            val targetUrl = buildTargetUrl(chosen, initialCallId)
            runOnUiThread {
                webView.loadUrl(targetUrl)
            }
        }
    }

    private fun isLiveVoxaServer(baseUrl: String): Boolean {
        var conn: HttpURLConnection? = null
        return try {
            conn = (URL("$baseUrl/api/android/status").openConnection() as HttpURLConnection).apply {
                requestMethod = "GET"
                connectTimeout = 2500
                readTimeout = 2500
                instanceFollowRedirects = false
            }
            val code = conn.responseCode
            val contentType = conn.contentType.orEmpty().lowercase()
            (code == 200 || code == 401) && contentType.contains("application/json")
        } catch (_: Exception) {
            false
        } finally {
            conn?.disconnect()
        }
    }

    private fun buildTargetUrl(baseUrl: String, callId: String?): String {
        val cleanCallId = callId?.trim().orEmpty()
        return if (cleanCallId.isNotEmpty()) {
            "$baseUrl?callId=$cleanCallId"
        } else {
            baseUrl
        }
    }

    private fun serveLocalBundledAsset(rawPath: String?): WebResourceResponse? {
        var rel = rawPath?.trimStart('/').orEmpty()
        if (rel.isEmpty()) rel = "index.html"
        if (rel.contains("..")) return null

        val assetPath = "www/$rel"
        val stream = try {
            assets.open(assetPath)
        } catch (_: IOException) {
            if (!rel.contains('.')) {
                try {
                    assets.open("www/index.html")
                } catch (_: IOException) {
                    return null
                }
            } else {
                return null
            }
        }

        val mime = guessMimeType(if (rel.contains('.')) rel else "index.html")
        val headers = mapOf("Cache-Control" to "no-cache")
        return WebResourceResponse(mime, "UTF-8", 200, "OK", headers, stream)
    }

    private fun guessMimeType(path: String): String {
        val lower = path.lowercase()
        return when {
            lower.endsWith(".html") -> "text/html"
            lower.endsWith(".js") || lower.endsWith(".mjs") -> "application/javascript"
            lower.endsWith(".css") -> "text/css"
            lower.endsWith(".json") -> "application/json"
            lower.endsWith(".webmanifest") -> "application/manifest+json"
            lower.endsWith(".svg") -> "image/svg+xml"
            lower.endsWith(".png") -> "image/png"
            lower.endsWith(".jpg") || lower.endsWith(".jpeg") -> "image/jpeg"
            lower.endsWith(".webp") -> "image/webp"
            lower.endsWith(".woff2") -> "font/woff2"
            lower.endsWith(".woff") -> "font/woff"
            else -> "application/octet-stream"
        }
    }

    @SuppressLint("SetJavaScriptEnabled")
    private fun configureWebSettings(settings: WebSettings) {
        settings.javaScriptEnabled = true
        settings.domStorageEnabled = true
        settings.databaseEnabled = true
        settings.cacheMode = WebSettings.LOAD_DEFAULT
        settings.mediaPlaybackRequiresUserGesture = false
        settings.allowFileAccess = true
        settings.allowContentAccess = true
        settings.setSupportMultipleWindows(true)
        settings.javaScriptCanOpenWindowsAutomatically = true
        settings.mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
        val cleanUa = settings.userAgentString
            .replace("; wv)", ")")
            .replace(" Version/4.0", "")
        settings.userAgentString = "$cleanUa VoxaAndroid/${BuildConfig.VERSION_NAME}"
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        val callId = intent.getStringExtra("callId")
        if (!callId.isNullOrBlank()) {
            webView.loadUrl(buildTargetUrl(activeBaseUrl, callId))
        }
    }

    override fun onResume() {
        super.onResume()
        webView.evaluateJavascript(
            "window.__onClaroAndroidVisibilityChange && window.__onClaroAndroidVisibilityChange(true);",
            null
        )
    }

    override fun onPause() {
        webView.evaluateJavascript(
            "window.__onClaroAndroidVisibilityChange && window.__onClaroAndroidVisibilityChange(false);",
            null
        )
        CookieManager.getInstance().flush()
        super.onPause()
    }

    override fun onStop() {
        CookieManager.getInstance().flush()
        super.onStop()
    }

    override fun onDestroy() {
        authPopupDialog?.dismiss()
        CookieManager.getInstance().flush()
        probeExecutor.shutdownNow()
        super.onDestroy()
    }

    private fun requestStartupPermissions() {
        val perms = mutableListOf(
            Manifest.permission.CAMERA,
            Manifest.permission.RECORD_AUDIO
        )
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            perms.add(Manifest.permission.POST_NOTIFICATIONS)
        }
        val missing = perms.filter {
            ContextCompat.checkSelfPermission(this, it) != PackageManager.PERMISSION_GRANTED
        }
        if (missing.isNotEmpty()) {
            runtimePermissionLauncher.launch(missing.toTypedArray())
        }
    }

    inner class ClaroAndroidBridge {
        @JavascriptInterface
        fun setScreenProtectionEnabled(enabled: Boolean) {
            getSharedPreferences("voxa_prefs", MODE_PRIVATE)
                .edit()
                .putBoolean("screen_protection", enabled)
                .apply()
            runOnUiThread {
                if (enabled) {
                    window.addFlags(WindowManager.LayoutParams.FLAG_SECURE)
                } else {
                    window.clearFlags(WindowManager.LayoutParams.FLAG_SECURE)
                }
            }
        }

        @JavascriptInterface
        fun setSignedIn(signedIn: Boolean) {
            val editor = getSharedPreferences("voxa_prefs", MODE_PRIVATE).edit()
            editor.putBoolean("signed_in", signedIn)
            if (signedIn) {
                editor.putString("pinned_app_origin", activeBaseUrl)
            } else {
                editor.remove("pinned_app_origin")
            }
            editor.apply()
            CookieManager.getInstance().flush()
        }

        @JavascriptInterface
        fun setAuthSession(uid: String?, refreshToken: String?) {
            val cleanUid = uid?.trim().orEmpty()
            val editor = getSharedPreferences("voxa_prefs", MODE_PRIVATE).edit()
            if (cleanUid.isNotEmpty()) {
                editor.putString("auth_uid", cleanUid)
                editor.putString("auth_refresh", refreshToken ?: "")
                editor.putBoolean("signed_in", true)
                editor.putString("pinned_app_origin", activeBaseUrl)
            } else {
                editor.remove("auth_uid")
                editor.remove("auth_refresh")
                editor.remove("pinned_app_origin")
                editor.putBoolean("signed_in", false)
            }
            editor.apply()
            CookieManager.getInstance().flush()
        }
    }
}
