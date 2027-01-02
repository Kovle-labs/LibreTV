package com.libretv.android.cast

import android.content.Context
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext

class CastController(private val context: Context) {
    private val devices = LinkedHashMap<String, CastDevice>()
    private var activeDevice: CastDevice? = null
    private val relay = LocalRelay()

    suspend fun discover(): List<CastDevice> {
        val list = DlnaDiscovery.discover(context)
        devices.clear()
        for (d in list) {
            devices[d.id] = d
        }
        return list
    }

    suspend fun play(
        deviceId: String,
        url: String,
        title: String,
        contentType: String,
        protocolInfo: String,
        mode: String,
        headers: Map<String, String>? = null,
    ): String {
        val device = devices[deviceId] ?: throw IllegalStateException("电视不在设备列表中，请重新搜索")
        val prev = activeDevice
        if (prev != null) {
            if (prev.id == device.id) {
                relay.stop()
            } else {
                stop()
            }
        }

        val customHeaders = headers.orEmpty()
        var tvUrl = url
        var usedRelay = false
        if (mode == "relay" || customHeaders.isNotEmpty()) {
            tvUrl = withContext(Dispatchers.IO) { relay.start(url, contentType, customHeaders) }
            usedRelay = true
        }

        try {
            DlnaClient.play(device, tvUrl, title, protocolInfo)
        } catch (err: Throwable) {
            if (usedRelay) relay.stop()
            throw err
        }

        activeDevice = device
        return if (usedRelay) "relay" else "direct"
    }

    suspend fun stop() {
        val dev = activeDevice
        activeDevice = null
        relay.stop()
        if (dev != null) {
            try { DlnaClient.stop(dev) } catch (_: Throwable) {}
        }
    }

    suspend fun pause() {
        val dev = activeDevice ?: throw IllegalStateException("当前没有正在投屏的设备")
        DlnaClient.pause(dev)
    }

    suspend fun resume() {
        val dev = activeDevice ?: throw IllegalStateException("当前没有正在投屏的设备")
        DlnaClient.resume(dev)
    }

    suspend fun seek(seconds: Int) {
        val dev = activeDevice ?: throw IllegalStateException("当前没有正在投屏的设备")
        DlnaClient.seek(dev, seconds)
    }

    suspend fun getPosition(): CastPosition {
        val dev = activeDevice ?: throw IllegalStateException("当前没有正在投屏的设备")
        return DlnaClient.getPosition(dev)
    }

    suspend fun getVolume(): CastVolume {
        val dev = activeDevice ?: throw IllegalStateException("当前没有正在投屏的设备")
        return DlnaClient.getVolume(dev)
    }

    suspend fun setVolume(volume: Int) {
        val dev = activeDevice ?: throw IllegalStateException("当前没有正在投屏的设备")
        DlnaClient.setVolume(dev, volume)
    }

    suspend fun setMute(muted: Boolean) {
        val dev = activeDevice ?: throw IllegalStateException("当前没有正在投屏的设备")
        DlnaClient.setMute(dev, muted)
    }
}
