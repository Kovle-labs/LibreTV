import { describe, expect, it, vi } from 'vitest';
import {
  canPlayNativeHls,
  enableAirPlayAttributes,
  isAirPlaySupported,
  isAppleMobilePlatform,
  shouldPreferNativeHls,
  showAirPlayPicker,
  subscribeAirPlayState,
  type AirPlayState,
  type AirPlayVideoElement,
} from './airplay';

describe('isAppleMobilePlatform', () => {
  it('识别 iPhone / iPad / iPod UA', () => {
    expect(
      isAppleMobilePlatform({
        userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15',
        platform: 'iPhone',
        maxTouchPoints: 5,
      })
    ).toBe(true);
    expect(
      isAppleMobilePlatform({
        userAgent: 'Mozilla/5.0 (iPad; CPU OS 16_6 like Mac OS X) AppleWebKit/605.1.15',
        platform: 'iPad',
        maxTouchPoints: 5,
      })
    ).toBe(true);
  });

  it('识别 iPadOS 桌面模式 Safari（MacIntel + 多点触控）', () => {
    expect(
      isAppleMobilePlatform({
        userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15',
        platform: 'MacIntel',
        maxTouchPoints: 5,
      })
    ).toBe(true);
  });

  it('不误判 macOS 桌面 Safari 与 Android Chrome', () => {
    expect(
      isAppleMobilePlatform({
        userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Safari/605.1.15',
        platform: 'MacIntel',
        maxTouchPoints: 0,
      })
    ).toBe(false);
    expect(
      isAppleMobilePlatform({
        userAgent: 'Mozilla/5.0 (Linux; Android 14; Pixel 8) Chrome/124.0.0.0 Mobile Safari/537.36',
        platform: 'Linux armv81',
        maxTouchPoints: 5,
      })
    ).toBe(false);
  });
});

describe('shouldPreferNativeHls', () => {
  it('iOS 移动端即便支持 ManagedMediaSource 也优先原生 HLS 以兼容 AirPlay', () => {
    expect(
      shouldPreferNativeHls({
        hlsJsSupported: true,
        nativeHlsSupported: true,
        appleMobile: true,
      })
    ).toBe(true);
  });

  it('不支持 hls.js 但支持原生 HLS（如旧版 iOS）时走原生 HLS', () => {
    expect(
      shouldPreferNativeHls({
        hlsJsSupported: false,
        nativeHlsSupported: true,
        appleMobile: false,
      })
    ).toBe(true);
  });

  it('macOS Safari 平时走 hls.js，进入 AirPlay 无线投送后切原生 HLS', () => {
    expect(
      shouldPreferNativeHls({
        hlsJsSupported: true,
        nativeHlsSupported: true,
        appleMobile: false,
        wireless: false,
      })
    ).toBe(false);
    expect(
      shouldPreferNativeHls({
        hlsJsSupported: true,
        nativeHlsSupported: true,
        appleMobile: false,
        wireless: true,
      })
    ).toBe(true);
  });

  it('不支持原生 HLS 的浏览器一律不走原生 HLS', () => {
    expect(
      shouldPreferNativeHls({
        hlsJsSupported: true,
        nativeHlsSupported: false,
        appleMobile: true,
        wireless: true,
      })
    ).toBe(false);
  });
});

describe('canPlayNativeHls', () => {
  it('根据 canPlayType 判定原生 HLS 支持', () => {
    expect(
      canPlayNativeHls({
        canPlayType: (type: string) => (type === 'application/vnd.apple.mpegurl' ? 'maybe' : ''),
      })
    ).toBe(true);
    expect(canPlayNativeHls({ canPlayType: () => '' })).toBe(false);
    expect(canPlayNativeHls(null)).toBe(false);
  });
});

describe('AirPlay 属性、弹窗与事件订阅', () => {
  function createMockVideo(withPicker = true) {
    const attrs = new Map<string, string>();
    const listeners = new Map<string, Set<EventListener>>();
    const picker = vi.fn();
    const video = {
      disableRemotePlayback: true,
      webkitCurrentPlaybackTargetIsWireless: false,
      webkitShowPlaybackTargetPicker: withPicker ? picker : undefined,
      setAttribute: (k: string, v: string) => attrs.set(k, v),
      removeAttribute: (k: string) => attrs.delete(k),
      getAttribute: (k: string) => attrs.get(k) ?? null,
      addEventListener: (type: string, fn: EventListener) => {
        if (!listeners.has(type)) listeners.set(type, new Set());
        listeners.get(type)!.add(fn);
      },
      removeEventListener: (type: string, fn: EventListener) => {
        listeners.get(type)?.delete(fn);
      },
      dispatch: (type: string, extra: Record<string, unknown> = {}) => {
        const evt = Object.assign(new Event(type), extra);
        listeners.get(type)?.forEach((fn) => fn(evt));
      },
    };
    return { video: video as unknown as AirPlayVideoElement & { dispatch: (t: string, e?: Record<string, unknown>) => void }, attrs, picker };
  }

  it('enableAirPlayAttributes 设置允许属性并解除 disableRemotePlayback', () => {
    const { video, attrs } = createMockVideo();
    attrs.set('disableRemotePlayback', '');
    enableAirPlayAttributes(video);
    expect(attrs.get('x-webkit-airplay')).toBe('allow');
    expect(attrs.get('airplay')).toBe('allow');
    expect(attrs.has('disableRemotePlayback')).toBe(false);
    expect(video.disableRemotePlayback).toBe(false);
  });

  it('isAirPlaySupported 与 showAirPlayPicker 正确检测并调用', () => {
    const { video, picker } = createMockVideo(true);
    expect(isAirPlaySupported(video, { WebKitPlaybackTargetAvailabilityEvent: function () {} })).toBe(true);
    expect(isAirPlaySupported(video, {})).toBe(false);
    expect(showAirPlayPicker(video)).toBe(true);
    expect(picker).toHaveBeenCalledTimes(1);

    const { video: noPicker } = createMockVideo(false);
    expect(isAirPlaySupported(noPicker, { WebKitPlaybackTargetAvailabilityEvent: function () {} })).toBe(false);
    expect(showAirPlayPicker(noPicker)).toBe(false);
  });

  it('subscribeAirPlayState 响应 availability 与 wireless 状态变化并在卸载时解绑', () => {
    const { video } = createMockVideo(true);
    const originalWindow = globalThis.window;
    const fakeWin = { WebKitPlaybackTargetAvailabilityEvent: function () {} };
    Object.defineProperty(globalThis, 'window', { value: fakeWin, configurable: true });

    const states: AirPlayState[] = [];
    const unsubscribe = subscribeAirPlayState(video, (s) => states.push(s));

    try {
      expect(states).toEqual([{ supported: true, available: true, wireless: false }]);

      video.dispatch('webkitplaybacktargetavailabilitychanged', { availability: 'not-available' });
      expect(states.at(-1)).toEqual({ supported: true, available: false, wireless: false });

      video.dispatch('webkitplaybacktargetavailabilitychanged', { availability: 'available' });
      video.webkitCurrentPlaybackTargetIsWireless = true;
      video.dispatch('webkitcurrentplaybacktargetiswirelesschanged');
      expect(states.at(-1)).toEqual({ supported: true, available: true, wireless: true });

      unsubscribe();
      const countAfterUnsub = states.length;
      video.webkitCurrentPlaybackTargetIsWireless = false;
      video.dispatch('webkitcurrentplaybacktargetiswirelesschanged');
      expect(states.length).toBe(countAfterUnsub);
    } finally {
      Object.defineProperty(globalThis, 'window', { value: originalWindow, configurable: true });
    }
  });
});
