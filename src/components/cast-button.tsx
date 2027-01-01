'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { cn, formatTime } from '@/lib/utils';
import {
  discoverCastDevices,
  getCastPosition,
  getCastVolume,
  hasCastBridge,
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
  type CastPlayMode,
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
  title: string;
  mode: 'relay' | 'direct';
  format: 'ts' | 'mp4';
  baseCastUrl: string;
  contentType: string;
  protocolInfo: string;
  /** 本次起流对应的视频起始秒数（TS 流走服务端 -ss 跳转时用于叠加算出真实播放位置） */
  startOffset: number;
}

const MODE_STORAGE_KEY = 'libretv_cast_mode';

function loadPreferredMode(): CastPlayMode {
  if (typeof window === 'undefined') return 'auto';
  try {
    const saved = window.localStorage.getItem(MODE_STORAGE_KEY);
    if (saved === 'direct' || saved === 'relay' || saved === 'auto') return saved;
  } catch {
    /* 忽略 */
  }
  return 'auto';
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
 * 投屏入口：只在鸿蒙客户端注入 window.libretvCast 后显示。
 * 支持：发现 DLNA 电视、从手机当前进度起投、电视进度回写手机、
 * 远程暂停/继续/拖动进度、电视音量调节、手机中转与电视直连切换。
 */
export function CastButton({
  url,
  title,
  getCurrentTime,
  getDuration,
  onCastStart,
  onSyncProgress,
  onCastStop,
  className,
}: {
  url: string;
  title: string;
  /** 获取本机播放器当前秒数：起投时从该位置开始 */
  getCurrentTime?: () => number;
  /** 获取本机播放器总时长：TS 转封装流无总时长时兜底展示与拖动上限 */
  getDuration?: () => number;
  /** 投屏真正开始播放后回调：父级用来暂停本机播放器 */
  onCastStart?: () => void;
  /** 定时把电视进度同步回手机（写入历史与续播进度） */
  onSyncProgress?: (position: number, duration: number) => void;
  /** 停止投屏后把电视最后位置交回手机播放器 */
  onCastStop?: (lastPosition: number) => void;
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
  const [preferredMode, setPreferredMode] = useState<CastPlayMode>('auto');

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

  const activeRef = useRef<ActiveCast | null>(null);
  const tvPositionRef = useRef(0);
  const discoverSeqRef = useRef(0);
  const playSeqRef = useRef(0);
  const prepareAbortRef = useRef<AbortController | null>(null);
  const volumeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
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

  const setActiveCast = (next: ActiveCast | null) => {
    activeRef.current = next;
    setActive(next);
  };

  useEffect(() => {
    setSupported(hasCastBridge());
    setPreferredMode(loadPreferredMode());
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
        void stopCast().catch(() => {});
      }
    };
  }, []);

  // 换集 / 换源：上一集的投屏必须停止，避免电视继续播放旧内容
  const prevUrlRef = useRef(url);
  useEffect(() => {
    if (prevUrlRef.current === url) return;
    prevUrlRef.current = url;
    discoverSeqRef.current += 1;
    playSeqRef.current += 1;
    prepareAbortRef.current?.abort();
    prepareAbortRef.current = null;
    if (activeRef.current) {
      void stopCast().catch(() => {});
      activeRef.current = null;
      setActive(null);
    }
    setOpen(false);
    setPhase('idle');
    setDevices([]);
    setStartingId('');
    setError('');
    setTvPosition(0);
    tvPositionRef.current = 0;
    setTvDuration(0);
    setTvPaused(false);
    setDragPos(null);
  }, [url]);

  // 投屏期间每 2.5 秒轮询电视进度并同步回手机观看记录
  useEffect(() => {
    if (!active) return;
    let cancelled = false;

    const poll = async () => {
      try {
        const info = await getCastPosition();
        if (cancelled || !activeRef.current) return;
        const cur = activeRef.current;
        const knownDuration = Math.max(
          info.duration > 0 ? info.duration : 0,
          getDurationRef.current?.() ?? 0
        );
        const rawPos = cur.format === 'ts' ? cur.startOffset + info.position : info.position;
        const clampedPos = knownDuration > 0 ? Math.min(rawPos, knownDuration) : rawPos;
        if (knownDuration > 0) setTvDuration(knownDuration);
        if (info.position > 0 || cur.startOffset > 0) {
          setTvPosition(clampedPos);
          tvPositionRef.current = clampedPos;
          if (knownDuration > 0 && clampedPos > 0) {
            onSyncProgressRef.current?.(clampedPos, knownDuration);
          }
        }
        const upperState = info.state.toUpperCase();
        if (upperState === 'PAUSED_PLAYBACK') {
          setTvPaused(true);
        } else if (upperState === 'PLAYING') {
          setTvPaused(false);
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
  }, [active]);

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
    setError('');
    if (activeRef.current) return;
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
    setPreferredMode(next);
    savePreferredMode(next);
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
        const currentSec = Math.max(0, Math.floor(getCurrentTimeRef.current?.() ?? 0));
        const durationSec = Math.max(0, Math.floor(getDurationRef.current?.() ?? 0));
        const prepared = await prepareCast(url, title, abort.signal);
        if (seq !== playSeqRef.current) return;

        // TS 转封装流：直接带 start=<秒> 让云端 ffmpeg 从当前播放进度起流
        const startOffset = prepared.format === 'ts' && currentSec >= 5 ? currentSec : 0;
        const playUrl =
          startOffset > 0 ? withCastStartOffset(prepared.castUrl, startOffset) : prepared.castUrl;

        const result = await playCast({
          deviceId: device.id,
          url: playUrl,
          title,
          contentType: prepared.contentType,
          protocolInfo: prepared.protocolInfo,
          mode: preferredMode,
        });
        // playCast 期间用户已换集/卸载/取消：原生可能已开始投屏，主动补发一次 stop
        if (seq !== playSeqRef.current) {
          void stopCast().catch(() => {});
          return;
        }
        // MP4 直链：起播后尝试用 DLNA Seek 跳到手机当前进度
        if (prepared.format === 'mp4' && currentSec >= 5) {
          void seekCast(currentSec).catch(() => {});
        }
        const initialPos = currentSec >= 5 ? currentSec : 0;
        setTvPosition(initialPos);
        tvPositionRef.current = initialPos;
        if (durationSec > 0) setTvDuration(durationSec);
        setTvPaused(false);
        setActiveCast({
          deviceId: device.id,
          deviceName: device.name,
          supportsVolume: device.supportsVolume !== false,
          title,
          mode: result.mode,
          format: prepared.format,
          baseCastUrl: prepared.castUrl,
          contentType: prepared.contentType,
          protocolInfo: prepared.protocolInfo,
          startOffset,
        });
        setOpen(false);
        setPhase('idle');
        setDevices([]);
        setStartingId('');
        onCastStartRef.current?.();
        toast(`正在投屏到「${device.name}」`, 'success');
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
    [url, title, preferredMode, toast]
  );

  const handleTogglePause = useCallback(async () => {
    if (!activeRef.current) return;
    setError('');
    try {
      if (tvPaused) {
        await resumeCast();
        setTvPaused(false);
      } else {
        await pauseCast();
        setTvPaused(true);
      }
    } catch (err) {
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
      setSeeking(true);
      setError('');
      try {
        if (cur.format === 'mp4') {
          await seekCast(clamped);
          setTvPosition(clamped);
          tvPositionRef.current = clamped;
        } else {
          // HLS 转封装流不支持电视原生 Range Seek：让云端 ffmpeg 从新起点重新出流并切给电视
          const nextUrl = withCastStartOffset(cur.baseCastUrl, clamped);
          const result = await playCast({
            deviceId: cur.deviceId,
            url: nextUrl,
            title: cur.title,
            contentType: cur.contentType,
            protocolInfo: cur.protocolInfo,
            mode: cur.mode,
          });
          const updated: ActiveCast = {
            ...cur,
            mode: result.mode,
            startOffset: clamped,
          };
          setActiveCast(updated);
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
        setSeeking(false);
        setDragPos(null);
      }
    },
    [seeking, tvDuration]
  );

  const handleSwitchMode = useCallback(async () => {
    const cur = activeRef.current;
    if (!cur || switchingMode) return;
    const targetMode: CastPlayMode = cur.mode === 'relay' ? 'direct' : 'relay';
    setSwitchingMode(true);
    setError('');
    try {
      const resumeAt = Math.max(0, Math.floor(tvPositionRef.current));
      const nextUrl =
        cur.format === 'ts' && resumeAt > 0
          ? withCastStartOffset(cur.baseCastUrl, resumeAt)
          : cur.baseCastUrl;
      const result = await playCast({
        deviceId: cur.deviceId,
        url: nextUrl,
        title: cur.title,
        contentType: cur.contentType,
        protocolInfo: cur.protocolInfo,
        mode: targetMode,
      });
      if (cur.format === 'mp4' && resumeAt > 0) {
        void seekCast(resumeAt).catch(() => {});
      }
      setPreferredMode(targetMode);
      savePreferredMode(targetMode);
      setActiveCast({
        ...cur,
        mode: result.mode,
        startOffset: cur.format === 'ts' ? resumeAt : 0,
      });
      setTvPaused(false);
      toast(
        result.mode === 'direct' ? '已切换为电视直连模式' : '已切换为手机中转模式',
        'success'
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : '切换传输模式失败');
    } finally {
      setSwitchingMode(false);
    }
  }, [switchingMode, toast]);

  const commitVolume = useCallback((nextVol: number) => {
    const clamped = Math.max(0, Math.min(100, Math.round(nextVol)));
    setVolume(clamped);
    if (volumeTimerRef.current) clearTimeout(volumeTimerRef.current);
    volumeTimerRef.current = setTimeout(() => {
      void setCastVolume(clamped).catch((err) => {
        setError(err instanceof Error ? err.message : '调节音量失败');
      });
    }, 120);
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
    playSeqRef.current += 1;
    discoverSeqRef.current += 1;
    prepareAbortRef.current?.abort();
    prepareAbortRef.current = null;
    try {
      await stopCast();
    } catch {
      /* 原生调用失败也要清理界面状态，避免卡在「投屏中」 */
    }
    setActiveCast(null);
    setOpen(false);
    setPhase('idle');
    setDevices([]);
    setStartingId('');
    setError('');
    setDragPos(null);
    onCastStopRef.current?.(lastPos);
    toast('已停止投屏', 'info');
  }, [toast]);

  if (!supported || !url) return null;

  const displayedPos = dragPos !== null ? dragPos : tvPosition;
  const sliderMax = Math.max(tvDuration, displayedPos, 1);

  return (
    <>
      <button
        type="button"
        className={cn('btn-ghost btn-sm', className)}
        onClick={handleOpen}
        title={active ? `正在投屏到 ${active.deviceName}` : '投屏到电视'}
        aria-label={active ? `正在投屏到 ${active.deviceName}` : '投屏到电视'}
      >
        <Icon name="cast" className={cn('w-4 h-4', active && 'text-accent')} />
        <span className="hidden sm:inline">{active ? '投屏中' : '投屏'}</span>
        <span className="sr-only sm:hidden">{active ? '投屏中' : '投屏'}</span>
      </button>

      <Drawer
        open={open}
        onClose={handleClose}
        title={active ? '正在投屏' : '投屏到电视'}
        mobileSheet
      >
        {active ? (
          <div className="space-y-4">
            {error && (
              <div className="rounded-lg border border-danger/40 bg-danger/10 px-3 py-2 text-xs leading-relaxed text-danger">
                {error}
              </div>
            )}

            <div className="rounded-lg border border-line bg-surface-raised p-3.5 space-y-3">
              <div className="flex items-center gap-3">
                <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-accent/10">
                  <Icon name="cast" className="h-4 w-4 text-accent" />
                </span>
                <div className="min-w-0 flex-1">
                  <p className="truncate text-sm font-medium text-content">{active.deviceName}</p>
                  <p className="truncate text-xs text-muted">{active.title}</p>
                </div>
                <span className="shrink-0 rounded bg-surface px-2 py-0.5 text-[11px] text-muted border border-line">
                  {active.mode === 'direct' ? '电视直连' : '手机中转'}
                </span>
              </div>

              {/* 进度条与快退/暂停/快进 */}
              <div className="space-y-2 pt-1">
                <input
                  type="range"
                  min={0}
                  max={sliderMax}
                  step={1}
                  value={Math.min(displayedPos, sliderMax)}
                  disabled={seeking || tvDuration <= 0}
                  onChange={(e) => setDragPos(Number(e.target.value))}
                  onPointerUp={(e) => {
                    const target = Number((e.currentTarget as HTMLInputElement).value);
                    void handleSeekTo(target);
                  }}
                  onKeyUp={(e) => {
                    const target = Number((e.currentTarget as HTMLInputElement).value);
                    void handleSeekTo(target);
                  }}
                  className="w-full accent-accent cursor-pointer disabled:opacity-50"
                  aria-label="投屏播放进度"
                />
                <div className="flex items-center justify-between text-[11px] text-faint tabular-nums">
                  <span>{formatTime(displayedPos)}</span>
                  <span>{seeking ? '正在跳转…' : tvDuration > 0 ? formatTime(tvDuration) : '--:--'}</span>
                </div>
                <div className="flex items-center justify-center gap-2 pt-1">
                  <button
                    type="button"
                    disabled={seeking}
                    className="btn-ghost btn-sm text-xs px-3"
                    onClick={() => { void handleSeekTo(Math.max(0, tvPosition - 15)); }}
                  >
                    -15秒
                  </button>
                  <button
                    type="button"
                    disabled={seeking}
                    className="btn-primary btn-sm text-xs px-5"
                    onClick={() => { void handleTogglePause(); }}
                  >
                    {tvPaused ? '继续播放' : '暂停'}
                  </button>
                  <button
                    type="button"
                    disabled={seeking}
                    className="btn-ghost btn-sm text-xs px-3"
                    onClick={() => { void handleSeekTo(tvPosition + 15); }}
                  >
                    +15秒
                  </button>
                </div>
              </div>

              {/* 电视音量控制 */}
              {volumeSupported && (
                <div className="flex items-center gap-2 pt-2 border-t border-line/60">
                  <button
                    type="button"
                    className="btn-ghost btn-sm text-xs shrink-0 px-2"
                    onClick={() => { void handleToggleMute(); }}
                    title={muted ? '取消静音' : '静音'}
                  >
                    {muted ? '已静音' : '音量'}
                  </button>
                  <button
                    type="button"
                    className="btn-ghost btn-sm text-xs px-2 shrink-0"
                    onClick={() => commitVolume((volume ?? 50) - 5)}
                    aria-label="减小音量"
                  >
                    -
                  </button>
                  <input
                    type="range"
                    min={0}
                    max={100}
                    step={1}
                    value={volume ?? 50}
                    onChange={(e) => commitVolume(Number(e.target.value))}
                    className="flex-1 accent-accent cursor-pointer"
                    aria-label="电视音量"
                  />
                  <button
                    type="button"
                    className="btn-ghost btn-sm text-xs px-2 shrink-0"
                    onClick={() => commitVolume((volume ?? 50) + 5)}
                    aria-label="增大音量"
                  >
                    +
                  </button>
                  <span className="w-7 text-right text-[11px] text-faint tabular-nums">
                    {volume !== null ? volume : '--'}
                  </span>
                </div>
              )}

              <div className="flex items-center justify-between gap-2 pt-2 border-t border-line/60">
                <p className="text-[11px] leading-relaxed text-faint">
                  {active.mode === 'relay'
                    ? '手机中转中，卡顿或断开可试切「电视直连」。'
                    : '电视直连云端中，手机可锁屏，不走手机流量。'}
                </p>
                <button
                  type="button"
                  disabled={switchingMode || seeking}
                  className="btn-ghost btn-sm text-xs shrink-0"
                  onClick={() => { void handleSwitchMode(); }}
                >
                  {switchingMode
                    ? '切换中…'
                    : active.mode === 'relay'
                      ? '切到直连'
                      : '切到中转'}
                </button>
              </div>
            </div>

            <button
              type="button"
              className="btn-primary w-full text-sm"
              onClick={() => { void handleStop(); }}
            >
              停止投屏
            </button>
          </div>
        ) : (
          <div className="space-y-3">
            {error && (
              <div className="rounded-lg border border-danger/40 bg-danger/10 px-3 py-2.5 text-xs leading-relaxed text-danger">
                {error}
              </div>
            )}

            {/* 传输模式选择 */}
            <div className="flex items-center justify-between rounded-lg border border-line bg-surface px-3 py-2">
              <span className="text-xs text-muted">传输方式</span>
              <div className="flex items-center gap-1">
                <button
                  type="button"
                  className={cn(
                    'rounded px-2.5 py-1 text-xs transition-colors',
                    preferredMode === 'direct'
                      ? 'bg-accent text-white'
                      : 'text-muted hover:bg-hover'
                  )}
                  onClick={() => handleSelectMode('direct')}
                >
                  电视直连
                </button>
                <button
                  type="button"
                  className={cn(
                    'rounded px-2.5 py-1 text-xs transition-colors',
                    preferredMode !== 'direct'
                      ? 'bg-accent text-white'
                      : 'text-muted hover:bg-hover'
                  )}
                  onClick={() => handleSelectMode('relay')}
                >
                  手机中转
                </button>
              </div>
            </div>

            {phase === 'loading' && devices.length === 0 && (
              <div className="flex flex-col items-center justify-center gap-3 py-10 text-center">
                <Spinner size="md" />
                <p className="text-sm text-muted">正在搜索同一 Wi-Fi 下的电视…</p>
                <p className="text-xs text-faint">约需 2-3 秒</p>
              </div>
            )}

            {devices.length > 0 && (
              <div className="space-y-1.5">
                <p className="px-1 text-xs text-faint">选择要投屏的电视</p>
                {devices.map((device) => {
                  const starting = phase === 'starting' && startingId === device.id;
                  const disabled = phase === 'starting';
                  return (
                    <button
                      key={device.id}
                      type="button"
                      disabled={disabled}
                      className="flex w-full items-center gap-3 rounded-lg border border-line bg-surface px-3 py-3 text-left transition-colors hover:bg-hover disabled:cursor-not-allowed disabled:opacity-60"
                      onClick={() => { void handleCast(device); }}
                    >
                      <Icon name="cast" className="h-5 w-5 shrink-0 text-muted" />
                      <span className="min-w-0 flex-1 truncate text-sm text-content">{device.name}</span>
                      {starting && <Spinner size="sm" />}
                    </button>
                  );
                })}
              </div>
            )}

            {(phase === 'idle' || (phase === 'ready' && devices.length === 0)) && error && (
              <button type="button" className="btn-ghost w-full text-sm" onClick={() => { void startDiscover(); }}>
                重新搜索
              </button>
            )}

            {phase === 'starting' && (
              <p className="text-center text-xs text-faint">正在连接电视并开始播放…</p>
            )}

            <p className="pt-1 text-[11px] leading-relaxed text-faint">
              需与电视连接同一 Wi-Fi。「电视直连」更流畅且手机可息屏；若旧电视不支持 HTTPS，切回「手机中转」即可。
            </p>
          </div>
        )}
      </Drawer>
    </>
  );
}
