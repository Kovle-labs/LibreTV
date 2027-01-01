# LibreTV 网盘 4K 播放与零云流量投屏开发方案

- **日期**：2027-01-01
- **适用部署环境**：公网云服务器（小带宽/按流量计费）+ Web / iOS / 鸿蒙客户端
- **核心红线**：**公网云服务器仅承担控制面（搜盘、列目录、临时转存、换取直链/转码流、清理临时目录），绝不中转 4K 视频流、不做服务端转码、不落盘视频文件。**

---

## 一、整体架构与数据流

```mermaid
flowchart LR
    subgraph Cloud["公网云服务器 (Next.js 控制面 · 0 视频流量)"]
        Search["/api/search + /api/pan/search"]
        Detail["/api/pan/detail (列目录/排集数)"]
        Play["/api/pan/play (转存+换流+清理)"]
    end

    subgraph External["外部服务"]
        PanSou["盘搜 API (PanSou 等)"]
        PanAPI["网盘 API (夸克 / UC / 115)"]
        PanCDN["网盘视频 CDN (4K 原画 / HLS)"]
    end

    subgraph Client["用户端 (手机 / 浏览器 / 电视)"]
        App["iOS / 鸿蒙 App (内置 LocalStreamProxy)"]
        Web["Web 浏览器 (HLS 或外部播放器)"]
        TV["电视 DLNA / AirPlay"]
    end

    Web & App -->|几 KB JSON| Search --> PanSou
    Web & App -->|几 KB JSON| Detail --> PanAPI
    Web & App -->|几 KB JSON| Play --> PanAPI
    Play -.->|返回 url + hlsUrl + headers| Web & App
    App <-->|直连拉流 (带 Cookie/UA)| PanCDN
    App -->|家里 Wi-Fi 局域网中继| TV
    Web -->|HLS 直连 或 拉起 IINA/PotPlayer/Infuse| PanCDN
```

### 关键设计原则
1. **零云带宽**：4K 原画码率 20~60 Mbps，严禁走现有 `/api/proxy` 或 `/api/cast` 云端 `relay`。
2. **驱动可插拔**：通过统一 `PanDriver` 接口解耦网盘差异，**Phase 1 首发夸克网盘**，后续无缝扩展 UC / 115。
3. **凭据安全**：网盘 Cookie 支持「服务端环境变量（个人/家庭自用）」和「浏览器本地存储并通过请求头 `X-Pan-Cookie` 按次透传（多用户隔离）」两种模式；Cookie 严禁写入日志、服务端缓存键或 API 响应体。
4. **完全向后兼容**：现有 CMS 点播源、直播源、历史记录与换源流程不受影响。

---

## 二、数据模型扩展

### 1. 类型定义（`src/lib/types.ts`）

```ts
export type PanProvider = 'quark' | 'uc' | '115';

export interface PanSearchSource {
  key: string;
  name: string;
  /** 盘搜接口地址，如 https://pansou.example.com/api/search */
  url: string;
  /** 适配格式：默认 pansou，可扩展通用 JSON */
  adapter?: 'pansou' | 'generic';
  enabled: boolean;
}

export interface PanAccountConfig {
  provider: PanProvider;
  /** 用户在前端填写的 Cookie（若服务端已通过 env 配置，前端可留空） */
  cookie?: string;
  /** 临时转存目录名，默认 LibreTV_Temp */
  tempDirName?: string;
  /** 临时目录最多保留文件数，超出自动按时间删最旧，默认 10 */
  maxTempFiles?: number;
}

export interface PanShareMeta {
  provider: PanProvider;
  shareUrl: string;
  sharePwd?: string;
  /** 从标题提取的画质标签，如 4K / 2160P / HDR / 杜比 */
  qualityTags?: string[];
}

export interface PanEpisodeFile {
  provider: PanProvider;
  pwdId: string;
  stoken: string;
  fid: string;
  shareFidToken: string;
  filename: string;
  size?: number;
}
```

- `SearchResultItem` 新增可选字段：`pan?: PanShareMeta`
- `Episode` 新增可选字段：`panFile?: PanEpisodeFile`

