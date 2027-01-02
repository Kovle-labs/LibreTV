/**
 * iOS / macOS Safari 与 iOS WKWebView 的隔空播放（AirPlay）适配工具。
 *
 * 关键背景：
 * 1. AirPlay 无法将 MSE / ManagedMediaSource 生成的 `blob:` 地址直接推给电视/Apple TV，
 *    只能投送原生 `<video src="...m3u8|mp4">` 地址。
 * 2. iOS < 17.1 的 iPhone 不支持 MSE（`Hls.isSupported() === false`），必须走原生 HLS；
 *    iOS 17.1+ 虽然通过 ManagedMediaSource 让 `Hls.isSupported()` 返回 true，
 *    但若继续走 hls.js，用户无论从页面按钮、播放器控制栏、iOS 原生全屏播放器还是控制中心
 *    触发 AirPlay 都会失败或仅剩音频。
 * 3. 因此：
 *    - iOS / iPadOS 上优先使用原生 HLS，并移除 `crossorigin`（避免无 CORS 头的上游 m3u8 被拦截）；
 *    - macOS Safari 等桌面端平时仍走 hls.js（保留广告过滤与分片缓存），触发 AirPlay 或进入无线投送时
 *      再平滑切换到原生 HLS。
 */

export interface AirPlayVideoElement extends HTMLVideoElement {
  webkitShowPlaybackTargetPicker?: () => void;
  webkitCurrentPlaybackTargetIsWireless?: boolean;
}

export interface WebKitPlaybackTargetAvailabilityEvent extends Event {
  readonly availability?: 'available' | 'not-available';
}

export interface AirPlayState {
  /** 当前浏览器/WebView 是否支持 WebKit AirPlay API */
  supported: boolean;
  /** 局域网内是否存在可用 AirPlay 设备（在事件到达前默认与 supported 一致） */
  available: boolean;
  /** 当前是否正通过 AirPlay 无线投送中 */
  wireless: boolean;
}

export const INITIAL_AIRPLAY_STATE: AirPlayState = {
  supported: false,
  available: false,
  wireless: false,
};

/**
 * 判断是否为 iOS / iPadOS（含 iPadOS 桌面模式 Safari：`MacIntel` + 多点触控）。
 */
export function isAppleMobilePlatform(
  nav: Pick<Navigator, 'userAgent' | 'platform' | 'maxTouchPoints'> | undefined =
    typeof navigator !== 'undefined' ? navigator : undefined
): boolean {
  if (!nav) return false;
  const ua = nav.userAgent || '';
  if (/iPhone|iPad|iPod/i.test(ua)) return true;
  // iPadOS 13+ Safari 默认桌面 UA：Macintosh + maxTouchPoints > 1
  const platform = nav.platform || '';
  return (platform === 'MacIntel' || /Macintosh/i.test(ua)) && (nav.maxTouchPoints ?? 0) > 1;
}

/** 浏览器是否支持 `<video>` 原生播放 HLS（AVFoundation） */
export function canPlayNativeHls(
  video: Pick<HTMLVideoElement, 'canPlayType'> | null | undefined
): boolean {
  if (!video || typeof video.canPlayType !== 'function') return false;
  return Boolean(
    video.canPlayType('application/vnd.apple.mpegurl') ||
      video.canPlayType('application/x-mpegURL')
  );
}

/**
 * 决定某次 HLS 播放是否应绕过 hls.js 直接交给 `<video>` 原生 HLS：
 * - 不支持 hls.js 但支持原生 HLS（如 iOS < 17.1 iPhone）：必须走原生；
 * - iOS / iPadOS 且支持原生 HLS：优先走原生，确保任意入口（按钮/原生全屏/控制中心）触发 AirPlay 均可用；
 * - 当前已处于 AirPlay 无线投送中且支持原生 HLS（如 macOS Safari）：走原生，避免向电视推送 blob:。
 */
export function shouldPreferNativeHls(params: {
  hlsJsSupported: boolean;
  nativeHlsSupported: boolean;
  appleMobile: boolean;
  wireless?: boolean;
}): boolean {
  if (!params.nativeHlsSupported) return false;
  if (!params.hlsJsSupported) return true;
  if (params.appleMobile) return true;
  if (params.wireless) return true;
  return false;
}

/** 当前环境与 video 元素是否支持 WebKit AirPlay 选设备弹窗 */
export function isAirPlaySupported(
  video?: AirPlayVideoElement | null,
  win: Record<string, unknown> | undefined =
    typeof window !== 'undefined' ? (window as unknown as Record<string, unknown>) : undefined
): boolean {
  if (!win || !('WebKitPlaybackTargetAvailabilityEvent' in win)) return false;
  if (video && typeof video.webkitShowPlaybackTargetPicker !== 'function') return false;
  return true;
}

/** 为 `<video>` 补齐 iOS / Safari 隔空播放所需属性，确保远程播放未被禁用 */
export function enableAirPlayAttributes(video: HTMLVideoElement | null | undefined): void {
  if (!video) return;
  try {
    video.setAttribute('x-webkit-airplay', 'allow');
    video.setAttribute('airplay', 'allow');
    video.removeAttribute('disableRemotePlayback');
    const airplayVideo = video as AirPlayVideoElement;
    if ('disableRemotePlayback' in airplayVideo) {
      airplayVideo.disableRemotePlayback = false;
    }
  } catch {
    /* 忽略只读属性环境 */
  }
}

/** 唤起系统原生 AirPlay 设备选择面板（需在用户点击手势内同步调用） */
export function showAirPlayPicker(video: HTMLVideoElement | null | undefined): boolean {
  const target = video as AirPlayVideoElement | null | undefined;
  if (!target || typeof target.webkitShowPlaybackTargetPicker !== 'function') return false;
  try {
    target.webkitShowPlaybackTargetPicker();
    return true;
  } catch {
    return false;
  }
}

/**
 * 监听 `<video>` 的 AirPlay 可用性与无线投送连接状态。
 * 返回清理函数，供组件卸载时解绑监听。
 */
export function subscribeAirPlayState(
  video: HTMLVideoElement,
  onChange: (state: AirPlayState) => void
): () => void {
  const target = video as AirPlayVideoElement;
  enableAirPlayAttributes(target);

  const supported = isAirPlaySupported(target);
  if (!supported) {
    onChange(INITIAL_AIRPLAY_STATE);
    return () => {};
  }

  let available = true;
  let wireless = Boolean(target.webkitCurrentPlaybackTargetIsWireless);

  const emit = () => {
    onChange({ supported: true, available, wireless });
  };

  const onAvailabilityChanged = (event: Event) => {
    const evt = event as WebKitPlaybackTargetAvailabilityEvent;
    const nextAvailable = evt.availability === 'available';
    if (nextAvailable !== available) {
      available = nextAvailable;
      emit();
    }
  };

  const onWirelessChanged = () => {
    const nextWireless = Boolean(target.webkitCurrentPlaybackTargetIsWireless);
    if (nextWireless !== wireless) {
      wireless = nextWireless;
      emit();
    }
  };

  emit();
  target.addEventListener('webkitplaybacktargetavailabilitychanged', onAvailabilityChanged);
  target.addEventListener('webkitcurrentplaybacktargetiswirelesschanged', onWirelessChanged);

  return () => {
    target.removeEventListener('webkitplaybacktargetavailabilitychanged', onAvailabilityChanged);
    target.removeEventListener('webkitcurrentplaybacktargetiswirelesschanged', onWirelessChanged);
  };
}
