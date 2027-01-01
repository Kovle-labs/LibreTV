# HarmonyOS NEXT DLNA 投屏设计

日期：2027-01-01

## 背景与目标

LibreTV 部署在云服务器 Docker 中，家里的电视只支持 DLNA，且没有常开家庭设备。
手机为 HarmonyOS NEXT（7.0 / API 26）。本阶段只支持鸿蒙客户端，实现：

- 鸿蒙 App 内嵌 LibreTV 网页，网页正常登录、搜索、播放；
- 播放页出现「投屏」按钮，可发现局域网 DLNA 电视并投屏；
- 云端提供免 Cookie 的签名投屏流（HLS 经 ffmpeg 转封装为 MPEG-TS）；
- 手机端内置局域网 HTTP 中转，兼容只接受 HTTP 的 DLNA 电视。

不在本阶段范围：Android / iOS 客户端、直播投屏、投屏进度同步、自动连播、转码兼容（HEVC/AC3 等）。

## 为什么需要原生壳

- DLNA 发现（SSDP）与控制（SOAP AVTransport）必须在和电视同一局域网内完成；
- 云服务器在公网，无法发现 NAT 后的电视；
- 手机浏览器没有 UDP/SSDP API，且公网页面访问局域网电视的 UPnP 接口会被混合内容、
  CORS、Private Network Access 拦截。

因此由 HarmonyOS App 作为局域网控制点，云端只负责签名媒体流。

## 整体架构

```
┌───────────── HarmonyOS App ─────────────┐
│  Web 组件加载 LibreTV 网页                 │
│     │ window.libretvCast (JS Bridge)     │
│     ▼                                    │
│  ArkTS 原生层                             │
│   • SSDP 发现局域网 DLNA 电视              │
│   • SOAP AVTransport 控制（播放/停止/进度） │
│   • 本地 HTTP 中转（兼容只认 HTTP 的电视）  │
└─────────────┬───────────────────────────┘
              │ /api/cast/prepare（带登录 Cookie）
              ▼
┌───────────── 云服务器 Docker ─────────────┐
│ /api/cast/prepare  登录态，生成签名投屏地址  │
│ /api/cast/stream   免 Cookie 验签           │
│   • MP4 直通（Range 透传）                  │
│   • HLS 用 ffmpeg 转封装为 MPEG-TS          │
└──────────────────────────────────────────┘
电视 ←── 云端签名 URL（直连）或 手机局域网 HTTP 中转
```

## 云端设计

### 签名 token

`src/lib/cast-token.ts`：

- 密钥：由 `auth.ts` 的服务端 secret（`PROXY_SECRET` 或从 `PASSWORD` 派生）经 HMAC 派生
  `libretv::cast-token:v1` 独立子密钥；
- payload：`{ u: 目标 URL, e: 过期时间（ms）, f: 'ts' | 'mp4' | 'proxy' }`；
- 编码：`base64url(JSON) + '.' + base64url(HMAC-SHA256(body))`；
- 校验：`crypto.timingSafeEqual` + 过期时间检查 + 格式白名单；
- TTL：`CAST_TOKEN_TTL_SECONDS`，默认 12 小时。

### `POST /api/cast/prepare`

- `guardRequest` 校验登录 Cookie；
- 请求体 `{ url, title? }`，`url` 需通过 `isValidProxyUrl`；
- 格式判定：`.mp4/.m4v/.mov/.webm` → `mp4` 直通；其余（含 `.m3u8` 与未知后缀）→ `ts`
  （由 ffmpeg 转封装，未知后缀也能兼容 mp4 输入）；
- 返回：

```json
{
  "castUrl": "https://<origin>/api/cast/stream?token=...",
  "format": "ts",
  "contentType": "video/mpeg",
  "protocolInfo": "http-get:*:video/mpeg:*",
  "expiresAt": 1767225600000
}
```

- origin 解析：`CAST_PUBLIC_ORIGIN` 环境变量优先，否则从 `x-forwarded-host` / `Host` 与
  `x-forwarded-proto` 推导（无 proto 头时，本机/私网地址用 http，公网域名用 https）。

