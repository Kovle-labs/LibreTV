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
import java.net.Inet4Address
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.NetworkInterface
import java.net.Proxy
import java.net.SocketTimeoutException
import java.net.URI
import java.net.URL

object DlnaDiscovery {
    private const val PREF_NAME = "libretv_cast"
    private const val KEY_CACHED_LOCATIONS = "cached_dlna_locations_v1"

    private fun loadCachedLocations(context: Context): List<String> {
        val raw = context.applicationContext
            .getSharedPreferences(PREF_NAME, Context.MODE_PRIVATE)
            .getString(KEY_CACHED_LOCATIONS, "")
            .orEmpty()
        if (raw.isEmpty()) return emptyList()
        return raw.split('\n')
            .map { it.trim() }
            .filter { it.startsWith("http://") || it.startsWith("https://") }
            .distinct()
            .take(8)
    }

    private fun saveCachedLocations(context: Context, devices: List<CastDevice>) {
        if (devices.isEmpty()) return
        val existing = loadCachedLocations(context)
        val merged = (devices.map { it.location } + existing)
            .filter { it.startsWith("http://") || it.startsWith("https://") }
            .distinct()
            .take(8)
        context.applicationContext
            .getSharedPreferences(PREF_NAME, Context.MODE_PRIVATE)
            .edit()
            .putString(KEY_CACHED_LOCATIONS, merged.joinToString("\n"))
            .apply()
    }

    suspend fun discover(context: Context, timeoutMs: Long = 2800L): List<CastDevice> =
        withContext(Dispatchers.IO) {
            val wifi = context.applicationContext.getSystemService(Context.WIFI_SERVICE) as? WifiManager
            val lock = wifi?.createMulticastLock("libretv-ssdp")?.apply {
                setReferenceCounted(false)
                try { acquire() } catch (_: Throwable) {}
            }
            val cachedLocations = loadCachedLocations(context)
            val cachedSet = cachedLocations.toSet()
            try {
                // 并行校验历史已发现电视（绕过 Wi-Fi 组播丢包）
                val cachedDeferred = cachedLocations.map { loc ->
                    async(Dispatchers.IO) { resolveDevice(loc, 2500) }
                }
                val locations = scanSsdpLocations(timeoutMs, cachedLocations)
                val freshDeferred = locations
                    .filterNot { cachedSet.contains(it) }
                    .map { loc -> async(Dispatchers.IO) { resolveDevice(loc, 3000) } }

                val resolved = (freshDeferred.awaitAll() + cachedDeferred.awaitAll()).filterNotNull()
                val unique = LinkedHashMap<String, CastDevice>()
                for (dev in resolved) {
                    if (!unique.containsKey(dev.id)) {
                        unique[dev.id] = dev
                    }
                }
                val result = unique.values.sortedBy { it.name.lowercase() }
                if (result.isNotEmpty()) {
                    saveCachedLocations(context, result)
                }
                result
            } finally {
                try {
                    if (lock?.isHeld == true) lock.release()
                } catch (_: Throwable) {}
            }
        }

    private fun findWifiIpv4(): Inet4Address? {
        var fallback: Inet4Address? = null
        try {
            val ifaces = NetworkInterface.getNetworkInterfaces() ?: return null
            while (ifaces.hasMoreElements()) {
                val iface = ifaces.nextElement()
                if (!iface.isUp || iface.isLoopback || iface.isVirtual) continue
                val name = iface.name.lowercase()
                if (name.startsWith("tun") || name.startsWith("ppp") || name.startsWith("rmnet")) continue
                val addrs = iface.inetAddresses
                while (addrs.hasMoreElements()) {
                    val addr = addrs.nextElement()
                    if (addr is Inet4Address && !addr.isLoopbackAddress && !addr.isLinkLocalAddress) {
                        if (name.startsWith("wlan") || name.startsWith("wifi") || name.startsWith("eth")) {
                            return addr
                        }
                        if (fallback == null) fallback = addr
                    }
                }
            }
        } catch (_: Throwable) {}
        return fallback
    }

    private fun extractIpv4Host(rawUrl: String): String? {
        return try {
            val host = URI(rawUrl).host ?: return null
            if (Regex("""^\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}$""").matches(host)) host else null
        } catch (_: Throwable) {
            null
        }
    }

