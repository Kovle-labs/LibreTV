package com.libretv.android.cast

data class CastDevice(
    val id: String,
    val name: String,
    val controlUrl: String,
    val renderingControlUrl: String,
    val location: String,
)

data class CastPosition(
    val position: Int,
    val duration: Int,
    val state: String,
)

data class CastVolume(
    val volume: Int,
    val muted: Boolean,
)
