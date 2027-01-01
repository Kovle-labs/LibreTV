package com.libretv.android.cast

import android.content.Context
import android.net.wifi.WifiManager
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.withContext
import java.net.DatagramPacket
import java.net.DatagramSocket
import java.net.HttpURLConnection
import java.net.InetAddress
import java.net.SocketTimeoutException
import java.net.URI
import java.net.URL

object DlnaDiscovery {

    suspend fun discover(context: Context, timeoutMs: Long = 2400L): List<CastDevice> =
        withContext(Dispatchers.IO) {
            val wifi = context.applicationContext.getSystemService(Context.WIFI_SERVICE) as? WifiManager
            val lock = wifi?.createMulticastLock("libretv-ssdp")?.apply {
                setReferenceCounted(false)
                try { acquire() } catch (_: Throwable) {}
            }
            try {
                val locations = scanSsdpLocations(timeoutMs)
                val resolved = locations.map { loc ->
                    async(Dispatchers.IO) { resolveDevice(loc) }
                }.awaitAll().filterNotNull()

                val unique = LinkedHashMap<String, CastDevice>()
                for (dev in resolved) {
                    if (!unique.containsKey(dev.id)) {
                        unique[dev.id] = dev
                    }
                }
                unique.values.sortedBy { it.name.lowercase() }
            } finally {
                try {
                    if (lock?.isHeld == true) lock.release()
                } catch (_: Throwable) {}
            }
        }

    private fun scanSsdpLocations(timeoutMs: Long): Set<String> {
        val locations = LinkedHashSet<String>()
        val socket = DatagramSocket()
        try {
            socket.reuseAddress = true
            socket.soTimeout = 250
            val group = InetAddress.getByName("239.255.255.250")
            val targets = listOf(
                "urn:schemas-upnp-org:device:MediaRenderer:1",
                "urn:schemas-upnp-org:service:AVTransport:1",
            )

            fun sendSearch() {
                for (st in targets) {
                    val payload = listOf(
                        "M-SEARCH * HTTP/1.1",
                        "HOST: 239.255.255.250:1900",
                        "MAN: \"ssdp:discover\"",
                        "MX: 2",
                        "ST: $st",
                        "",
                        "",
                    ).joinToString("\r\n").toByteArray(Charsets.UTF_8)
                    val packet = DatagramPacket(payload, payload.size, group, 1900)
                    try {
                        socket.send(packet)
                    } catch (_: Throwable) {}
                }
            }

            sendSearch()
            val start = System.currentTimeMillis()
            var resent = false
            val buf = ByteArray(4096)
            while (System.currentTimeMillis() - start < timeoutMs) {
                if (!resent && System.currentTimeMillis() - start > 450) {
                    resent = true
                    sendSearch()
                }
                try {
                    val pkt = DatagramPacket(buf, buf.size)
                    socket.receive(pkt)
                    val text = String(pkt.data, 0, pkt.length, Charsets.UTF_8)
                    parseLocation(text)?.let { locations.add(it) }
                } catch (_: SocketTimeoutException) {
                    // continue until deadline
                } catch (_: Throwable) {
                    break
                }
            }
        } finally {
            try { socket.close() } catch (_: Throwable) {}
        }
        return locations
    }

    private fun parseLocation(text: String): String? {
        for (line in text.lineSequence()) {
            val idx = line.indexOf(':')
            if (idx <= 0) continue
            if (line.substring(0, idx).trim().equals("location", ignoreCase = true)) {
                val value = line.substring(idx + 1).trim()
                if (value.startsWith("http://") || value.startsWith("https://")) {
                    return value
                }
            }
        }
        return null
    }

    private fun resolveDevice(location: String): CastDevice? {
        var conn: HttpURLConnection? = null
        return try {
            conn = (URL(location).openConnection() as HttpURLConnection).apply {
                requestMethod = "GET"
                connectTimeout = 3500
                readTimeout = 3500
                useCaches = false
            }
            if (conn.responseCode !in 200..299) return null
            val xml = conn.inputStream.bufferedReader(Charsets.UTF_8).use { it.readText() }
            val urlBase = XmlUtils.extractTag(xml, "URLBase")
            val base = urlBase.ifEmpty { location }
            val controlUrl = extractServiceControlUrl(xml, "urn:schemas-upnp-org:service:AVTransport", base)
            if (controlUrl.isEmpty()) return null
            val renderingUrl = extractServiceControlUrl(xml, "urn:schemas-upnp-org:service:RenderingControl", base)
            val friendlyName = XmlUtils.extractTag(xml, "friendlyName").ifEmpty { "DLNA 电视" }
            val udn = XmlUtils.extractTag(xml, "UDN").ifEmpty { location }
            CastDevice(
                id = udn,
                name = friendlyName,
                controlUrl = controlUrl,
                renderingControlUrl = renderingUrl,
                location = location,
            )
        } catch (_: Throwable) {
            null
        } finally {
            conn?.disconnect()
        }
    }

    private fun extractServiceControlUrl(xml: String, urn: String, base: String): String {
        val idx = xml.indexOf(urn)
        if (idx < 0) return ""
        val start = xml.lastIndexOf("<service", idx).takeIf { it >= 0 } ?: idx
        val end = xml.indexOf("</service>", idx).takeIf { it >= 0 }?.plus(10) ?: xml.length
        val block = xml.substring(start, end)
        val raw = XmlUtils.extractTag(block, "controlURL")
        if (raw.isEmpty()) return ""
        return resolveRelative(base, raw)
    }

    private fun resolveRelative(base: String, rel: String): String {
        if (rel.startsWith("http://") || rel.startsWith("https://")) return rel
        return try {
            URI(base).resolve(rel).toString()
        } catch (_: Throwable) {
            rel
        }
    }
}

object XmlUtils {
    fun escape(value: String): String = value
        .replace("&", "&amp;")
        .replace("<", "&lt;")
        .replace(">", "&gt;")
        .replace("\"", "&quot;")
        .replace("'", "&apos;")

    fun extractTag(xml: String, tag: String): String {
        val escaped = Regex.escape(tag)
        val regex = Regex(
            "<(?:[A-Za-z0-9_.-]+:)?$escaped(?:\\s[^>]*)?>([\\s\\S]*?)</(?:[A-Za-z0-9_.-]+:)?$escaped>",
            setOf(RegexOption.IGNORE_CASE),
        )
        return regex.find(xml)?.groupValues?.getOrNull(1)?.trim().orEmpty()
    }
}
