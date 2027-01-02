// 采集站（Apple CMS 资源站）描述
export interface SourceConfig {
  /** 唯一标识，如 "custom_0"；内置源直接用短名 */
  key: string;
  name: string;
  /** API 根地址，如 https://example.com/api.php/provide/vod */
  url: string;
  /** 可选：详情页根地址（部分源需要爬详情页提取 m3u8） */
  detail?: string;
  isAdult?: boolean;
}

export interface SearchResultItem {
  sourceKey: string;
  sourceName: string;
  vodId: string;
  name: string;
  pic?: string;
  typeName?: string;
  year?: string;
  area?: string;
  remarks?: string;
  /** 自定义源的 API 地址，详情请求需要 */
  sourceUrl?: string;
  isAdult?: boolean;
  /** 网盘资源元数据（仅网盘盘搜结果携带，CMS 源为 undefined） */
  pan?: PanShareMeta;
}

export interface VideoInfo {
  title?: string;
  cover?: string;
  desc?: string;
  typeName?: string;
  year?: string;
  area?: string;
  director?: string;
  actor?: string;
  remarks?: string;
  sourceKey: string;
  sourceName: string;
  sourceUrl?: string;
}

export interface Episode {
  /** 播放地址（网盘分集在未换流前为空字符串，播放时按 panFile 动态换取） */
  url: string;
  /** 源站集名（如「第20261217期上」）；缺失时前端回退为序号 */
  name?: string;
  /** 网盘分集文件引用（仅网盘源携带） */
  panFile?: PanEpisodeFile;
}

export interface VideoDetail {
  episodes: string[];
  /** 与 episodes 一一对应的分集元数据（含源站集名），用于兼容旧接口 */
  episodeItems?: Episode[];
  videoInfo: VideoInfo;
}

export interface DoubanItem {
  id: string;
  title: string;
  cover: string;
  rating?: string;
  isTv?: boolean;
}

export interface SourceSearchOutcome {
  sourceKey: string;
  ok: boolean;
  list: SearchResultItem[];
  error?: string;
  /** 因超时失败：源可能只是慢，前端以琥珀色区分于真正的失败 */
  timedOut?: boolean;
  /** 该源搜索总耗时（ms），用于健康徽章 */
  ms?: number;
}

// —— 画质（按「源 + 影片」记录） ——

/**
 * 画质记录条目。
 * `height` 为视频高度（像素），undefined 表示探测过但测不出（单码率 m3u8 / 直链）。
 * `from` 区分来源：play 是播放器实测的真实分辨率（权威），probe 是解析 m3u8 推断值。
 */
export interface QualityEntry {
  height?: number;
  from: 'play' | 'probe';
  /**
   * 探测失败原因（如 `HTTP 403`、`请求超时`）。
   * 有值 = 这次压根没探到；无值而 height 也缺失 = 探到了但源站没写画质信息。
   * 两者在 UI 上都显示「未知」，靠这个字段区分出「源站不给」和「我们没够着」。
   */
  error?: string;
  /** 记录时间（epoch ms），用于 LRU 淘汰与失败重试 */
  timestamp: number;
}

/** 画质探测请求条目：源配置 + 影片 ID */
export interface QualityProbeItem {
  source: SourceConfig;
  id: string;
}

/** 画质探测结果；height 缺失代表「测不出」而非失败失败（error 有值时才是失败） */
export interface QualityProbeResult {
  sourceKey: string;
  vodId: string;
  height?: number;
  error?: string;
}

// —— API 响应结构 ——

export interface SearchResponse {
  list: SearchResultItem[];
  failures: { sourceKey: string; error: string; timedOut?: boolean }[];
}

/** /api/search?stream=1 的 NDJSON 事件：逐源推送 + 最终聚合 */
export type SearchStreamEvent =
  | ({ type: 'source' } & SourceSearchOutcome)
  | { type: 'done'; list: SearchResultItem[]; failures: SearchResponse['failures'] };

export interface DoubanResponse {
  items: DoubanItem[];
}