    private fun buildSearchPacket(st: String, mx: Int = 1): ByteArray {
        return listOf(
            "M-SEARCH * HTTP/1.1",
            "HOST: 239.255.255.250:1900",
            "MAN: \"ssdp:discover\"",
            "MX: $mx",
            "ST: $st",
            "",
            "",
        ).joinToString("\r\n").toByteArray(Charsets.UTF_8)
    }

    private fun scanSsdpLocations(timeoutMs: Long, cachedLocations: List<String>): Set<String> {
        val locations = LinkedHashSet<String>()
        val localAddr = findWifiIpv4()
        val localIp = localAddr?.hostAddress.orEmpty()
        val subnetPrefix = localIp.split('.').takeIf { it.size == 4 }?.let { "${it[0]}.${it[1]}.${it[2]}." }
        val socket = try {
            if (localAddr != null) {
                DatagramSocket(null).apply {
                    reuseAddress = true
                    bind(InetSocketAddress(localAddr, 0))
                }
            } else {
                DatagramSocket().apply { reuseAddress = true }
            }
        } catch (_: Throwable) {
            DatagramSocket().apply { reuseAddress = true }
        }
        try {
            socket.broadcast = true
            socket.receiveBufferSize = 131072
            socket.soTimeout = 200
            val group = InetAddress.getByName("239.255.255.250")
            val primaryPayloads = listOf(
                buildSearchPacket("urn:schemas-upnp-org:device:MediaRenderer:1", 1),
                buildSearchPacket("urn:schemas-upnp-org:service:AVTransport:1", 1),
            )
            val rootPayload = buildSearchPacket("upnp:rootdevice", 1)
            val cachedHosts = cachedLocations.mapNotNull { extractIpv4Host(it) }
                .filter { it != localIp }
                .distinct()

            fun sendTo(addr: InetAddress, payloads: List<ByteArray>) {
                for (payload in payloads) {
                    try {
                        socket.send(DatagramPacket(payload, payload.size, addr, 1900))
                    } catch (_: Throwable) {}
                }
            }

            // 第 1 轮：组播 + 历史电视 IP 单播
            sendTo(group, primaryPayloads)
            for (host in cachedHosts) {
                try { sendTo(InetAddress.getByName(host), primaryPayloads) } catch (_: Throwable) {}
            }

            val start = System.currentTimeMillis()
            var wave2Sent = false
            var unicastSwept = false
            var rendererHits = 0
            val buf = ByteArray(4096)
            var deadline = start + timeoutMs

            while (System.currentTimeMillis() < deadline) {
                val elapsed = System.currentTimeMillis() - start
                if (!wave2Sent && elapsed >= 450) {
                    wave2Sent = true
                    sendTo(group, primaryPayloads + listOf(rootPayload))
                    if (subnetPrefix != null) {
                        try {
                            sendTo(InetAddress.getByName("${subnetPrefix}255"), listOf(primaryPayloads[0]))
                        } catch (_: Throwable) {}
                    }
                }
                if (!unicastSwept && elapsed >= 900) {
                    unicastSwept = true
                    if (rendererHits == 0 && subnetPrefix != null) {
                        for (host in 1..254) {
                            val ip = "$subnetPrefix$host"
                            if (ip == localIp) continue
                            try {
                                sendTo(InetAddress.getByName(ip), primaryPayloads)
                            } catch (_: Throwable) {}
                        }
                        sendTo(group, primaryPayloads)
                        deadline = maxOf(deadline, System.currentTimeMillis() + 1200L)
                    } else if (rendererHits > 0) {
                        deadline = minOf(deadline, System.currentTimeMillis() + 600L)
                    }
                }
                try {
                    val pkt = DatagramPacket(buf, buf.size)
                    socket.receive(pkt)
                    val text = String(pkt.data, 0, pkt.length, Charsets.UTF_8)
                    val loc = parseLocation(text) ?: continue
                    locations.add(loc)
                    val lower = text.lowercase()
                    if (lower.contains("mediarenderer") || lower.contains("avtransport")) {
                        rendererHits += 1
                    }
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

    private fun resolveDevice(location: String, timeoutMs: Int = 3500): CastDevice? {
        var conn: HttpURLConnection? = null
        return try {
            conn = (URL(location).openConnection(Proxy.NO_PROXY) as HttpURLConnection).apply {
                requestMethod = "GET"
                connectTimeout = timeoutMs
                readTimeout = timeoutMs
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