### 2. 前端状态存储（`src/lib/store.ts`）
- 新增 `panSearchSources: PanSearchSource[]`
- 新增 `panAccounts: Partial<Record<PanProvider, PanAccountConfig>>`
- 持久化至现有本地存储，不随公开源列表导出（防止用户导出配置时误泄露 Cookie）。

---

## 三、服务端模块设计（控制面）

### 1. 目录规划

```text
src/lib/pan/
├── driver.ts          # PanDriver 统一接口、视频文件过滤、自然集数排序、画质标签提取
├── quark.ts           # 夸克网盘驱动实现
├── search.ts          # 盘搜源适配器（PanSou 标准格式 + 通用格式）
├── cookie-resolve.ts  # 统一解析 Cookie（请求头 X-Pan-Cookie 优先，env 兜底）
├── driver.test.ts     # 集数排序、文件过滤、画质标签单测
└── quark.test.ts      # 夸克分享解析、转存幂等、FIFO 清理单测（mock fetch）
```

### 2. `PanDriver` 接口约定（`src/lib/pan/driver.ts`）

```ts
export interface PanStreamResult {
  provider: PanProvider;
  filename: string;
  /** 原画直链（需携带 headers 访问） */
  directUrl: string;
  /** 网盘在线转码 HLS 地址（可选，Web 端优先） */
  hlsUrl?: string;
  /** 访问 directUrl 时必需的请求头（User-Agent / Cookie / Referer） */
  headers: Record<string, string>;
  /** 预估过期时间戳（ms） */
  expiresAt: number;
}

export interface PanDriver {
  readonly provider: PanProvider;
  verifyAccount(cookie: string): Promise<{ ok: boolean; nickname?: string; isVip?: boolean; freeBytes?: number; error?: string }>;
  listShareFiles(shareUrl: string, cookie: string, sharePwd?: string): Promise<{
    title: string;
    files: PanEpisodeFile[];
  }>;
  resolvePlayStream(file: PanEpisodeFile, cookie: string, opts?: { tempDirName?: string; maxTempFiles?: number }): Promise<PanStreamResult>;
}
```

### 3. 夸克网盘驱动要点（`src/lib/pan/quark.ts`）
- **分享解析**：正则提取 `pan.quark.cn/s/<pwdId>`，调用夸克 `share/sharepage/token` 拿到 `stoken`，递归 `share/sharepage/detail`（限深 3 层防恶意嵌套）拉取全部视频文件（`.mkv/.mp4/.ts/.mov/.avi/.m2ts`），剔除广告小文件（如 `< 20MB` 的宣传片），按 `S01E01 / 第01集 / EP01 / 纯数字` 自然排序。
- **幂等转存**：先查 `/LibreTV_Temp` 目录，若已存在同名同大小文件直接复用其 `fid`，避免重复转存；否则调用 `share/sharepage/save` 并轮询任务完成（超时 15s）。
- **换取播放流**：
  - 调 `file/download` 拿原画直链 `directUrl`（附带夸克所需 `User-Agent`、`Cookie`、`Referer: https://pan.quark.cn/`）；
  - 并行调 `file/v2/play` 尝试拿在线转码 `hlsUrl`（4K/1080P m3u8，供 Web 端直接播）。
- **自动清理（FIFO）**：转存完成后异步检查 `/LibreTV_Temp` 文件数，超过 `maxTempFiles`（默认 10）按修改时间从旧到新批量删除，不阻塞当前播放返回。

### 4. API 路由设计

| 路由 | 方法 | 职责 | 安全与缓存 |
| :--- | :--- | :--- | :--- |
| `/api/search`（扩展） | `POST` | 在现有 CMS 并发搜索旁，并行查询已启用的 `panSearchSources` 并按 `SearchResultItem` 格式流式返回 | 盘搜 URL 过 `checkUpstreamAllowed`；受 `SEARCH_SOURCE_TIMEOUT_MS` 死线约束 |
| `/api/pan/detail`（新增） | `POST` | 接收 `{ provider, shareUrl, sharePwd }`，返回标准 `VideoDetail`（含每集 `panFile`、文件名、体积） | 走 `guardRequest`；短缓存 60s（缓存键不含 Cookie） |
| `/api/pan/play`（新增） | `POST` | 接收 `{ panFile, tempDirName?, maxTempFiles? }`，执行转存 + 换流 + 异步清理，返回 `PanStreamResult` | 走 `guardRequest`；**不做服务端跨用户缓存**（直链绑定个人 Cookie） |
| `/api/pan/verify`（新增） | `POST` | 校验 Cookie 有效性，返回昵称、是否 VIP、剩余空间 | 走 `guardRequest`；不落日志 |