export interface BangumiCalendarDay {
  /** 1=周一 … 7=周日 */
  weekday: number;
  items: DoubanItem[];
}

export interface BangumiCalendarResponse {
  days: BangumiCalendarDay[];
}

export interface AuthStatusResponse {
  /** 服务器是否配置了 PASSWORD */
  passwordRequired: boolean;
  /** 当前会话是否已验证 */
  verified: boolean;
  version: string;
  /** 部署者通过 DEFAULT_SOURCES 环境变量预置的采集站（未配置时为空数组） */
  defaultSources: SourceConfig[];
  /** 部署者通过 DEFAULT_LIVE_SOURCES 环境变量预置的直播源（未配置时为空数组） */
  defaultLiveSources: LiveSourceConfig[];
  /** 部署者通过 DEFAULT_SUBSCRIPTIONS 环境变量预置的 SourceList 订阅链接（未配置时为空数组） */
  defaultSubscriptions: { url: string; name?: string; refreshDays?: number }[];
  /** 部署者通过 DEFAULT_RECOMMEND_SOURCE 环境变量指定的首页推荐数据源默认值（未配置时为 null） */
  defaultRecommendSource: 'douban' | 'bangumi' | 'hot-list' | null;
  /** 部署者通过 DEFAULT_IMAGE_MODE 环境变量指定的封面图加载方式默认值（未配置时为 null） */
  defaultImageMode: 'direct' | 'proxy' | null;
  /** 内置或预置的网盘搜索源（如 PanSou） */
  defaultPanSources?: PanSearchSource[];
  /** 服务端已配置的全站共享网盘状态摘要（绝不含 Cookie 原文） */
  panShared?: Partial<Record<PanProvider, PanSharedSummary>>;
}

// —— 直播 / IPTV ——

/** 直播源（M3U 订阅）配置 */
export interface LiveSourceConfig {
  key: string;
  name: string;
  /** M3U 订阅地址 */
  url: string;
  /** 可选：XMLTV 节目单地址 */
  epg?: string;
}

/** 单个直播频道（由 M3U 解析得到） */
export interface LiveChannel {
  /** tvg-id 优先，缺失时由 URL 生成的稳定短 id */
  id: string;
  name: string;
  url: string;
  logo?: string;
  group?: string;
  tvgId?: string;
  /** M3U 的 tvg-name 属性（原始台名） */
  rawName?: string;
}

export interface LivePlaylistResponse {
  /** 订阅名（M3U 无名时为空） */
  name?: string;
  channels: LiveChannel[];
  groups: string[];
}

/** 单条节目单条目（XMLTV programme） */
export interface EpgProgram {
  channelId: string;
  /** epoch ms */
  start: number;
  /** epoch ms */
  stop: number;
  title: string;
  desc?: string;
}

export interface LiveEpgResponse {
  channelId: string;
  current?: EpgProgram;
  next?: EpgProgram;
  programs: EpgProgram[];
}

// —— 数据源订阅 ——

/** 订阅条目未被导入（跳过）的原因分类 */
export type SubscriptionSkipReason =
  /** Spider 类站点（csp_* / jar / js / py），需 TVBOX 引擎才能运行 */
  | 'spider'
  /** 仅提供 XML 接口或不支持的类型 */
  | 'xml'
  /** 站点自身标记为不可搜索（本站只有搜索入口，导入后无法使用） */
  | 'unsearchable'
  /** 直播源不是 M3U 播放列表（如 txt 频道列表、单仓 JSON） */
  | 'nonM3uLive'
  /** 接口目录条目自身标记 enabled: false（发布者主动停用，不是异常） */
  | 'disabled'
  /** 地址非法、非 http(s) 或未通过服务端公网校验 */
  | 'invalidUrl';

