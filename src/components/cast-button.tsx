'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { cn, formatTime } from '@/lib/utils';
import {
  buildDirectCastTarget,
  CastPrepareError,
  discoverCastDevices,
  getCastBackgroundNotice,
  getCastHealth,
  getCastPosition,
  getCastVolume,
  hasCastBridge,
  isPrivateLanUrl,
  isPublicHlsUrl,
  pauseCast,
  playCast,
  prepareCast,
  resumeCast,
  seekCast,
  setCastMute,
  setCastVolume,
  stopCast,
  withCastStartOffset,
  type CastDevice,
  type CastHealth,
  type CastPlayMode,
  type CastPlayResult,
  type CastPrepareResult,
} from '@/lib/cast-bridge';
import { Drawer } from './drawer';
import { Icon } from './icon';
import { Spinner } from './states';
import { useToast } from './toast';

type Phase = 'idle' | 'loading' | 'ready' | 'starting';

interface ActiveCast {
  deviceId: string;
  deviceName: string;
  supportsVolume: boolean;
  supportsAirplay: boolean;
  title: string;
  mode: 'relay' | 'direct';
  /** 新版原生壳返回的会话号；旧壳缺失时不调用 getCastHealth */
  sessionId?: string;
  format: 'ts' | 'mp4';
  baseCastUrl: string;
  contentType: string;
  protocolInfo: string;
  /** 本次起流对应的视频起始秒数（TS 流走服务端 -ss 跳转时用于叠加算出真实播放位置） */
  startOffset: number;
}

const MODE_STORAGE_KEY = 'libretv_cast_mode';
const PAN_SOURCE_STORAGE_KEY = 'libretv_cast_pan_source';

type PanCastSource = 'compat' | 'original';

function loadPreferredPanSource(): PanCastSource {
  if (typeof window === 'undefined') return 'original';
  try {
    const saved = window.localStorage.getItem(PAN_SOURCE_STORAGE_KEY);
    if (saved === 'compat' || saved === 'original') return saved;
  } catch {
    /* 忽略 */
  }
  return 'original';
}

function savePreferredPanSource(source: PanCastSource): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(PAN_SOURCE_STORAGE_KEY, source);
  } catch {
    /* 忽略 */
  }
}

function loadPreferredMode(): CastPlayMode {
  if (typeof window === 'undefined') return 'direct';
  try {
    const saved = window.localStorage.getItem(MODE_STORAGE_KEY);
    if (saved === 'direct' || saved === 'relay') return saved;
  } catch {
    /* 忽略 */
  }
  return 'direct';
}

function savePreferredMode(mode: CastPlayMode): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(MODE_STORAGE_KEY, mode);
  } catch {
    /* 忽略 */
  }
}

/**
 * 投屏入口：在 Android / iOS / 鸿蒙客户端注入 window.libretvCast 后显示。
 * 默认「电视直连」；支持发现 DLNA 电视、点播进度起投/回写与远程拖动、
 * 直播实时流投屏与遥控器换台、换集/换台自动续投、电视音量调节与模式一键切换。
 */
