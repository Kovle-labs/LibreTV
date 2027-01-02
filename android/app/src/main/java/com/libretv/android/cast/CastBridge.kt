package com.libretv.android.cast

import android.webkit.JavascriptInterface
import android.webkit.WebView
import java.net.URI
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.launch
import org.json.JSONArray
import org.json.JSONObject

/**
 * 注入到 WebView 的 window.libretvCast JS Bridge，协议与鸿蒙/iOS 端完全一致。
 */
class CastBridge(
    private val controller: CastController,
    private val webView: WebView,
    private val scope: CoroutineScope,
    private val onThemeChange: (Boolean) -> Unit,
) {
    @JavascriptInterface
    fun request(payload: String) {
        val parsed = try { JSONObject(payload) } catch (_: Throwable) { return }
        val id = parsed.optString("id", "")
        val method = parsed.optString("method", "")
        if (id.isEmpty() || method.isEmpty()) return
        val params = parsed.optJSONObject("params") ?: JSONObject()

        scope.launch {
            try {
                val resultJson = execute(method, params)
                respond(id, true, resultJson)
            } catch (err: Throwable) {
                val errObj = JSONObject().put("error", err.message ?: "投屏操作失败")
                respond(id, false, errObj.toString())
            }
        }
    }

    private suspend fun execute(method: String, params: JSONObject): String {
        return when (method) {
            "setTheme" -> {
                val isDark = params.optString("theme", "dark") != "light"
                onThemeChange(isDark)
                "{}"
            }
            "discover" -> {
                val list = controller.discover()
                val arr = JSONArray()
                for (d in list) {
                    arr.put(
                        JSONObject()
                            .put("id", d.id)
                            .put("name", d.name)
                            .put("supportsVolume", d.renderingControlUrl.isNotEmpty()),
                    )
                }
                JSONObject().put("devices", arr).toString()
            }
            "play" -> {
                val deviceId = params.optString("deviceId", "")
                val url = params.optString("url", "")
                val title = params.optString("title", "LibreTV")
                val contentType = params.optString("contentType", "video/mpeg")
                val protocolInfo = params.optString("protocolInfo", "http-get:*:video/mpeg:*")
                val mode = params.optString("mode", "direct")
                val headersObj = params.optJSONObject("headers")
                val headers = LinkedHashMap<String, String>()
                if (headersObj != null) {
                    val keys = headersObj.keys()
                    while (keys.hasNext()) {
                        val k = keys.next()
                        val v = headersObj.optString(k, "")
                        if (k.isNotEmpty() && v.isNotEmpty() && !k.contains('\r') && !k.contains('\n') && !v.contains('\r') && !v.contains('\n')) {
                            headers[k] = v
                        }
                    }
                }
                if (deviceId.isEmpty() || url.isEmpty()) {
                    throw IllegalArgumentException("缺少投屏参数")
                }
                val isHttp = url.startsWith("http://") || url.startsWith("https://")
                val isCloudCast = url.contains("/api/cast/stream?")
                val isAllowedPanCdn = isAllowedPanCastUrl(url)
                if (!isHttp || (!isCloudCast && !isAllowedPanCdn)) {
                    throw IllegalArgumentException("无效的投屏地址")
                }
                val usedMode = controller.play(
                    deviceId,
                    url,
                    title,
                    contentType,
                    protocolInfo,
                    mode,
                    headers.ifEmpty { null },
                )
                JSONObject().put("mode", usedMode).toString()
            }
            "stop" -> {
                controller.stop()
                "{}"
            }
            "pause" -> {
                controller.pause()
                "{}"
            }
            "resume" -> {
                controller.resume()
                "{}"
            }
            "seek" -> {
                controller.seek(params.optDouble("seconds", 0.0).toInt())
                "{}"
            }
            "getPosition" -> {
                val pos = controller.getPosition()
                JSONObject()
                    .put("position", pos.position)
                    .put("duration", pos.duration)
                    .put("state", pos.state)
                    .toString()
            }
            "getVolume" -> {
                val vol = controller.getVolume()
                JSONObject()
                    .put("volume", vol.volume)
                    .put("muted", vol.muted)
                    .toString()
            }
            "setVolume" -> {
                controller.setVolume(params.optDouble("volume", 50.0).toInt())
                "{}"
            }
            "setMute" -> {
                controller.setMute(params.optBoolean("muted", false))
                "{}"
            }
            else -> throw IllegalArgumentException("不支持的投屏操作：$method")
        }
    }

    private fun respond(id: String, ok: Boolean, payload: String) {
        val script = "window.__libretvCastResponse && window.__libretvCastResponse(" +
            "${JSONObject.quote(id)}, ${if (ok) "true" else "false"}, ${JSONObject.quote(payload)});"
        webView.post {
            webView.evaluateJavascript(script, null)
        }
    }

    private fun isAllowedPanCastUrl(rawUrl: String): Boolean {
        return try {
            val uri = URI(rawUrl)
            if (!"https".equals(uri.scheme, ignoreCase = true)) return false
            val host = (uri.host ?: "").lowercase()
            host.endsWith(".quark.cn") ||
                host.endsWith(".uc.cn") ||
                host.endsWith(".ucweb.com") ||
                host.endsWith(".115.com") ||
                host.endsWith(".115cdn.net") ||
                host.endsWith(".115cdn.com")
        } catch (_: Throwable) {
            false
        }
    }
}