/** 订阅解析统计：说明跳过与截断情况，用于导入结果提示 */
export interface SubscriptionParseStats {
  /** 识别出的订阅格式 */
  format: 'libretv' | 'tvbox' | 'source-catalog';
  /** 被跳过的条目总数 */
  skipped: number;
  /** 跳过原因分类计数 */
  skippedByReason: Partial<Record<SubscriptionSkipReason, number>>;
  /** 被跳过条目的名称示例（最多 3 个），便于用户定位 */
  skippedSamples?: string[];
  /** 因超出数量上限被截断的条目数 */
  truncated: number;
}

/**
 * 远程订阅解析结果。
 * `sources` 为点播源（Apple CMS 采集站），`liveSources` 为直播源（M3U + 可选 EPG）。
 * 兼容三种订阅格式：LibreTV-SourceList JSON、TVBOX 配置 JSON（`sites` / `lives`）、
 * 接口目录（裸数组 `{name, baseUrl, enabled}`，仅点播）。
 * 老格式订阅只有 `sources`，此时 `liveSources` 为空数组。
 */
export interface SourceListPayload {
  /** 订阅列表自带名称 */
  name?: string;
  sources: Omit<SourceConfig, 'key'>[];
  liveSources: Omit<LiveSourceConfig, 'key'>[];
  /** 解析统计（格式、跳过与截断），老数据可能缺失 */
  stats?: SubscriptionParseStats;
}

// —— 网盘 4K 源 ——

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
  /** 用户在设置页手动填写的 Cookie（仅存本地，按次经请求头透传） */
  cookie: string;
  /** 临时转存目录名，默认 LibreTV_Temp */
  tempDirName?: string;
  /** 临时目录最多保留文件数，超出自动按时间删最旧，默认 10 */
  maxTempFiles?: number;
  /** 是否允许浏览器经服务端带 Cookie 代理播网盘在线流（默认开启；小带宽云服务器可关闭以 0 流量） */
  webProxyEnabled?: boolean;
}

export interface PanShareMeta {
  provider: PanProvider;
  shareUrl: string;
  sharePwd?: string;
  /** 从标题提取的高画质标签，如 4K / HDR / 杜比视界 */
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

export interface PanHlsVariant {
  /** 清晰度标识：如 4k / 2k / super / high / low / normal */
  resolution: string;
  /** 展示标签：如 4K / 2K / 1080P / 720P / 480P */
  label: string;
  width?: number;
  height?: number;
  /** 上游 HLS 地址 */
  url: string;
  /** 经 /api/pan/stream 代理的播放地址（由 /api/pan/play 填充） */
  proxyUrl?: string;
}

export interface PanStreamResult {
  provider: PanProvider;
  filename: string;
  /** 原画直链（需携带 headers 访问） */
  directUrl: string;
  /** 网盘在线转码 HLS 地址（最高可用清晰度的上游原始地址） */
  hlsUrl?: string;
  /** 网盘可用清晰度列表（按画质从高到低排序，用于网页端按带宽自由切换） */
  hlsVariants?: PanHlsVariant[];
  /** 带短时会话 token 的站内代理 HLS 地址（解决夸克 CDN 412 / CORS，仅 Web 代理开启时使用） */
  proxyHlsUrl?: string;
  /** 无 HLS 转码流时，针对浏览器原生可播容器（mp4/m4v/mov/webm）的站内 Range 代理直链兜底 */
  proxyDirectUrl?: string;
  /** 短时网盘流会话 token（仅用于服务端受控代理/投屏，绝不含 Cookie 原文） */
  castSessionToken?: string;
  /** 原画直链必需的请求头 */
  headers: Record<string, string>;
  /** 账号来源（当前固定为个人本机配置） */
  cookieSource?: 'personal' | 'shared';
  /** 预估过期时间戳（ms） */
  expiresAt: number;
}

export interface PanVerifyResult {
  ok: boolean;
  nickname?: string;
  isVip?: boolean;
  totalBytes?: number;
  usedBytes?: number;
  freeBytes?: number;
  error?: string;
}

export interface PanSharedSummary {
  configured: boolean;
  nickname?: string;
  isVip?: boolean;
  updatedAt?: number;
}
