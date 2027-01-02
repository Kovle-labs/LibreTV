/**
 * 原生客户端（Android / iOS / 鸿蒙）投屏 JS Bridge 的 Web 侧封装。
 *
 * 原生侧注入 window.libretvCast.request(json)，
 * 原生异步执行完成后通过 runJavaScript 调用
 * window.__libretvCastResponse(id, ok, payloadJson) 回传结果。
 * 本模块把该回调协议封装成 Promise，并只负责调用；没有 Bridge 时全部不可用。
 */

export interface CastDevice {
  id: string;
  name: string;
  supportsVolume?: boolean;
  supportsAirplay?: boolean;
}

export type CastPlayMode = 'auto' | 'relay' | 'direct';

export interface CastPrepareResult {
  castUrl: string;
  format: 'ts' | 'mp4';
  contentType: string;
  protocolInfo: string;
  expiresAt: number;
}

export interface CastPlayResult {
  mode: 'relay' | 'direct';
}

export interface CastPositionResult {
  position: number;
  duration: number;
  state: string;
}

export interface CastVolumeResult {
  volume: number;
  muted: boolean;
}

interface BridgeRequest {
  id: string;
  method: string;
  params: Record<string, unknown>;
}

interface PendingEntry {
  resolve: (value: unknown) => void;
  reject: (reason: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

declare global {
  interface Window {
    libretvCast?: {
      request: (payload: string) => void;
    };
    __libretvCastResponse?: (id: string, ok: boolean, payload: string) => void;
  }
}

const pending = new Map<string, PendingEntry>();
let seq = 0;
let responseHandlerInstalled = false;

function installResponseHandler(): void {
  if (responseHandlerInstalled || typeof window === 'undefined') return;
  responseHandlerInstalled = true;
  window.__libretvCastResponse = (id, ok, payload) => {
    const entry = pending.get(id);
    if (!entry) return;
    pending.delete(id);
    clearTimeout(entry.timer);

    let data: unknown = null;
    try {
      data = payload ? JSON.parse(payload) : null;
    } catch {
      data = payload;
    }
    if (ok) {
      entry.resolve(data);
      return;
    }
    const message =
      data && typeof data === 'object' && 'error' in data &&
      typeof (data as { error?: unknown }).error === 'string' &&
      (data as { error: string }).error
        ? (data as { error: string }).error
        : typeof data === 'string' && data
          ? data
          : '投屏操作失败';
    entry.reject(new Error(message));
  };
}

export function hasCastBridge(): boolean {
  return typeof window !== 'undefined' && typeof window.libretvCast?.request === 'function';
}

export function callCastBridge<T>(
  method: string,
  params: Record<string, unknown> = {},
  timeoutMs = 15_000
): Promise<T> {
  if (!hasCastBridge()) {
    return Promise.reject(new Error('当前环境不支持投屏，请在 LibreTV 鸿蒙客户端内使用'));
  }
  installResponseHandler();
  const id = `cast-${Date.now()}-${++seq}`;
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error('投屏操作超时，请重试'));
    }, timeoutMs);
    pending.set(id, {
      resolve: resolve as (value: unknown) => void,
      reject,
      timer,
    });
    const request: BridgeRequest = { id, method, params };
    try {
      window.libretvCast!.request(JSON.stringify(request));
    } catch (err) {
      clearTimeout(timer);
      pending.delete(id);
      reject(err instanceof Error ? err : new Error('调用投屏桥失败'));
    }
  });
}

export class CastPrepareError extends Error {
  readonly status: number;

  constructor(message: string, status: number) {
    super(message);
    this.name = 'CastPrepareError';
    this.status = status;
  }
}

/**
 * 判断地址是否为局域网私网直播源（如家庭 IPTV / udpxy：192.168.x.x、10.x.x.x、172.16-31.x.x、*.local）。
 * 排除 127.0.0.1 / localhost（电视访问环回地址会指向电视自身）。
 */
export function isPrivateLanUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    const host = parsed.hostname.replace(/^\[+|\]+$/g, '').toLowerCase();
    if (!host || host === 'localhost' || host === '127.0.0.1' || host === '::1') return false;
    if (host.endsWith('.local') || host.endsWith('.lan')) return true;
    if (/^10\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host)) return true;
    if (/^192\.168\.\d{1,3}\.\d{1,3}$/.test(host)) return true;
    if (/^172\.(1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3}$/.test(host)) return true;
    if (/^(fc|fd)[0-9a-f]{2}:/i.test(host) || /^fe[89ab][0-9a-f]:/i.test(host)) return true;
    return false;
  } catch {
    return false;
  }
}

/**
 * 判断地址是否为公网 HLS（.m3u8）点播源，用于支持 AirPlay 1 的电视直接经手机本地 HLS 中继播放
 * （0 云服务器流量、绕过海外服务器带宽瓶颈、支持原生 /scrub 拖动进度）。
 * 排除回环、私网、本地域名、链路本地与非 http(s) 协议。
 */
export function isPublicHlsUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    const host = parsed.hostname.replace(/^\[+|\]+$/g, '').toLowerCase();
    if (
      !host ||
      host === 'localhost' ||
      host === '127.0.0.1' ||
      host === '::1' ||
      host === '0.0.0.0' ||
      host.endsWith('.localhost') ||
      host.endsWith('.internal') ||
      isPrivateLanUrl(url)
    ) {
      return false;
    }
    if (/^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host)) return false;
    if (/^169\.254\.\d{1,3}\.\d{1,3}$/.test(host)) return false;
    if (/^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d{1,3}\.\d{1,3}$/.test(host)) return false;
    if (/^0\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host)) return false;
    return parsed.pathname.toLowerCase().endsWith('.m3u8');
  } catch {
    return false;
  }
}

