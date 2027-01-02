package com.libretv.android.cast

import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.withContext
import java.net.HttpURLConnection
import java.net.Proxy
import java.net.URL
import java.util.Locale

object DlnaClient {
    private const val AV_TRANSPORT = "urn:schemas-upnp-org:service:AVTransport:1"
    private const val RENDERING_CONTROL = "urn:schemas-upnp-org:service:RenderingControl:1"

    private suspend fun soapRequest(
        controlUrl: String,
        service: String,
        action: String,
        body: String,
    ): String = withContext(Dispatchers.IO) {
        val envelope = "<?xml version=\"1.0\" encoding=\"utf-8\"?>" +
            "<s:Envelope xmlns:s=\"http://schemas.xmlsoap.org/soap/envelope/\" " +
            "s:encodingStyle=\"http://schemas.xmlsoap.org/soap/encoding/\">" +
            "<s:Body><u:$action xmlns:u=\"$service\">$body</u:$action></s:Body></s:Envelope>"

        val bytes = envelope.toByteArray(Charsets.UTF_8)
        var conn: HttpURLConnection? = null
        try {
            conn = (URL(controlUrl).openConnection(Proxy.NO_PROXY) as HttpURLConnection).apply {
                requestMethod = "POST"
                doOutput = true
                connectTimeout = 5000
                readTimeout = 8000
                useCaches = false
                setRequestProperty("Content-Type", "text/xml; charset=\"utf-8\"")
                setRequestProperty("SOAPACTION", "\"$service#$action\"")
                setRequestProperty("Connection", "close")
                setFixedLengthStreamingMode(bytes.size)
            }
            conn.outputStream.use { it.write(bytes) }
            val code = conn.responseCode
            if (code !in 200..299) {
                throw IllegalStateException("电视返回错误（HTTP $code）")
            }
            conn.inputStream.bufferedReader(Charsets.UTF_8).use { it.readText() }
        } finally {
            conn?.disconnect()
        }
    }

    private fun buildDidl(title: String, url: String, protocolInfo: String): String {
        return "<DIDL-Lite xmlns=\"urn:schemas-upnp-org:metadata-1-0/DIDL-Lite/\" " +
            "xmlns:dc=\"http://purl.org/dc/elements/1.1/\" " +
            "xmlns:upnp=\"urn:schemas-upnp-org:metadata-1-0/upnp/\">" +
            "<item id=\"0\" parentID=\"-1\" restricted=\"1\">" +
            "<dc:title>${XmlUtils.escape(title)}</dc:title>" +
            "<upnp:class>object.item.videoItem</upnp:class>" +
            "<res protocolInfo=\"${XmlUtils.escape(protocolInfo)}\">${XmlUtils.escape(url)}</res>" +
            "</item></DIDL-Lite>"
    }

    private fun formatClockTime(seconds: Int): String {
        val total = seconds.coerceAtLeast(0)
        return String.format(Locale.US, "%02d:%02d:%02d", total / 3600, (total % 3600) / 60, total % 60)
    }

    private fun parseClockTime(text: String): Int {
        val parts = text.trim().split(":")
        if (parts.size != 3) return 0
        val h = parts[0].toIntOrNull() ?: return 0
        val m = parts[1].toIntOrNull() ?: return 0
        val s = parts[2].substringBefore(".").toIntOrNull() ?: return 0
        return h * 3600 + m * 60 + s
    }

    suspend fun play(device: CastDevice, url: String, title: String, protocolInfo: String) {
        val didl = buildDidl(title, url, protocolInfo)
        val setBody = "<InstanceID>0</InstanceID>" +
            "<CurrentURI>${XmlUtils.escape(url)}</CurrentURI>" +
            "<CurrentURIMetaData>${XmlUtils.escape(didl)}</CurrentURIMetaData>"
        soapRequest(device.controlUrl, AV_TRANSPORT, "SetAVTransportURI", setBody)
        delay(200)
        soapRequest(device.controlUrl, AV_TRANSPORT, "Play", "<InstanceID>0</InstanceID><Speed>1</Speed>")
    }

    suspend fun pause(device: CastDevice) {
        soapRequest(device.controlUrl, AV_TRANSPORT, "Pause", "<InstanceID>0</InstanceID>")
    }

    suspend fun resume(device: CastDevice) {
        soapRequest(device.controlUrl, AV_TRANSPORT, "Play", "<InstanceID>0</InstanceID><Speed>1</Speed>")
    }

    suspend fun seek(device: CastDevice, seconds: Int) {
        val target = formatClockTime(seconds)
        soapRequest(
            device.controlUrl,
            AV_TRANSPORT,
            "Seek",
            "<InstanceID>0</InstanceID><Unit>REL_TIME</Unit><Target>$target</Target>",
        )
    }

    suspend fun stop(device: CastDevice) {
        soapRequest(device.controlUrl, AV_TRANSPORT, "Stop", "<InstanceID>0</InstanceID>")
    }

    suspend fun getPosition(device: CastDevice): CastPosition {
        val infoXml = soapRequest(device.controlUrl, AV_TRANSPORT, "GetTransportInfo", "<InstanceID>0</InstanceID>")
        val state = XmlUtils.extractTag(infoXml, "CurrentTransportState")
        val posXml = soapRequest(device.controlUrl, AV_TRANSPORT, "GetPositionInfo", "<InstanceID>0</InstanceID>")
        val position = parseClockTime(XmlUtils.extractTag(posXml, "RelTime"))
        val duration = parseClockTime(XmlUtils.extractTag(posXml, "TrackDuration"))
        return CastPosition(position = position, duration = duration, state = state)
    }

    suspend fun getVolume(device: CastDevice): CastVolume {
        if (device.renderingControlUrl.isEmpty()) {
            throw IllegalStateException("电视不支持远程音量控制")
        }
        val volXml = soapRequest(
            device.renderingControlUrl,
            RENDERING_CONTROL,
            "GetVolume",
            "<InstanceID>0</InstanceID><Channel>Master</Channel>",
        )
        val vol = (XmlUtils.extractTag(volXml, "CurrentVolume").toIntOrNull() ?: 0).coerceIn(0, 100)
        val muted = try {
            val muteXml = soapRequest(
                device.renderingControlUrl,
                RENDERING_CONTROL,
                "GetMute",
                "<InstanceID>0</InstanceID><Channel>Master</Channel>",
            )
            val raw = XmlUtils.extractTag(muteXml, "CurrentMute").lowercase(Locale.US)
            raw == "1" || raw == "true"
        } catch (_: Throwable) {
            false
        }
        return CastVolume(volume = vol, muted = muted)
    }

    suspend fun setVolume(device: CastDevice, volume: Int) {
        if (device.renderingControlUrl.isEmpty()) {
            throw IllegalStateException("电视不支持远程音量控制")
        }
        val clamped = volume.coerceIn(0, 100)
        soapRequest(
            device.renderingControlUrl,
            RENDERING_CONTROL,
            "SetVolume",
            "<InstanceID>0</InstanceID><Channel>Master</Channel><DesiredVolume>$clamped</DesiredVolume>",
        )
    }

    suspend fun setMute(device: CastDevice, muted: Boolean) {
        if (device.renderingControlUrl.isEmpty()) {
            throw IllegalStateException("电视不支持远程静音控制")
        }
        soapRequest(
            device.renderingControlUrl,
            RENDERING_CONTROL,
            "SetMute",
            "<InstanceID>0</InstanceID><Channel>Master</Channel><DesiredMute>${if (muted) "1" else "0"}</DesiredMute>",
        )
    }
}