### `GET /api/cast/stream?token=...`

免 Cookie，只验 token。

- `f=proxy`：抓取上游并透传。
  - 若目标是 m3u8（按 Content-Type 或 URL 后缀判定）：把清单内所有 URI（分片、变体、
    `EXT-X-KEY`、`EXT-X-MAP`、`EXT-X-MEDIA` 等）改写为带新签名 token 的绝对地址，
    使用请求的 origin（ffmpeg 内部回环请求时为 `http://127.0.0.1:<port>`）；
  - 否则流式透传字节（支持 Range），带 `Access-Control-Allow-Origin: *`。
- `f=mp4`：与 proxy 相同的流式透传（Range 透传）。
- `f=ts`：启动 ffmpeg 转封装：
  - ffmpeg 输入地址为内部回环 URL：
    `http://127.0.0.1:<port>/api/cast/stream?token=<f=proxy 签名>`，
    因此分片请求仍经过本站代理与 SSRF 校验，ffmpeg 不直接访问任意上游；
  - 参数：`-hide_banner -loglevel error -nostdin -i <input> -c copy -f mpegts pipe:1`；
  - 响应 `Content-Type: video/mpeg`、`Cache-Control: no-store`、`Transfer-Encoding: chunked`；
  - 等待首块输出或 ffmpeg 报错（ENOENT → 503 提示未安装 ffmpeg；退出/超时 → 502）；
  - 客户端断开（`req.signal` abort）或流取消时 `SIGKILL` ffmpeg；
  - 内部回环 origin：`CAST_INTERNAL_ORIGIN` 或 `http://127.0.0.1:${PORT || 8080}`。
- 上游抓取统一用 `fetchWithSafeRedirects` + `headerTimeoutMs`（仅限制响应头等待，
  不限制长媒体流 body），每一跳做 SSRF 校验。
- 不新增端口；Docker 镜像运行阶段增加 `apk add --no-cache ffmpeg`。
- 环境变量：`CAST_PUBLIC_ORIGIN`、`CAST_INTERNAL_ORIGIN`、`CAST_TOKEN_TTL_SECONDS`、
  `CAST_FFMPEG_PATH`。

### 关键模块

- `src/lib/cast-token.ts`：token 签发/校验；
- `src/lib/cast-stream.ts`：上游抓取、m3u8 签名重写、流式响应、origin 解析；
- `src/lib/cast-ffmpeg.ts`：ffmpeg 参数构造与进程启动；
- `src/app/api/cast/prepare/route.ts`；
- `src/app/api/cast/stream/route.ts`；
- `src/lib/m3u8.ts`：新增 `rewriteM3u8With(content, baseUrl, mapUri)`，原 `rewriteM3u8` 改为调用它。

## 鸿蒙 App 设计（`harmony/`）

### 工程

- Stage 模型，ArkTS，单 `entry` 模块；
- `compatibleSdkVersion` / `targetSdkVersion`：`26.0.0`（HarmonyOS 7.0）；
- 权限：`ohos.permission.INTERNET`、`ohos.permission.GET_NETWORK_INFO`；
- 允许明文 HTTP（访问局域网电视 SOAP 与本地中转）。

### 页面结构

- `Index.ets`：根据 Preferences 中保存的服务器地址决定显示设置页或 Web 页面；
  - 设置页：输入 LibreTV 地址（如 `https://tv.example.com`），校验 `http(s)://`，保存后加载；
  - Web 页面：`Web({ src: serverUrl, controller })`，启用 JavaScript / DOM storage / 同源限制，
    外部域名导航用系统浏览器打开，保证 Bridge 只暴露给 LibreTV 站点。

### JS Bridge

`javaScriptProxy` 注册 `libretvCast`（同步方法 `request`）：

- JS → 原生：`window.libretvCast.request(JSON.stringify({ id, method, params }))`
- 原生 → JS：`controller.runJavaScript("window.__libretvCastResponse(id, ok, payloadJson)")`
- 方法：
  - `discover`：SSDP 发现，返回 `{ devices: [{ id, name }] }`；
  - `play`：`{ deviceId, url, title, contentType, protocolInfo, mode? }`，默认本地中转；
    返回 `{ mode: 'relay' | 'direct' }`；
  - `stop`：停止投屏；
  - `getPosition`：返回 `{ position, duration, state }`（为二期进度同步预留）。