环境变量（可选，供家庭/个人自用部署免前端填 Cookie）：
- `QUARK_COOKIE`
- `PAN_SEARCH_SOURCES`（JSON 数组或逗号分隔的盘搜地址）

---

## 四、Web 端交互与播放策略

### 1. 设置与源管理（`src/components/source-manager.tsx`）
- 新增 **「网盘源（4K）」** 分区：
  - 盘搜源列表（添加 / 启用 / 删除，内置 PanSou 标准地址示例）；
  - 夸克网盘 Cookie 输入框（密码框掩码显示）+ 「验证账号」按钮（展示 VIP 状态与剩余空间）；
  - 临时缓存上限设置（默认保留 10 个文件）。

### 2. 搜索与选集（`src/components/video-card.tsx`、`src/components/detail-modal.tsx`）
- 网盘结果卡片右上角显示来源与画质徽章（如 `夸克 · 4K HDR`）；
- 选集列表展示清洗后的集数名 + 文件体积（如 `第 01 集 · 6.4 GB`），方便区分真 4K 原画与小体积压制版。

### 3. 播放页分端策略（`src/components/player-shell.tsx`）
当播放条目带有 `panFile` 时，先调用 `/api/pan/play` 拿到 `{ directUrl, hlsUrl, headers, filename }`，按运行环境自动选择最优零云流量路径：
1. **在 iOS / 鸿蒙 App 内（检测到原生本地代理 Bridge）**：
   - 调用原生 `startLocalProxy({ url: directUrl, headers, filename })` 得到 `localUrl`（`http://127.0.0.1:<port>/...`）；
   - WebView 直接播 `localUrl`（或拉起原生播放器），**原画直出 + 0 云流量**。
2. **在普通浏览器中**：
   - 若 `hlsUrl` 可用 → 优先直接用 `hls.js` / 原生 HLS 播放（直连网盘 CDN，0 云流量）；
   - 同时在播放栏提供 **「外部播放器看原画 4K」** 菜单：
     - 支持 URL Scheme 一键拉起：Infuse、VidHub、SenPlayer、IINA、PotPlayer、MPV；
     - 支持一键下载 `.m3u`（含 `#EXTVLCOPT:http-user-agent` / `#EXTVLCOPT:http-referrer`）或复制直链；
   - 若遇到浏览器不支持的 MKV/HEVC/EAC3 编码，给出清晰引导按钮提示「当前为 4K 原画 MKV，点此用本地播放器打开或切换在线转码流」。

### 4. 投屏防护（`src/components/cast-button.tsx`）
- 检测到当前为网盘源时：
  - **禁用云服务器 `relay` 模式**（避免打爆公网云服务器带宽）；
  - 若存在原生 Bridge（iOS / 鸿蒙 App），走 **手机局域网中继（`local-relay`）**；
  - 若在普通 Web 浏览器，提示使用 iOS/鸿蒙 App 投屏或 AirPlay。

---

## 五、iOS & 鸿蒙原生端：局域网本地微代理（零云流量真 4K 投屏）

### 1. Bridge 协议扩展（`src/lib/cast-bridge.ts`）
在现有 `window.libretvCast.request(json)` 上向后兼容地扩展：
- `play` 新增可选字段 `headers?: Record<string, string>`：
  - 无 `headers`：保持原有 `direct` 行为；
  - 有 `headers`：原生端自动启动 `LocalStreamProxy`，生成 `http://<手机局域网IP>:<随机端口>/stream/<token>`，再将该局域网 URL 传给 `DlnaClient.play(...)`，返回 `{ mode: 'local-relay' }`。
