# LibreTV 安卓客户端

基于原生 Kotlin + `WebView` 的 LibreTV 安卓客户端（兼容 Android 7.0+ 及 HarmonyOS 4 及以下设备），支持沉浸式状态栏、明暗主题实时同步、横屏全屏播放，以及完整的局域网 DLNA 电视发现、直连/中转投屏与手机遥控。

## 安装方式

- **普通用户**：直接在 GitHub Releases 下载 `libretv-*-android.apk` 点击安装即可（首次安装允许「未知来源应用」）。
- **首次进入**：输入你的 LibreTV 服务器地址（例如 `https://tv.example.com`）即可；之后**长按顶部状态栏 0.8 秒**可随时修改服务器地址。

## 本地构建

需要 JDK 17 与 Android SDK（API 35）：

```bash
cd android
./gradlew assembleRelease
# 产物位置：android/app/build/outputs/apk/release/app-release.apk
```