### SSDP 发现

- `@ohos.net.socket` 创建 UDP socket，绑定 `0.0.0.0` 随机端口；
- 向 `239.255.255.250:1900` 发送 M-SEARCH：
  `ST: urn:schemas-upnp-org:device:MediaRenderer:1`，`MX: 2`；
- 收集约 2.5 秒内的单播响应，按 USN 去重；
- 对每个 LOCATION 拉取 device description XML，解析 `friendlyName` 与
  `AVTransport` 服务的 `controlURL`（相对 LOCATION 解析为绝对地址）；
- 只保留含 AVTransport 的设备，返回 `id`（USN/UDN）、`name`、`controlUrl`。

### SOAP 控制

- 模板 + XML 转义；
- `SetAVTransportURI`（InstanceID=0，CurrentURI=投屏地址，CurrentURIMetaData 为 DIDL-Lite，
  含 `dc:title`、`upnp:class=object.item.videoItem`、`res protocolInfo=...`）→ `Play`；
- `Stop`、`GetTransportInfo`、`GetPositionInfo`；
- HTTP 用 `@ohos.net.http` 发 POST，`Content-Type: text/xml; charset="utf-8"`，
  `SOAPACTION: "urn:schemas-upnp-org:service:AVTransport:1#<action>"`。

### 本地 HTTP 中转（默认模式）

- ArkTS TCP Server 监听随机端口，生成随机路径 id；
- 电视访问 `http://<手机 Wi-Fi IP>:<port>/r/<id>`；
- App 用 `@ohos.net.http.requestInStream` 拉取云端签名地址，`dataReceive` 分块写入 TCP 连接，
  同时转发 `Range` 请求头（MP4 直通）；
- 响应头：`HTTP/1.1 200 OK`（或 206）、`Content-Type`、`Connection: close`；
- 直连模式：`play` 传 `mode: 'direct'` 时直接把云端签名 URL 交给电视（手机可锁屏/退出），
  需要电视能访问云端地址；
- 投屏期间保持中转服务，停止投屏或 App 销毁时关闭。

### 手机 Wi-Fi IP

- `@ohos.net.connection.getDefaultNet()` + `getConnectionProperties()` 取
  `linkAddresses` 中的非回环 IPv4 地址。

## Web 端设计

- `src/lib/cast-bridge.ts`：Bridge 检测、requestId + Promise 封装、超时；
- `src/components/cast-button.tsx`：投屏按钮 + 设备选择弹层 + 投屏状态条；
- `src/app/watch/page.tsx`：接入投屏按钮，投屏时暂停本地播放；换集/卸载时停止投屏；
  传给 prepare 的必须是原始 `currentUrl`；
- 仅在 `window.libretvCast` 存在时显示投屏入口，普通浏览器不显示；
- 直播页 `/live` 本阶段不接入。

## 测试

- Vitest：token 签验/过期/篡改、m3u8 签名重写、prepare 鉴权与格式判定、stream 验签与
  SSRF 拒绝、上游透传与 m3u8 重写（mock fetch）、ffmpeg 参数构造；
- 鸿蒙：`ohpm` 依赖就绪后用 hvigor 构建 HAP；真机联调需要连接手机并签名，
  用 HDC / Midscene 做页面与投屏验证（需要真实 DLNA 电视在同一 Wi-Fi）。

## 风险与限制

- DLNA 电视对 HLS 不兼容时由 ffmpeg `-c copy` 转 MPEG-TS；HEVC/AC3 等编码不兼容需转码（二期）；
- 中转模式依赖手机与电视同一 Wi-Fi、无 AP 隔离，App 需保持运行；
- 流量经云服务器；
- 投屏时广告过滤、跳过片段、自动连播、续播进度默认不生效；
- 真机安装需要华为开发者签名。