- 新增 `startLocalProxy` / `stopLocalProxy`：供 App 内播放网盘原画使用。

### 2. iOS 端实现（`ios/LibreTV/Services/LocalStreamProxy.swift` + `CastController.swift`）
- 使用系统自带 `Network.framework`（`NWListener` + `NWConnection`），**零第三方依赖**；
- 监听局域网接口随机端口，仅接受同一私网段（`192.168.x.x / 10.x.x.x / 172.16-31.x.x / 127.0.0.1`）连接，并校验一次性 `token`；
- 完整解析客户端发来的 `GET` / `HEAD` 与 `Range: bytes=start-end` 请求头；
- 使用 `URLSession`（`URLSessionDataDelegate` 流式回调）携带 `headers` + `Range` 请求网盘 CDN，收到 `didReceive data` 即刻写入 `NWConnection`（带背压限流，内存常驻 < 15 MB）；
- 投屏 `stop()` 或切集时立即取消上游 `URLSessionDataTask` 释放连接与内存。

### 3. 鸿蒙端实现（`harmony/entry/src/main/ets/cast/LocalStreamProxy.ets`）
- 使用 `@ohos.net.socket`（`constructTCPSocketServerInstance`）监听局域网 IP 随机端口；
- 同样做内网 IP + `token` 校验、解析 HTTP `GET/HEAD + Range`、携带 `headers` 流式拉取网盘 CDN 并边收边发给电视 DLNA；
- 复用现有 `libretvCast` `javaScriptProxy` 通道，前端无需区分 iOS / 鸿蒙两套调用。

---

## 六、分阶段实施计划与验收标准

| 阶段 | 交付内容 | 验收标准 |
| :--- | :--- | :--- |
| **Phase 1：服务端网盘核心（夸克 MVP）** | `src/lib/pan/*`、`/api/pan/detail`、`/api/pan/play`、`/api/pan/verify`、`/api/search` 盘搜集成、单测 | 1. 单元测试全部通过（集数排序、转存幂等、FIFO 清理、SSRF、Cookie 脱敏）；<br>2. 实测输入夸克 Cookie 与盘搜源，能搜出 4K 资源、列出分集并返回可播直链/HLS |
| **Phase 2：Web 端 UI 与零流量播放** | 源管理「网盘源」配置、搜索/选集 4K 标签、Web HLS 播放 + 外部播放器拉起、投屏禁用云 `relay` | 1. 设置页可验活 Cookie 并展示 VIP/空间；<br>2. 浏览器可直接播 HLS 或一键拉起 IINA/PotPlayer/Infuse 看真 4K 原画；<br>3. 云服务器带宽监控确认播放全程无视频流量经过 |
| **Phase 3：iOS & 鸿蒙本地中继投屏** | `LocalStreamProxy`（iOS + 鸿蒙）、`cast-bridge.ts` 扩展、`CastController` 接入 | 1. 手机 App 投屏夸克 4K 原画到电视正常起播、支持暂停/拖动进度条（`Range` 生效）；<br>2. 切集/停止投屏无内存泄漏；<br>3. 云服务器 0 视频流量 |
| **Phase 4：多网盘扩展（按需）** | 新增 `src/lib/pan/uc.ts`（UC 网盘）、`src/lib/pan/pan115.ts`（115 网盘） | 复用同一套 `PanDriver` 与前端 UI，零改动接入 |

---

## 七、风险与对策

1. **夸克接口签名/风控变动**：将夸克请求参数、Header、错误码集中在 `quark.ts` 一个文件内，遇到 401/风控返回清晰提示（「夸克 Cookie 已过期或触发风控，请重新获取」），避免静默失败。
2. **公网盘搜源不稳定**：支持配置多个盘搜源（用户也可自建开源 PanSou 挂在同台云服务器上，只走轻量搜索流量），单源超时不影响其他 CMS/网盘源。
3. **手机息屏导致局域网中继断开**：iOS/鸿蒙在 `local-relay` 投屏期间提示保持前台或启用后台保活（如静音音频会话 / 鸿蒙 `ContinuousTask` 长时任务），并在电视端断流时自动重试 `Range` 续传。