export function CastButton({
  url,
  title,
  isLive = false,
  variant = 'toolbar',
  disableRelay = false,
  directHeaders,
  directFilename,
  fallbackCastUrl,
  panSessionToken,
  sourceLoading = false,
  sourceError,
  onRetrySource,
  getCurrentTime,
  getDuration,
  onPrevChannel,
  onNextChannel,
  onCastStart,
  onSyncProgress,
  onCastStop,
  className,
}: {
  url: string;
  title: string;
  /** 直播模式：不限速转封装、隐藏进度条与快进退、遥控面板改为换台控制、支持局域网 IPTV 直投兜底 */
  isLive?: boolean;
  /** toolbar：带文字标签的顶栏按钮（点播页）；icon：纯图标紧凑按钮（直播信息条） */
  variant?: 'toolbar' | 'icon';
  /** 网盘 4K 个人直连模式：优先由手机局域网 LocalRelay 补 Header 直投（0 云流量） */
  disableRelay?: boolean;
  /** 网盘原画直链所需请求头（存在时由手机端 LocalRelay 局域网中继给电视，0 云流量） */
  directHeaders?: Record<string, string>;
  /** 网盘文件名（用于推断 MKV/MP4 MIME 与 DLNA protocolInfo） */
  directFilename?: string;
  /** 当手机端原生白名单拒绝网盘 CDN 直链时，自动回退经服务端 panSession 代理的上游地址 */
  fallbackCastUrl?: string;
  /** 短时网盘流会话 token（用于服务端受控代理投屏，绝不含 Cookie） */
  panSessionToken?: string;
  /** 当前剧集/网盘流是否正在加载（临时空 URL 期间不得终止投屏） */
  sourceLoading?: boolean;
  /** 当前剧集/网盘流明确加载失败时的原因（展示重试与返回本机入口） */
  sourceError?: string;
  /** 明确加载失败时触发重试拉取新地址 */
  onRetrySource?: () => void;
  /** 获取本机播放器当前秒数：起投时从该位置开始 */
  getCurrentTime?: () => number;
  /** 获取本机播放器总时长：TS 转封装流无总时长时兜底展示与拖动上限 */
  getDuration?: () => number;
  /** 直播遥控面板上一台/下一台回调 */
  onPrevChannel?: () => void;
  onNextChannel?: () => void;
  /** 投屏真正开始播放后回调：父级用来暂停本机播放器 */
  onCastStart?: () => void;
  /** 定时把电视进度同步回手机（写入历史与续播进度） */
  onSyncProgress?: (position: number, duration: number) => void;
  /** 停止投屏后把电视最后位置及已知总时长交回手机播放器 */
  onCastStop?: (lastPosition: number, lastDuration?: number) => void;
  className?: string;
}) {
  const { toast } = useToast();
  const [supported, setSupported] = useState(false);
  const [open, setOpen] = useState(false);
  const [phase, setPhase] = useState<Phase>('idle');
  const [devices, setDevices] = useState<CastDevice[]>([]);
  const [startingId, setStartingId] = useState('');
  const [error, setError] = useState('');
  const [active, setActive] = useState<ActiveCast | null>(null);
  const [preferredMode, setPreferredMode] = useState<CastPlayMode>('direct');
  const [panSource, setPanSource] = useState<PanCastSource>('original');
  /** 是否具备「原画直投 vs 电视兼容(TS)」双模式切换条件（网盘个人账号同时有直链与云端会话） */
  const hasPanDualSource = Boolean(disableRelay && panSessionToken && fallbackCastUrl);
  /** 当前是否走原画直投（手机局域网中转）；否则走云端 HLS 转 MPEG-TS 兼容模式 */
  const useDirectPan = Boolean(disableRelay && (!hasPanDualSource || panSource === 'original'));

  // 远程控制状态
  const [tvPosition, setTvPosition] = useState(0);
  const [tvDuration, setTvDuration] = useState(0);
  const [tvPaused, setTvPaused] = useState(false);
  const [seeking, setSeeking] = useState(false);
  const [dragPos, setDragPos] = useState<number | null>(null);
  const [volume, setVolume] = useState<number | null>(null);
  const [muted, setMuted] = useState(false);
  const [volumeSupported, setVolumeSupported] = useState(true);
  const [switchingMode, setSwitchingMode] = useState(false);
  const [castHealth, setCastHealth] = useState<CastHealth | null>(null);

  const activeRef = useRef<ActiveCast | null>(null);
  const tvPositionRef = useRef(0);
  const tvDurationRef = useRef(0);
  const dragPosRef = useRef<number | null>(null);
  const seekingRef = useRef(false);
  const urlRef = useRef(url);
  urlRef.current = url;
  const sourceLoadingRef = useRef(sourceLoading);
  sourceLoadingRef.current = sourceLoading;
  const sourceErrorRef = useRef(sourceError);
  sourceErrorRef.current = sourceError;
  const discoverSeqRef = useRef(0);
  const playSeqRef = useRef(0);
  const prepareAbortRef = useRef<AbortController | null>(null);
  const volumeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pauseGuardUntilRef = useRef(0);
  const onCastStartRef = useRef(onCastStart);
  const onSyncProgressRef = useRef(onSyncProgress);
  const onCastStopRef = useRef(onCastStop);
  const getCurrentTimeRef = useRef(getCurrentTime);
  const getDurationRef = useRef(getDuration);
  onCastStartRef.current = onCastStart;
  onSyncProgressRef.current = onSyncProgress;
  onCastStopRef.current = onCastStop;
  getCurrentTimeRef.current = getCurrentTime;
  getDurationRef.current = getDuration;

  const setSeekingState = useCallback((next: boolean) => {
    seekingRef.current = next;
    setSeeking(next);
  }, []);

  const setActiveCast = (next: ActiveCast | null) => {
    activeRef.current = next;
    setActive(next);
  };

  useEffect(() => {
    setSupported(hasCastBridge());
    setPreferredMode(loadPreferredMode());
    setPanSource(loadPreferredPanSource());
  }, []);

  // 卸载时：取消未完成的 prepare、递增序号让在途 play 完成后自动 stop、并停止已生效的投屏
  useEffect(() => {
    return () => {
      discoverSeqRef.current += 1;
      playSeqRef.current += 1;
      prepareAbortRef.current?.abort();
      prepareAbortRef.current = null;
      if (volumeTimerRef.current) clearTimeout(volumeTimerRef.current);
      if (activeRef.current) {
        void stopCast(activeRef.current.sessionId).catch(() => {});
      }
    };
  }, []);

  const resolveCastTarget = useCallback(
    async (
      targetUrl: string,
      targetTitle: string,
      signal: AbortSignal,
      deviceSupportsAirplay = false,
      mode: CastPlayMode = 'direct'
    ): Promise<CastPrepareResult> => {
      if (useDirectPan) {
        const lowerName = (directFilename || targetUrl).toLowerCase();
        // 电视支持 AirPlay 1（原生支持 HLS）且有夸克 HLS 源时：
        // 无论原画是 MKV 还是高码率 MP4，均走手机本地 HLS 中继 → AirPlay 1
        // （0 云服务器流量，随网页画质自由选 4K/2K/1080P，兼容老电视解码能力）
        if (deviceSupportsAirplay && fallbackCastUrl) {
          return {
            castUrl: fallbackCastUrl,
            format: 'mp4',
            contentType: 'application/vnd.apple.mpegurl',
            protocolInfo: 'http-get:*:application/vnd.apple.mpegurl:*',
            expiresAt: Date.now() + 2 * 60 * 60 * 1000,
          };
        }
        const panContentType = lowerName.endsWith('.mkv')
          ? 'video/x-matroska'
          : lowerName.endsWith('.ts') || lowerName.endsWith('.m2ts')
            ? 'video/mp2t'
            : lowerName.includes('.m3u8')
              ? 'application/vnd.apple.mpegurl'
              : 'video/mp4';
        return {
          castUrl: targetUrl,
          format: 'mp4',
          contentType: panContentType,
          protocolInfo: `http-get:*:${panContentType}:*`,
          expiresAt: Date.now() + 2 * 60 * 60 * 1000,
        };
      }
      // 手机中转模式 + 采集站公网 HLS 点播：由手机 LocalRelay 直接在国内拉 .m3u8 分片拼成连续 MPEG-TS 推 DLNA
      // （不走 AirPlay，100% 兼容康佳等老电视；0 云服务器流量，彻底绕过海外服务器晚高峰限速）
      if (!isLive && mode === 'relay' && isPublicHlsUrl(targetUrl)) {
        return {
          castUrl: targetUrl,
          format: 'ts',
          contentType: 'video/mpeg',
          protocolInfo: 'http-get:*:video/mpeg:*',
          expiresAt: Date.now() + 2 * 60 * 60 * 1000,
        };
      }
      const upstreamUrl = disableRelay && fallbackCastUrl ? fallbackCastUrl : targetUrl;
      try {
        return await prepareCast(upstreamUrl, targetTitle, signal, {
          live: isLive,
          panSession: panSessionToken,
        });
      } catch (err) {
        // 公网服务器未开 LIVE_ALLOW_PRIVATE 时会拒绝局域网 IPTV 地址（400/403），
        // 此时手机与电视处于同一局域网，自动回退为直投原始局域网地址
        if (
          isLive &&
          err instanceof CastPrepareError &&
          (err.status === 400 || err.status === 403) &&
          isPrivateLanUrl(upstreamUrl)
        ) {
          return buildDirectCastTarget(upstreamUrl);
        }
        throw err;
      }
    },
    [useDirectPan, disableRelay, fallbackCastUrl, directFilename, isLive, panSessionToken]
  );

  /**
   * 执行投屏播放；若网盘直链被客户端原生白名单拦截（如旧版 Android App 或新 CDN 域名），
   * 自动回退为经服务端 panSession 签名签发的 /api/cast/stream?token=... 地址，保证无缝投屏。
   */
  const playWithPanFallback = useCallback(
    async (params: {
      deviceId: string;
      prepared: CastPrepareResult;
      targetTitle: string;
      mode: CastPlayMode;
      headers?: Record<string, string>;
      startSec: number;
      signal: AbortSignal;
    }): Promise<{
      prepared: CastPrepareResult;
      result: CastPlayResult;
      startOffset: number;
      usedFallback: boolean;
    }> => {
      const startOffset =
        !isLive && !useDirectPan && params.prepared.format === 'ts' && params.startSec >= 5
          ? params.startSec
          : 0;
      const isLocalPublicHlsTs =
        !isLive &&
        !useDirectPan &&
        params.prepared.format === 'ts' &&
        isPublicHlsUrl(params.prepared.castUrl);
      const playUrl =
        startOffset > 0 && !isLocalPublicHlsTs
          ? withCastStartOffset(params.prepared.castUrl, startOffset)
          : params.prepared.castUrl;
      try {
        const result = await playCast({
          deviceId: params.deviceId,
          url: playUrl,
          title: params.targetTitle,
          contentType: params.prepared.contentType,
          protocolInfo: params.prepared.protocolInfo,
          mode: params.mode,
          headers: params.headers,
          ...(isLocalPublicHlsTs && startOffset > 0 ? { seconds: startOffset } : {}),
        });
        return { prepared: params.prepared, result, startOffset, usedFallback: false };
      } catch (err) {
        const rejectedByBridge =
          err instanceof Error && /无效的投屏地址/.test(err.message);
        const canPanFallback = Boolean(useDirectPan && panSessionToken && (fallbackCastUrl || url));
        if (!rejectedByBridge || (!canPanFallback && !isLocalPublicHlsTs)) {
          throw err;
        }
        const fallbackUrl = canPanFallback ? (fallbackCastUrl || url) : params.prepared.castUrl;
        const cloudPrepared = await prepareCast(fallbackUrl, params.targetTitle, params.signal, {
          live: isLive,
          panSession: canPanFallback ? panSessionToken : undefined,
        });
        const fallbackStart =
          !isLive && cloudPrepared.format === 'ts' && params.startSec >= 5 ? params.startSec : 0;
        const fallbackPlayUrl =
          fallbackStart > 0
            ? withCastStartOffset(cloudPrepared.castUrl, fallbackStart)
            : cloudPrepared.castUrl;
        const result = await playCast({
          deviceId: params.deviceId,
          url: fallbackPlayUrl,
          title: params.targetTitle,
          contentType: cloudPrepared.contentType,
          protocolInfo: cloudPrepared.protocolInfo,
          mode: preferredMode,
        });
        return { prepared: cloudPrepared, result, startOffset: fallbackStart, usedFallback: true };
      }
    },
    [useDirectPan, fallbackCastUrl, isLive, panSessionToken, preferredMode, url]
  );

  const castSwitchToUrl = useCallback(
    (targetUrl: string, targetTitle: string) => {
      const currentActive = activeRef.current;
      if (!currentActive || !targetUrl) return;
      const seq = ++playSeqRef.current;
      prepareAbortRef.current?.abort();
      const abort = new AbortController();
      prepareAbortRef.current = abort;
      setSeekingState(true);
      setError('');
      setTvPosition(0);
      tvPositionRef.current = 0;
      setTvDuration(0);
      tvDurationRef.current = 0;
      setDragPos(null);
      dragPosRef.current = null;

      void (async () => {
        try {
          const hasPanHeaders = Boolean(
            useDirectPan && directHeaders && Object.keys(directHeaders).length > 0
          );
          const nextMode: CastPlayMode = hasPanHeaders ? 'relay' : currentActive.mode;
          const prepared = await resolveCastTarget(
            targetUrl,
            targetTitle,
            abort.signal,
            currentActive.supportsAirplay,
            nextMode
          );
          if (seq !== playSeqRef.current) return;
          const played = await playWithPanFallback({
            deviceId: currentActive.deviceId,
            prepared,
            targetTitle,
            mode: nextMode,
            headers: hasPanHeaders ? directHeaders : undefined,
            startSec: 0,
            signal: abort.signal,
          });
          if (seq !== playSeqRef.current) {
            void stopCast(played.result.sessionId).catch(() => {});
            return;
          }
          setActiveCast({
            ...currentActive,
            title: targetTitle,
            mode: played.result.mode,
            sessionId: played.result.sessionId,
            format: played.prepared.format,
            baseCastUrl: played.prepared.castUrl,
            contentType: played.prepared.contentType,
            protocolInfo: played.prepared.protocolInfo,
            startOffset: 0,
          });
          setTvPaused(false);
          onCastStartRef.current?.();
          toast(`已切到电视播放「${targetTitle}」`, 'success');
        } catch (err) {
          if (seq !== playSeqRef.current) return;
          if (err instanceof Error && err.name === 'AbortError') return;
          setError(
            err instanceof Error
              ? err.message
              : isLive
                ? '换台投屏失败，请重试'
                : '切集投屏失败，请重试'
          );
        } finally {
          if (seq === playSeqRef.current) setSeekingState(false);
          if (prepareAbortRef.current === abort) prepareAbortRef.current = null;
        }
      })();
    },
    [
      isLive,
      useDirectPan,
      directHeaders,
      resolveCastTarget,
      playWithPanFallback,
      setSeekingState,
      toast,
    ]
  );

  // 换集 / 换台 / 换源：若正在投屏，自动把新一集/新频道无缝续投到同一台电视（无需用户重新搜设备）。
  // 挂载和切集加载期间（例如网盘 panPlayQuery 换流）url 可能临时为空：绝不因此退出投屏。
  const prevUrlRef = useRef(url);
  useEffect(() => {
    if (prevUrlRef.current === url) return;
    prevUrlRef.current = url;
    discoverSeqRef.current += 1;
    prepareAbortRef.current?.abort();
    prepareAbortRef.current = null;

    const currentActive = activeRef.current;
    if (!currentActive) {
      playSeqRef.current += 1;
      setOpen(false);
      setPhase('idle');
      setDevices([]);
      setStartingId('');
      setError('');
      setTvPosition(0);
      tvPositionRef.current = 0;
      setTvDuration(0);
      tvDurationRef.current = 0;
      setTvPaused(false);
      setDragPos(null);
      dragPosRef.current = null;
      return;
    }

    if (!url) {
      // 切集/挂载过渡中临时空 URL：保留投屏会话，避免误停电视；等待新地址或展示明确失败
      playSeqRef.current += 1;
      setTvPosition(0);
      tvPositionRef.current = 0;
      setTvDuration(0);
      tvDurationRef.current = 0;
      setDragPos(null);
      dragPosRef.current = null;
      if (sourceErrorRef.current && !sourceLoadingRef.current) {
        setSeekingState(false);
        setError(sourceErrorRef.current);
      } else {
        setSeekingState(true);
        setError('');
      }
      return;
    }

    castSwitchToUrl(url, title);
  }, [url, title, castSwitchToUrl, setSeekingState]);

  // 投屏中等待新集地址时同步网盘/详情加载状态与明确失败错误
  useEffect(() => {
    if (!activeRef.current || url) return;
    if (sourceLoading) {
      setSeekingState(true);
      setError('');
    } else if (sourceError) {
      setSeekingState(false);
      setError(sourceError);
    } else {
      setSeekingState(false);
    }
  }, [sourceLoading, sourceError, url, setSeekingState]);

  // 投屏期间每 2.5 秒轮询电视状态（点播同时把进度同步回手机观看记录）
  useEffect(() => {
    if (!active) return;
    let cancelled = false;

    const poll = async () => {
      try {
        if (cancelled || !activeRef.current || seekingRef.current || !urlRef.current) return;
        const info = await getCastPosition();
        if (cancelled || !activeRef.current || seekingRef.current || !urlRef.current) return;
        if (!isLive) {
          const cur = activeRef.current;
          const knownDuration = Math.max(
            info.duration > 0 ? info.duration : 0,
            tvDurationRef.current,
            getDurationRef.current?.() ?? 0
          );
          const rawPos = cur.format === 'ts' ? cur.startOffset + info.position : info.position;
          const clampedPos = knownDuration > 0 ? Math.min(rawPos, knownDuration) : rawPos;
          if (knownDuration > 0) {
            tvDurationRef.current = knownDuration;
            setTvDuration(knownDuration);
          }
          if (info.position > 0 || cur.startOffset > 0) {
            setTvPosition(clampedPos);
            tvPositionRef.current = clampedPos;
            if (knownDuration > 0 && clampedPos > 0) {
              onSyncProgressRef.current?.(clampedPos, knownDuration);
            }
          }
        }
        const upperState = info.state.toUpperCase();
        if (Date.now() >= pauseGuardUntilRef.current) {
          if (upperState === 'PAUSED_PLAYBACK') {
            setTvPaused(true);
          } else if (upperState === 'PLAYING') {
            setTvPaused(false);
          }
        }
      } catch {
        /* 单次轮询失败忽略，避免电视短暂忙时中断界面 */
      }
    };

    const timer = setInterval(() => {
      void poll();
    }, 2500);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [active, isLive]);

  // 仅当原生返回 sessionId 时轮询原生健康快照（旧壳零调用）；后台状态与电视播放状态分离
  useEffect(() => {
    const sid = active?.sessionId;
    if (!sid) {
      setCastHealth(null);
      return;
    }
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let inFlight = false;

    const scheduleNext = () => {
      if (cancelled || activeRef.current?.sessionId !== sid) return;
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        void refreshHealth();
      }, 2500);
    };

    const refreshHealth = async () => {
      if (cancelled || inFlight || activeRef.current?.sessionId !== sid) return;
      inFlight = true;
      try {
        const snapshot = await getCastHealth(sid);
        if (!cancelled && activeRef.current?.sessionId === sid) {
          setCastHealth(snapshot);
        }
      } catch {
        // 后台保活快照读取失败不影响电视播放状态
      } finally {
        inFlight = false;
        scheduleNext();
      }
    };

    const handleVisibility = () => {
      if (typeof document !== 'undefined' && !document.hidden) {
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
        void refreshHealth();
      }
    };

    setCastHealth(null);
    void refreshHealth();
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', handleVisibility);
    }
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', handleVisibility);
      }
    };
  }, [active?.sessionId]);

  // 打开「正在投屏」抽屉时同步一次电视音量
  useEffect(() => {
    if (!open || !active) return;
    if (!active.supportsVolume) {
      setVolumeSupported(false);
      return;
    }
    let cancelled = false;
    setVolumeSupported(true);
    void getCastVolume()
      .then((res) => {
        if (cancelled) return;
        setVolume(res.volume);
        setMuted(res.muted);
      })
      .catch(() => {
        if (cancelled) return;
        setVolumeSupported(false);
      });
    return () => {
      cancelled = true;
    };
  }, [open, active]);

  const startDiscover = useCallback(async () => {
    const seq = ++discoverSeqRef.current;
    setPhase('loading');
    setError('');
    setDevices([]);
    setStartingId('');
    try {
      const list = await discoverCastDevices();
      if (seq !== discoverSeqRef.current) return;
      setDevices(list);
      setPhase('ready');
      if (list.length === 0) {
        setError('未发现支持 DLNA 的电视。请确认手机与电视连接同一 Wi-Fi，且电视已开启 DLNA / 多屏互动。');
      }
    } catch (err) {
      if (seq !== discoverSeqRef.current) return;
      setPhase('idle');
      setError(err instanceof Error ? err.message : '搜索电视失败，请重试');
    }
  }, []);

  const handleOpen = () => {
    setOpen(true);
    if (activeRef.current) {
      if (!urlRef.current && sourceErrorRef.current && !sourceLoadingRef.current) {
        setError(sourceErrorRef.current);
      }
      return;
    }
    setError('');
    // 正在连接电视（play 在途）时只展示进行中状态，不重新搜索，避免旧请求完成后强制投屏
    if (phase === 'starting') return;
    void startDiscover();
  };

  const handleClose = () => {
    setOpen(false);
    if (phase === 'loading') {
      discoverSeqRef.current += 1;
      setPhase('idle');
    }
  };

  const handleSelectMode = (next: CastPlayMode) => {
    if (useDirectPan && next === 'direct') {
      toast('原画直投需要手机中转补充夸克请求头', 'info');
      return;
    }
    setPreferredMode(next);
    savePreferredMode(next);
  };

  const handleSelectPanSource = (next: PanCastSource) => {
    setPanSource(next);
    savePreferredPanSource(next);
  };

  const handleCast = useCallback(
    async (device: CastDevice) => {
      const seq = ++playSeqRef.current;
      prepareAbortRef.current?.abort();
      const abort = new AbortController();
      prepareAbortRef.current = abort;
      setPhase('starting');
      setStartingId(device.id);
      setError('');
      try {
        const currentSec = isLive ? 0 : Math.max(0, Math.floor(getCurrentTimeRef.current?.() ?? 0));
        const durationSec = isLive ? 0 : Math.max(0, Math.floor(getDurationRef.current?.() ?? 0));

        // 原画直投模式携带夸克请求头由手机端 LocalRelay 局域网中继（0 云流量）；
        // 兼容模式与采集站点播均走 DLNA（手机中转对公网 .m3u8 走本地拼流 0 云流量，电视直连走云端）
        const hasPanHeaders = Boolean(useDirectPan && directHeaders && Object.keys(directHeaders).length > 0);
        const effectiveMode: CastPlayMode = hasPanHeaders ? 'relay' : preferredMode;
        const prepared = await resolveCastTarget(
          url,
          title,
          abort.signal,
          Boolean(device.supportsAirplay),
          effectiveMode
        );
        if (seq !== playSeqRef.current) return;

        const played = await playWithPanFallback({
          deviceId: device.id,
          prepared,
          targetTitle: title,
          mode: effectiveMode,
          headers: hasPanHeaders ? directHeaders : undefined,
          startSec: currentSec,
          signal: abort.signal,
        });
        // playCast 期间用户已换集/换台/卸载/取消：原生可能已开始投屏，主动补发一次 stop
        if (seq !== playSeqRef.current) {
          void stopCast(played.result.sessionId).catch(() => {});
          return;
        }
        // 点播 MP4 直链：起播后尝试用 DLNA Seek 跳到手机当前进度
        if (!isLive && played.prepared.format === 'mp4' && currentSec >= 5) {
          void seekCast(currentSec).catch(() => {});
        }
        const initialPos = !isLive && currentSec >= 5 ? currentSec : 0;
        setTvPosition(initialPos);
        tvPositionRef.current = initialPos;
        if (durationSec > 0) {
          tvDurationRef.current = durationSec;
          setTvDuration(durationSec);
        }
        setTvPaused(false);
        // 保持抽屉打开并直接切到遥控面板，方便用户顺手调音量或换台/进度
        setActiveCast({
          deviceId: device.id,
          deviceName: device.name,
          supportsVolume: device.supportsVolume !== false,
          supportsAirplay: Boolean(device.supportsAirplay),
          title,
          mode: played.result.mode,
          sessionId: played.result.sessionId,
          format: played.prepared.format,
          baseCastUrl: played.prepared.castUrl,
          contentType: played.prepared.contentType,
          protocolInfo: played.prepared.protocolInfo,
          startOffset: played.startOffset,
        });
        setPhase('idle');
        setDevices([]);
        setStartingId('');
        onCastStartRef.current?.();
        toast(`已投屏到「${device.name}」`, 'success');
      } catch (err) {
        if (seq !== playSeqRef.current) return;
        setPhase('ready');
        setStartingId('');
        if (err instanceof Error && err.name === 'AbortError') return;
        setError(err instanceof Error ? err.message : '投屏失败，请重试');
      } finally {
        if (prepareAbortRef.current === abort) {
          prepareAbortRef.current = null;
        }
      }
    },
    [url, title, isLive, preferredMode, useDirectPan, directHeaders, resolveCastTarget, playWithPanFallback, toast]
  );

  const handleTogglePause = useCallback(async () => {
    if (!activeRef.current) return;
    setError('');
    pauseGuardUntilRef.current = Date.now() + 3000;
    try {
      if (tvPaused) {
        await resumeCast();
        setTvPaused(false);
      } else {
        await pauseCast();
        setTvPaused(true);
      }
    } catch (err) {
      pauseGuardUntilRef.current = 0;
      setError(err instanceof Error ? err.message : '控制播放失败');
    }
  }, [tvPaused]);

  const handleSeekTo = useCallback(
    async (targetSeconds: number) => {
      const cur = activeRef.current;
      if (!cur || seeking) return;
      const clamped = Math.max(
        0,
        tvDuration > 0 ? Math.min(Math.floor(targetSeconds), Math.floor(tvDuration)) : Math.floor(targetSeconds)
      );
      setSeekingState(true);
      setError('');
      try {
        if (cur.format === 'mp4') {
          await seekCast(clamped);
          setTvPosition(clamped);
          tvPositionRef.current = clamped;
        } else {
          // HLS 转封装流不支持电视原生 Range Seek：本地拼流走 seconds 参数跳过前段，云端流走 ?start=
          const isLocalHls = isPublicHlsUrl(cur.baseCastUrl);
          const nextUrl = isLocalHls
            ? cur.baseCastUrl
            : withCastStartOffset(cur.baseCastUrl, clamped);
          const result = await playCast({
            deviceId: cur.deviceId,
            url: nextUrl,
            title: cur.title,
            contentType: cur.contentType,
            protocolInfo: cur.protocolInfo,
            mode: cur.mode,
            ...(isLocalHls && clamped > 0 ? { seconds: clamped } : {}),
          });
          setActiveCast({
            ...cur,
            mode: result.mode,
            sessionId: result.sessionId,
            startOffset: clamped,
          });
          setTvPosition(clamped);
          tvPositionRef.current = clamped;
          setTvPaused(false);
        }
        if (tvDuration > 0) {
          onSyncProgressRef.current?.(clamped, tvDuration);
        }
      } catch (err) {
        setError(err instanceof Error ? err.message : '调整进度失败，请重试');
      } finally {
        setSeekingState(false);
        setDragPos(null);
        dragPosRef.current = null;
      }
    },
    [seeking, tvDuration, setSeekingState]
  );

  const commitDragSeek = useCallback(() => {
    const target = dragPosRef.current;
    if (target === null) return;
    dragPosRef.current = null;
    void handleSeekTo(target);
  }, [handleSeekTo]);

  const handleSwitchMode = useCallback(async () => {
    const cur = activeRef.current;
    if (!cur || switchingMode) return;
    const targetMode: CastPlayMode = cur.mode === 'relay' ? 'direct' : 'relay';
    setSwitchingMode(true);
    setError('');
    try {
      const resumeAt = isLive ? 0 : Math.max(0, Math.floor(tvPositionRef.current));
      let nextBaseUrl = cur.baseCastUrl;
      let nextFormat = cur.format;
      let nextContentType = cur.contentType;
      let nextProtocolInfo = cur.protocolInfo;
      let result: CastPlayResult;

      if (targetMode === 'relay' && !isLive && !useDirectPan && isPublicHlsUrl(url)) {
        // 切到手机中转：公网 .m3u8 优先走本地 HLS→TS 拼流（0 云流量）；旧壳不支持时回退当前云端流
        try {
          result = await playCast({
            deviceId: cur.deviceId,
            url,
            title: cur.title,
            contentType: 'video/mpeg',
            protocolInfo: 'http-get:*:video/mpeg:*',
            mode: 'relay',
            ...(resumeAt > 0 ? { seconds: resumeAt } : {}),
          });
          nextBaseUrl = url;
          nextFormat = 'ts';
          nextContentType = 'video/mpeg';
          nextProtocolInfo = 'http-get:*:video/mpeg:*';
        } catch (err) {
          if (!(err instanceof Error) || !/无效的投屏地址/.test(err.message)) {
            throw err;
          }
          const fallbackUrl =
            cur.format === 'ts' && resumeAt > 0
              ? withCastStartOffset(cur.baseCastUrl, resumeAt)
              : cur.baseCastUrl;
          result = await playCast({
            deviceId: cur.deviceId,
            url: fallbackUrl,
            title: cur.title,
            contentType: cur.contentType,
            protocolInfo: cur.protocolInfo,
            mode: 'relay',
          });
        }
      } else {
        // 从本地 .m3u8 中转切回电视直连时，需要先向云端签发 /api/cast/stream?token=...
        if (targetMode === 'direct' && isPublicHlsUrl(cur.baseCastUrl)) {
          const cloudPrepared = await prepareCast(cur.baseCastUrl, cur.title, undefined, {
            live: isLive,
            panSession: panSessionToken,
          });
          nextBaseUrl = cloudPrepared.castUrl;
          nextFormat = cloudPrepared.format;
          nextContentType = cloudPrepared.contentType;
          nextProtocolInfo = cloudPrepared.protocolInfo;
        }
        const nextUrl =
          !isLive && nextFormat === 'ts' && resumeAt > 0
            ? withCastStartOffset(nextBaseUrl, resumeAt)
            : nextBaseUrl;
        result = await playCast({
          deviceId: cur.deviceId,
          url: nextUrl,
          title: cur.title,
          contentType: nextContentType,
          protocolInfo: nextProtocolInfo,
          mode: targetMode,
        });
      }
      if (!isLive && nextFormat === 'mp4' && resumeAt > 0) {
        void seekCast(resumeAt).catch(() => {});
      }
      setPreferredMode(targetMode);
      savePreferredMode(targetMode);
      setActiveCast({
        ...cur,
        mode: result.mode,
        sessionId: result.sessionId,
        format: nextFormat,
        baseCastUrl: nextBaseUrl,
        contentType: nextContentType,
        protocolInfo: nextProtocolInfo,
        startOffset: !isLive && nextFormat === 'ts' ? resumeAt : 0,
      });
      setTvPaused(false);
      toast(
        result.mode === 'direct' ? '已切换为电视直连' : '已切换为手机中转',
        'success'
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : '切换传输模式失败');
    } finally {
      setSwitchingMode(false);
    }
  }, [isLive, panSessionToken, switchingMode, toast, url, useDirectPan]);

  const commitVolume = useCallback((nextVol: number) => {
    const clamped = Math.max(0, Math.min(100, Math.round(nextVol)));
    setVolume(clamped);
    if (volumeTimerRef.current) clearTimeout(volumeTimerRef.current);
    volumeTimerRef.current = setTimeout(() => {
      void setCastVolume(clamped).catch((err) => {
        setError(err instanceof Error ? err.message : '调节音量失败');
      });
    }, 100);
  }, []);

  const handleToggleMute = useCallback(async () => {
    const next = !muted;
    setMuted(next);
    try {
      await setCastMute(next);
    } catch (err) {
      setMuted(!next);
      setError(err instanceof Error ? err.message : '静音操作失败');
    }
  }, [muted]);

  const handleStop = useCallback(async () => {
    if (!activeRef.current) return;
    const lastPos = tvPositionRef.current;
    const lastDur = Math.max(tvDurationRef.current, getDurationRef.current?.() ?? 0);
    playSeqRef.current += 1;
    discoverSeqRef.current += 1;
    prepareAbortRef.current?.abort();
    prepareAbortRef.current = null;
    try {
      await stopCast(activeRef.current.sessionId);
    } catch {
      /* 原生调用失败也要清理界面状态，避免卡在「投屏中」 */
    }
    setActiveCast(null);
    setCastHealth(null);
    setSeekingState(false);
    setOpen(false);
    setPhase('idle');
    setDevices([]);
    setStartingId('');
    setError('');
    setTvDuration(0);
    tvDurationRef.current = 0;
    setDragPos(null);
    dragPosRef.current = null;
    onCastStopRef.current?.(isLive ? 0 : lastPos, isLive ? 0 : lastDur);
    toast('已停止投屏', 'info');
  }, [isLive, setSeekingState, toast]);

  if (!supported || (!url && !active)) return null;

  const displayedPos = dragPos !== null ? dragPos : tvPosition;
  const sliderMax = Math.max(tvDuration, displayedPos, 1);
  const triggerLabel = active ? `正在投屏到 ${active.deviceName}` : '投屏到电视';
  const bgNotice = active?.sessionId ? getCastBackgroundNotice(castHealth) : null;

  return (
    <>
      {variant === 'icon' ? (
        <button
          type="button"
          className={cn(
            'relative rounded-md p-2 transition-colors',
            active
              ? 'text-accent bg-accent/10'
              : 'text-muted hover:text-accent hover:bg-hover',
            className
          )}
          onClick={handleOpen}
          title={triggerLabel}
          aria-label={triggerLabel}
        >
          <Icon name="cast" className="w-4 h-4" />
          {active && (
            <span className="absolute top-1.5 right-1.5 h-1.5 w-1.5 rounded-full bg-accent animate-pulse" />
          )}
        </button>
      ) : (
        <button
          type="button"
          className={cn(
            'btn-ghost btn-sm relative',
            active && 'border-accent/50 bg-accent/10 text-accent',
            className
          )}
          onClick={handleOpen}
          title={triggerLabel}
          aria-label={triggerLabel}
        >
          <span className="relative flex items-center justify-center">
            <Icon name="cast" className={cn('w-4 h-4', active && 'text-accent')} />
            {active && (
              <span className="absolute -top-0.5 -right-0.5 h-2 w-2 rounded-full bg-accent animate-pulse" />
            )}
          </span>
          <span className="hidden sm:inline">{active ? '遥控' : '投屏'}</span>
          <span className="sr-only sm:hidden">{active ? '投屏遥控' : '投屏'}</span>
        </button>
      )}

      <Drawer
        open={open}
        onClose={handleClose}
        title={active ? (isLive ? '直播投屏遥控' : '投屏遥控') : (isLive ? '投屏直播到电视' : '投屏到电视')}
        mobileSheet
      >
        {active ? (
          <div className="space-y-4 animate-cast-fade-in">
            {sourceLoading && !url && (
              <div className="flex items-center gap-2 rounded-lg border border-info/40 bg-info/10 px-3 py-2 text-xs text-info">
                <Spinner size="sm" />
                <span>正在获取新剧集播放地址，投屏会话保持中…</span>
              </div>
            )}

            {error && (
              <div className="rounded-lg border border-danger/40 bg-danger/10 px-3 py-2.5 text-xs leading-relaxed text-danger space-y-2">
                <p>{error}</p>
                <div className="flex items-center gap-2">
                  {(url || onRetrySource) && (
                    <button
                      type="button"
                      disabled={seeking}
                      className="btn-ghost btn-sm !h-7 !px-2.5 text-xs !border-danger/40 !text-danger hover:!bg-danger/15"
                      onClick={() => {
                        setError('');
                        if (!url && onRetrySource) {
                          setSeekingState(true);
                          onRetrySource();
                        } else if (url) {
                          castSwitchToUrl(url, title);
                        }
                      }}
                    >
                      重试
                    </button>
                  )}
                  <button
                    type="button"
                    className="btn-ghost btn-sm !h-7 !px-2.5 text-xs"
                    onClick={() => {
                      void handleStop();
                    }}
                  >
                    返回本机
                  </button>
                </div>
              </div>
            )}

            {bgNotice && (
              <div
                className={cn(
                  'rounded-lg border px-3 py-2 text-xs leading-relaxed',
                  bgNotice.tone === 'warning'
                    ? 'border-warning/40 bg-warning/10 text-warning'
                    : 'border-info/40 bg-info/10 text-info'
                )}
              >
                {bgNotice.text}
              </div>
            )}

            {/* 顶部设备卡片 */}
            <div className="rounded-xl border border-line bg-surface p-4 space-y-4">
              <div className="flex items-center gap-3">
                <span className="relative flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-accent/15">
                  <Icon name="cast" className="h-5 w-5 text-accent" />
                  <span className="absolute -bottom-0.5 -right-0.5 h-2.5 w-2.5 rounded-full bg-success ring-2 ring-surface" />
                </span>
                <div className="min-w-0 flex-1">
                  <p className="truncate text-sm font-semibold text-content">{active.deviceName}</p>
                  <p className="truncate text-xs text-muted">{active.title}</p>
                </div>
                <button
                  type="button"
                  disabled={switchingMode || seeking}
                  onClick={() => { void handleSwitchMode(); }}
                  className="shrink-0 rounded-full border border-line bg-chip px-2.5 py-1 text-[11px] text-muted transition-all active:scale-95 hover:text-content disabled:opacity-50"
                  title="点击切换传输模式"
                >
                  {switchingMode
                    ? '切换中…'
                    : active.mode === 'direct'
                      ? '直连 · 切中转'
                      : '中转 · 切直连'}
                </button>
              </div>

              {/* 点播显示进度条；直播显示实时状态条 */}
              {isLive ? (
                <div className="flex items-center justify-between rounded-lg bg-chip/70 px-3 py-2 text-xs">
                  <span className="flex items-center gap-2 font-medium text-content">
                    <span className="live-dot shrink-0" />
                    正在电视直播
                  </span>
                  <span className="text-faint">
                    {seeking ? '正在切换频道…' : tvPaused ? '已暂停' : '实时播放中'}
                  </span>
                </div>
              ) : (
                <div className="space-y-2">
                  {dragPos !== null && (
                    <div className="flex justify-center">
                      <span className="rounded-full bg-accent px-2.5 py-0.5 text-xs font-medium text-on-accent tabular-nums shadow-sm">
                        松手跳转到 {formatTime(dragPos)}
                      </span>
                    </div>
                  )}
                  <input
                    type="range"
                    min={0}
                    max={sliderMax}
                    step={1}
                    value={Math.min(displayedPos, sliderMax)}
                    disabled={seeking || tvDuration <= 0}
                    onChange={(e) => {
                      const val = Number(e.target.value);
                      dragPosRef.current = val;
                      setDragPos(val);
                    }}
                    onPointerUp={commitDragSeek}
                    onTouchEnd={commitDragSeek}
                    onMouseUp={commitDragSeek}
                    onKeyUp={commitDragSeek}
                    className="w-full h-2 accent-accent cursor-pointer disabled:opacity-50"
                    aria-label="投屏播放进度"
                  />
                  <div className="flex items-center justify-between text-xs text-faint tabular-nums">
                    <span>{formatTime(displayedPos)}</span>
                    <span>{seeking ? '正在缓冲跳转…' : tvDuration > 0 ? formatTime(tvDuration) : '--:--'}</span>
                  </div>
                </div>
              )}

              {/* 大号居中播放控制区：点播快退/快进，直播上一台/下一台 */}
              <div className="flex items-center justify-center gap-5 pt-1">
                {isLive ? (
                  onPrevChannel && (
                    <button
                      type="button"
                      disabled={seeking}
                      className="flex h-11 px-3.5 items-center justify-center rounded-full border border-line bg-chip text-xs font-medium text-content transition-all active:scale-90 hover:bg-hover disabled:opacity-40"
                      onClick={onPrevChannel}
                    >
                      上一台
                    </button>
                  )
                ) : (
                  <button
                    type="button"
                    disabled={seeking}
                    className="flex h-11 w-14 items-center justify-center rounded-full border border-line bg-chip text-xs font-medium text-content transition-all active:scale-90 hover:bg-hover disabled:opacity-40"
                    onClick={() => { void handleSeekTo(Math.max(0, tvPosition - 15)); }}
                  >
                    -15s
                  </button>
                )}
                <button
                  type="button"
                  disabled={seeking}
                  className="flex h-14 w-14 items-center justify-center rounded-full bg-accent text-on-accent shadow-md transition-all active:scale-90 hover:bg-accent-hover disabled:opacity-50"
                  onClick={() => { void handleTogglePause(); }}
                  aria-label={tvPaused ? '继续播放' : '暂停'}
                >
                  {seeking ? (
                    <Spinner size="sm" />
                  ) : tvPaused ? (
                    <svg viewBox="0 0 24 24" fill="currentColor" className="w-6 h-6 ml-0.5">
                      <path d="M8 5.14v14l11-7-11-7z" />
                    </svg>
                  ) : (
                    <svg viewBox="0 0 24 24" fill="currentColor" className="w-6 h-6">
                      <path d="M6 5h4v14H6V5zm8 0h4v14h-4V5z" />
                    </svg>
                  )}
                </button>
                {isLive ? (
                  onNextChannel && (
                    <button
                      type="button"
                      disabled={seeking}
                      className="flex h-11 px-3.5 items-center justify-center rounded-full border border-line bg-chip text-xs font-medium text-content transition-all active:scale-90 hover:bg-hover disabled:opacity-40"
                      onClick={onNextChannel}
                    >
                      下一台
                    </button>
                  )
                ) : (
                  <button
                    type="button"
                    disabled={seeking}
                    className="flex h-11 w-14 items-center justify-center rounded-full border border-line bg-chip text-xs font-medium text-content transition-all active:scale-90 hover:bg-hover disabled:opacity-40"
                    onClick={() => { void handleSeekTo(tvPosition + 15); }}
                  >
                    +15s
                  </button>
                )}
              </div>

              {/* 电视音量控制 */}
              {volumeSupported && (
                <div className="flex items-center gap-2.5 pt-3 border-t border-line/70">
                  <button
                    type="button"
                    className={cn(
                      'flex h-9 w-9 shrink-0 items-center justify-center rounded-full border text-xs transition-all active:scale-90',
                      muted
                        ? 'border-danger/50 bg-danger/10 text-danger'
                        : 'border-line bg-chip text-muted hover:text-content'
                    )}
                    onClick={() => { void handleToggleMute(); }}
                    title={muted ? '取消静音' : '静音'}
                    aria-label={muted ? '取消静音' : '静音'}
                  >
                    {muted ? (
                      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} className="w-4 h-4">
                        <path strokeLinecap="round" strokeLinejoin="round" d="M11 5L6 9H2v6h4l5 4V5zM23 9l-6 6M17 9l6 6" />
                      </svg>
                    ) : (
                      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} className="w-4 h-4">
                        <path strokeLinecap="round" strokeLinejoin="round" d="M11 5L6 9H2v6h4l5 4V5zM15.54 8.46a5 5 0 010 7.07M19.07 4.93a10 10 0 010 14.14" />
                      </svg>
                    )}
                  </button>
                  <button
                    type="button"
                    className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full border border-line bg-chip text-sm font-medium text-content transition-all active:scale-90 hover:bg-hover"
                    onClick={() => commitVolume((volume ?? 50) - 5)}
                    aria-label="减小音量"
                  >
                    −
                  </button>
                  <input
                    type="range"
                    min={0}
                    max={100}
                    step={1}
                    value={volume ?? 50}
                    onChange={(e) => commitVolume(Number(e.target.value))}
                    className="flex-1 h-2 accent-accent cursor-pointer"
                    aria-label="电视音量"
                  />
                  <button
                    type="button"
                    className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full border border-line bg-chip text-sm font-medium text-content transition-all active:scale-90 hover:bg-hover"
                    onClick={() => commitVolume((volume ?? 50) + 5)}
                    aria-label="增大音量"
                  >
                    +
                  </button>
                  <span className="w-8 text-right text-xs text-muted tabular-nums">
                    {volume !== null ? `${volume}%` : '--'}
                  </span>
                </div>
              )}
            </div>

            <div className="flex gap-2">
              <button
                type="button"
                className="btn-ghost flex-1 text-sm py-2.5"
                onClick={handleClose}
              >
                收起面板
              </button>
              <button
                type="button"
                className="btn flex-1 text-sm py-2.5 bg-danger/15 text-danger border border-danger/30 hover:bg-danger/25"
                onClick={() => { void handleStop(); }}
              >
                结束投屏
              </button>
            </div>
          </div>
        ) : (
          <div className="space-y-3.5 animate-cast-fade-in">
            {error && (
              <div className="rounded-lg border border-danger/40 bg-danger/10 px-3 py-2.5 text-xs leading-relaxed text-danger">
                {error}
              </div>
            )}

            {/* 网盘投屏流模式：兼容模式（MPEG-TS，所有电视通用）vs 原画直投（手机中转，0 云流量） */}
            {hasPanDualSource && (
              <div className="flex items-center justify-between rounded-xl border border-line bg-surface px-3 py-2">
                <span className="text-xs font-medium text-muted">网盘流格式</span>
                <div className="flex items-center gap-1 rounded-lg bg-chip p-0.5 border border-line/60">
                  <button
                    type="button"
                    className={cn(
                      'rounded-md px-3 py-1 text-xs font-medium transition-all duration-150 active:scale-95',
                      panSource === 'compat'
                        ? 'bg-accent text-on-accent shadow-sm'
                        : 'text-muted hover:text-content'
                    )}
                    onClick={() => handleSelectPanSource('compat')}
                  >
                    兼容模式
                  </button>
                  <button
                    type="button"
                    className={cn(
                      'rounded-md px-3 py-1 text-xs font-medium transition-all duration-150 active:scale-95',
                      panSource === 'original'
                        ? 'bg-accent text-on-accent shadow-sm'
                        : 'text-muted hover:text-content'
                    )}
                    onClick={() => handleSelectPanSource('original')}
                  >
                    原画直投
                  </button>
                </div>
              </div>
            )}

            {/* 传输模式分段选择器（默认电视直连） */}
            {!useDirectPan && (
              <div className="flex items-center justify-between rounded-xl border border-line bg-surface px-3 py-2">
                <span className="text-xs font-medium text-muted">传输模式</span>
                <div className="flex items-center gap-1 rounded-lg bg-chip p-0.5 border border-line/60">
                  <button
                    type="button"
                    className={cn(
                      'rounded-md px-3 py-1 text-xs font-medium transition-all duration-150 active:scale-95',
                      preferredMode !== 'relay'
                        ? 'bg-accent text-on-accent shadow-sm'
                        : 'text-muted hover:text-content'
                    )}
                    onClick={() => handleSelectMode('direct')}
                  >
                    电视直连
                  </button>
                  <button
                    type="button"
                    className={cn(
                      'rounded-md px-3 py-1 text-xs font-medium transition-all duration-150 active:scale-95',
                      preferredMode === 'relay'
                        ? 'bg-accent text-on-accent shadow-sm'
                        : 'text-muted hover:text-content'
                    )}
                    onClick={() => handleSelectMode('relay')}
                  >
                    手机中转
                  </button>
                </div>
              </div>
            )}

            {phase === 'loading' && devices.length === 0 && (
              <div className="flex flex-col items-center justify-center gap-3 py-10 text-center">
                <div className="relative flex h-14 w-14 items-center justify-center">
                  <span className="cast-radar-ring absolute inset-0 rounded-full border-2 border-accent/60" />
                  <span
                    className="cast-radar-ring absolute inset-0 rounded-full border-2 border-accent/40"
                    style={{ animationDelay: '0.6s' }}
                  />
                  <span className="relative flex h-10 w-10 items-center justify-center rounded-full bg-accent/15">
                    <Icon name="cast" className="h-5 w-5 text-accent" />
                  </span>
                </div>
                <p className="text-sm font-medium text-content">正在搜索同一 Wi-Fi 下的电视…</p>
                <p className="text-xs text-faint">约需 2–3 秒</p>
              </div>
            )}

            {devices.length > 0 && (
              <div className="space-y-2">
                <div className="flex items-center justify-between px-1">
                  <span className="text-xs text-faint">选择要投屏的电视</span>
                  <button
                    type="button"
                    disabled={phase === 'starting'}
                    className="inline-flex items-center gap-1 text-xs text-accent hover:underline disabled:opacity-40"
                    onClick={() => { void startDiscover(); }}
                  >
                    <Icon name="refresh" className="h-3.5 w-3.5" />
                    刷新
                  </button>
                </div>
                {devices.map((device) => {
                  const starting = phase === 'starting' && startingId === device.id;
                  const disabled = phase === 'starting';
                  return (
                    <button
                      key={device.id}
                      type="button"
                      disabled={disabled}
                      className="flex w-full items-center gap-3 rounded-xl border border-line bg-surface px-3.5 py-3.5 text-left transition-all duration-150 active:scale-[0.98] hover:border-accent/50 hover:bg-hover disabled:cursor-not-allowed disabled:opacity-60"
                      onClick={() => { void handleCast(device); }}
                    >
                      <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-chip">
                        <Icon name="cast" className="h-4 w-4 text-accent" />
                      </span>
                      <span className="min-w-0 flex-1 flex items-center gap-1.5">
                        <span className="truncate text-sm font-medium text-content">{device.name}</span>
                        {device.supportsAirplay && (
                          <span className="shrink-0 rounded bg-accent/15 px-1.5 py-0.5 text-[10px] font-medium text-accent">
                            AirPlay
                          </span>
                        )}
                      </span>
                      {starting ? (
                        <Spinner size="sm" />
                      ) : (
                        <span className="text-xs text-faint">点击投屏</span>
                      )}
                    </button>
                  );
                })}
              </div>
            )}

            {phase !== 'loading' && devices.length === 0 && (
              <button type="button" className="btn-ghost w-full text-sm py-2.5" onClick={() => { void startDiscover(); }}>
                <Icon name="refresh" className="w-4 h-4" />
                重新搜索电视
              </button>
            )}

            {phase === 'starting' && (
              <p className="text-center text-xs text-accent animate-pulse">正在连接电视并开始播放…</p>
            )}

            <p className="pt-1 text-[11px] leading-relaxed text-faint">
              {hasPanDualSource
                ? '「兼容模式」按当前网页画质转为电视通用流（推荐康佳等电视，卡顿可先切 1080P）；「原画直投」由手机直连夸克中转（0 云流量，需电视支持 MKV）。'
                : isLive
                  ? '默认「电视直连」更流畅且手机可息屏；若旧电视不支持 HTTPS，切到「手机中转」即可。投屏中切换频道会自动续投到同一台电视。'
                  : '默认「电视直连」更流畅且手机可息屏；若旧电视不支持 HTTPS，切到「手机中转」即可。投屏中切换剧集会自动续投到同一台电视。'}
            </p>
          </div>
        )}
      </Drawer>
    </>
  );
}