/** 构造不经云端代理的直投目标信息（供局域网 IPTV 源直投兜底使用） */
export function buildDirectCastTarget(url: string): CastPrepareResult {
  let pathname = '';
  try {
    pathname = new URL(url).pathname.toLowerCase();
  } catch {
    pathname = url.toLowerCase();
  }
  let contentType = 'video/mpeg';
  let format: 'ts' | 'mp4' = 'ts';
  if (pathname.endsWith('.m3u8')) {
    contentType = 'application/vnd.apple.mpegurl';
  } else if (pathname.endsWith('.mp4') || pathname.endsWith('.m4v') || pathname.endsWith('.mov')) {
    contentType = 'video/mp4';
    format = 'mp4';
  } else if (pathname.endsWith('.webm')) {
    contentType = 'video/webm';
    format = 'mp4';
  } else if (pathname.endsWith('.flv')) {
    contentType = 'video/x-flv';
  } else if (pathname.endsWith('.mkv')) {
    contentType = 'video/x-matroska';
    format = 'mp4';
  }
  return {
    castUrl: url,
    format,
    contentType,
    protocolInfo: `http-get:*:${contentType}:*`,
    expiresAt: Date.now() + 12 * 60 * 60 * 1000,
  };
}

/** 请求云端生成签名投屏地址（需要当前登录会话 Cookie） */
export async function prepareCast(
  url: string,
  title: string,
  signal?: AbortSignal,
  options: { live?: boolean; panSession?: string } = {}
): Promise<CastPrepareResult> {
  const res = await fetch('/api/cast/prepare', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    credentials: 'same-origin',
    body: JSON.stringify({
      url,
      title,
      origin: window.location.origin,
      ...(options.live ? { live: true } : {}),
      ...(options.panSession ? { panSession: options.panSession } : {}),
    }),
    signal,
  });
  if (!res.ok) {
    let message = `生成投屏地址失败（${res.status}）`;
    try {
      const data = (await res.json()) as { error?: string };
      if (data.error) message = data.error;
    } catch {
      /* 非 JSON 错误体 */
    }
    throw new CastPrepareError(message, res.status);
  }
  return (await res.json()) as CastPrepareResult;
}

/** 发现同一局域网内的 DLNA 电视（原生 SSDP，约 2-3 秒） */
export async function discoverCastDevices(): Promise<CastDevice[]> {
  const result = await callCastBridge<{ devices?: CastDevice[] }>('discover', {}, 15_000);
  return Array.isArray(result?.devices) ? result.devices : [];
}

/** 让指定电视开始播放投屏地址；传入 headers 时由手机端本地局域网中继（0 云服务器流量） */
export async function playCast(params: {
  deviceId: string;
  url: string;
  title: string;
  contentType: string;
  protocolInfo: string;
  mode?: CastPlayMode;
  headers?: Record<string, string>;
}): Promise<CastPlayResult> {
  const result = await callCastBridge<CastPlayResult>('play', { ...params }, 25_000);
  return { mode: result?.mode === 'direct' ? 'direct' : 'relay' };
}

/** 停止当前投屏 */
export async function stopCast(): Promise<void> {
  await callCastBridge('stop', {}, 10_000);
}

/** 查询电视当前播放进度与状态 */
export async function getCastPosition(): Promise<CastPositionResult> {
  const result = await callCastBridge<Partial<CastPositionResult>>('getPosition', {}, 8_000);
  return {
    position: typeof result?.position === 'number' && Number.isFinite(result.position) ? result.position : 0,
    duration: typeof result?.duration === 'number' && Number.isFinite(result.duration) ? result.duration : 0,
    state: typeof result?.state === 'string' ? result.state : '',
  };
}

/** 暂停电视播放 */
export async function pauseCast(): Promise<void> {
  await callCastBridge('pause', {}, 8_000);
}

/** 继续电视播放 */
export async function resumeCast(): Promise<void> {
  await callCastBridge('resume', {}, 8_000);
}

/** DLNA 原生跳转进度（适用于 MP4 直链等支持 Seek 的流） */
export async function seekCast(seconds: number): Promise<void> {
  await callCastBridge('seek', { seconds: Math.max(0, Math.floor(seconds)) }, 10_000);
}

/** 读取电视当前音量与静音状态 */
export async function getCastVolume(): Promise<CastVolumeResult> {
  const result = await callCastBridge<Partial<CastVolumeResult>>('getVolume', {}, 8_000);
  return {
    volume: typeof result?.volume === 'number' && Number.isFinite(result.volume) ? result.volume : 50,
    muted: Boolean(result?.muted),
  };
}

/** 设置电视音量（0-100） */
export async function setCastVolume(volume: number): Promise<void> {
  await callCastBridge('setVolume', { volume: Math.max(0, Math.min(100, Math.round(volume))) }, 8_000);
}

/** 设置电视静音状态 */
export async function setCastMute(muted: boolean): Promise<void> {
  await callCastBridge('setMute', { muted: Boolean(muted) }, 8_000);
}

/** 为 TS 转封装投屏地址附加/更新起始秒数参数（供服务端 ffmpeg -ss 跳转进度） */
export function withCastStartOffset(castUrl: string, startSeconds: number): string {
  const safe = Number.isFinite(startSeconds) && startSeconds > 0 ? Math.floor(startSeconds) : 0;
  try {
    const parsed = new URL(castUrl);
    if (safe > 0) {
      parsed.searchParams.set('start', String(safe));
    } else {
      parsed.searchParams.delete('start');
    }
    return parsed.toString();
  } catch {
    return castUrl;
  }
}
