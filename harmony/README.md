# LibreTV HarmonyOS 投屏客户端

面向 HarmonyOS NEXT（API 26 / HarmonyOS 7.0）的原生壳：内嵌 LibreTV 网页，通过 JS Bridge 提供局域网 DLNA 发现与投屏控制。

## 目录

```
harmony/
  AppScope/                      应用级配置与图标
  entry/
    src/main/
      module.json5               权限：INTERNET / GET_NETWORK_INFO / KEEP_BACKGROUND_RUNNING
      ets/
        entryability/EntryAbility.ets
        pages/Index.ets          服务器地址设置 + Web 组件 + Bridge 注入
        model/CastTypes.ets      Bridge / 设备 / 投屏参数类型
        services/
          CastBridge.ets         window.libretvCast 注入与请求分发
          CastController.ets     投屏会话、本地中转、后台保活
          SsdpDiscovery.ets      UDP SSDP 发现 MediaRenderer + 解析描述 XML
          DlnaClient.ets         AVTransport SOAP（播放/停止/进度）
          LocalRelay.ets         手机局域网 HTTP 中转（兼容只认 HTTP 的电视）
          NetUtils.ets           延时/XML 转义/HTTP GET/获取局域网 IPv4
      resources/                字符串、颜色、图标、页面配置
  build-profile.json5            compatibleSdkVersion / targetSdkVersion: 26.0.0
```

## 云端要求

- 重新构建并部署云端 Docker 镜像（`Dockerfile` 运行阶段已安装 `ffmpeg`）。
- 建议显式配置投屏地址的对外 origin，避免反向代理协议推导错误：

```bash
CAST_PUBLIC_ORIGIN=https://tv.example.com
```

- 其他可选变量见仓库根目录 `.env.example`：`CAST_INTERNAL_ORIGIN`、`CAST_TOKEN_TTL_SECONDS`、`CAST_FFMPEG_PATH`。
- 云端接口：
  - `POST /api/cast/prepare`（需登录 Cookie）：生成签名投屏地址（m3u8 默认转封装为 MPEG-TS，mp4 直通）。
  - `GET /api/cast/stream?token=...`（免 Cookie，验签）：电视/本地中转拉流入口。

## 构建与安装

1. 用 DevEco Studio（26.0.1 及以上，HarmonyOS SDK API 26）打开 `harmony/` 目录。
2. 配置签名：`File > Project Structure > Signing Configs`，登录华为开发者账号后勾选自动签名（真机安装必须签名）。
3. 手机开启开发者模式与 USB 调试，连接电脑，在 DevEco 中点击 Run；或命令行构建后用 `hdc install` 安装签名后的 HAP：

```bash
cd harmony
DEVECO_SDK_HOME=/Applications/DevEco-Studio.app/Contents/sdk \
  /Applications/DevEco-Studio.app/Contents/tools/hvigor/bin/hvigorw \
  assembleHap --mode module -p product=default -p module=entry@default -p buildMode=debug --no-daemon
```

未配置签名时构建产物为 `entry/build/default/outputs/default/entry-default-unsigned.hap`（仅用于验证编译，不能直接安装）。

## 使用

1. 首次启动输入 LibreTV 服务器地址（如 `https://tv.example.com`），点击「进入 LibreTV」。
2. 在网页中正常登录、搜索并进入 `/watch` 播放页。
3. 顶栏出现「投屏」按钮（仅在 App 内显示）→ 选择同一 Wi-Fi 下的 DLNA 电视 → 电视开始播放。
4. 再次点击「投屏中」可查看设备并停止投屏。

> 更换服务器地址：当前版本保存在应用 Preferences 中，可在系统设置里清除「LibreTV 投屏」的应用数据后重新打开并填写。

## 限制与排查

- 手机与电视必须连接同一 Wi-Fi，路由器不能开启 AP 隔离。
- 默认优先走**手机本地 HTTP 中转**（电视只认 HTTP 也能用）；若中转不可用则回退为电视直连云端签名地址。
- 中转期间会申请后台保活，但请尽量保持 App 运行；直连模式下手机可锁屏。
- 仅支持点播页 `/watch` 投屏，直播暂不支持。
- 投屏时本机的广告过滤、跳过片头片尾、自动连播、续播进度暂不生效。
- 只支持 DLNA 的电视通常不认 HLS：云端已用 ffmpeg `-c copy` 转 MPEG-TS；若电视不支持源编码（如 HEVC/AC3），需要后续增加转码能力。
- 若搜索不到电视：确认手机已连 Wi-Fi 而非移动数据、电视已开启 DLNA/多屏互动；查看日志：

```bash
hdc shell hilog | grep LibreTV
```
