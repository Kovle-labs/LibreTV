package com.libretv.android.cast

import java.io.BufferedReader
import java.io.InputStreamReader
import java.net.HttpURLConnection
import java.net.Inet4Address
import java.net.NetworkInterface
import java.net.ServerSocket
import java.net.Socket
import java.net.URL
import java.util.UUID
import java.util.concurrent.Executors

/**
 * 手机本地 HTTP 中转（可选模式，兼容仅支持 HTTP 的旧 DLNA 电视）。
 * 使用标准阻塞 Socket + 线程池自然具备 TCP 背压，不会因电视暂停导致 OOM。
 */
class LocalRelay {
    @Volatile private var serverSocket: ServerSocket? = null
    @Volatile private var relayPath: String = ""
    @Volatile private var targetUrl: String = ""
    @Volatile private var contentType: String = "video/mpeg"
    @Volatile private var customHeaders: Map<String, String> = emptyMap()
    private var executor = Executors.newCachedThreadPool()

    fun start(url: String, contentType: String, headers: Map<String, String> = emptyMap()): String {
        stop()
        val ip = getLocalWifiIpv4() ?: throw IllegalStateException("未获取到手机局域网 IP，请确认已连接 Wi-Fi")
        this.targetUrl = url
        this.contentType = contentType
        this.customHeaders = headers.toMap()
        val ext = when {
            contentType.contains("matroska", ignoreCase = true) -> ".mkv"
            contentType.contains("mp4", ignoreCase = true) -> ".mp4"
            contentType.contains("mpegurl", ignoreCase = true) -> ".m3u8"
            else -> ".ts"
        }
        this.relayPath = "/r/${UUID.randomUUID().toString().replace("-", "").take(12)}$ext"

        val ss = ServerSocket(0)
        serverSocket = ss
        val port = ss.localPort
        if (executor.isShutdown) {
            executor = Executors.newCachedThreadPool()
        }
        executor.execute {
            while (!ss.isClosed) {
                try {
                    val client = ss.accept()
                    executor.execute { handleClient(client) }
                } catch (_: Throwable) {
                    break
                }
            }
        }
        return "http://$ip:$port$relayPath"
    }

    fun stop() {
        val ss = serverSocket
        serverSocket = null
        relayPath = ""
        try { ss?.close() } catch (_: Throwable) {}
    }

    private fun handleClient(socket: Socket) {
        socket.use { client ->
            var upstream: HttpURLConnection? = null
            try {
                client.soTimeout = 10_000
                val reader = BufferedReader(InputStreamReader(client.getInputStream(), Charsets.ISO_8859_1))
                val requestLine = reader.readLine() ?: return
                val parts = requestLine.split(" ")
                val method = parts.getOrNull(0)?.uppercase() ?: "GET"
                val rawPath = parts.getOrNull(1)?.substringBefore("?") ?: ""
                var range = ""
                while (true) {
                    val line = reader.readLine() ?: break
                    if (line.isEmpty()) break
                    val colon = line.indexOf(':')
                    if (colon > 0 && line.substring(0, colon).trim().equals("range", ignoreCase = true)) {
                        range = line.substring(colon + 1).trim()
                    }
                }

                val out = client.getOutputStream()
                if (rawPath != relayPath) {
                    writeSimpleResponse(out, "404 Not Found", "Not Found")
                    return
                }
                if (method == "HEAD" && contentType == "video/mpeg") {
                    val head = "HTTP/1.1 200 OK\r\n" +
                        "Content-Type: $contentType\r\n" +
                        "transferMode.dlna.org: Streaming\r\n" +
                        "Connection: close\r\n\r\n"
                    out.write(head.toByteArray(Charsets.ISO_8859_1))
                    out.flush()
                    return
                }

                upstream = (URL(targetUrl).openConnection() as HttpURLConnection).apply {
                    requestMethod = if (method == "HEAD") "HEAD" else "GET"
                    connectTimeout = 10_000
                    readTimeout = 0
                    useCaches = false
                    for ((k, v) in customHeaders) {
                        setRequestProperty(k, v)
                    }
                    if (range.isNotEmpty()) setRequestProperty("Range", range)
                }
                val code = upstream.responseCode
                if (code !in 200..399) {
                    writeSimpleResponse(out, "502 Bad Gateway", "Upstream error $code")
                    return
                }
                val ct = upstream.contentType?.takeIf { it.isNotBlank() } ?: contentType
                val cr = upstream.getHeaderField("Content-Range")
                val cl = upstream.getHeaderField("Content-Length")
                val ar = upstream.getHeaderField("Accept-Ranges")
                val status = if (!cr.isNullOrBlank()) "206 Partial Content" else "200 OK"
                val sb = StringBuilder()
                sb.append("HTTP/1.1 ").append(status).append("\r\n")
                sb.append("Content-Type: ").append(ct).append("\r\n")
                if (!cr.isNullOrBlank()) sb.append("Content-Range: ").append(cr).append("\r\n")
                if (!cl.isNullOrBlank()) sb.append("Content-Length: ").append(cl).append("\r\n")
                if (!ar.isNullOrBlank()) sb.append("Accept-Ranges: ").append(ar).append("\r\n")
                sb.append("transferMode.dlna.org: Streaming\r\n")
                sb.append("Connection: close\r\n")
                sb.append("Cache-Control: no-store\r\n\r\n")
                out.write(sb.toString().toByteArray(Charsets.ISO_8859_1))
                out.flush()

                if (method == "HEAD") return

                val buffer = ByteArray(32 * 1024)
                upstream.inputStream.use { input ->
                    while (true) {
                        val n = input.read(buffer)
                        if (n <= 0) break
                        out.write(buffer, 0, n)
                    }
                    out.flush()
                }
            } catch (_: Throwable) {
                // 电视断开连接或上游中断
            } finally {
                upstream?.disconnect()
            }
        }
    }

    private fun writeSimpleResponse(out: java.io.OutputStream, status: String, body: String) {
        val msg = body.toByteArray(Charsets.UTF_8)
        val head = "HTTP/1.1 $status\r\nContent-Type: text/plain\r\nContent-Length: ${msg.size}\r\nConnection: close\r\n\r\n"
        out.write(head.toByteArray(Charsets.ISO_8859_1))
        out.write(msg)
        out.flush()
    }

    private fun getLocalWifiIpv4(): String? {
        var fallback: String? = null
        val interfaces = NetworkInterface.getNetworkInterfaces() ?: return null
        while (interfaces.hasMoreElements()) {
            val nif = interfaces.nextElement()
            if (!nif.isUp || nif.isLoopback) continue
            val name = nif.name.lowercase()
            if (name.contains("tun") || name.contains("ppp") || name.contains("rmnet")) continue
            val addrs = nif.inetAddresses
            while (addrs.hasMoreElements()) {
                val addr = addrs.nextElement()
                if (addr is Inet4Address && !addr.isLoopbackAddress) {
                    val ip = addr.hostAddress ?: continue
                    if (name.startsWith("wlan")) return ip
                    if (fallback == null) fallback = ip
                }
            }
        }
        return fallback
    }
}
