'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { cn } from '@/lib/utils';
import {
  discoverCastDevices,
  hasCastBridge,
  playCast,
  prepareCast,
  stopCast,
  type CastDevice,
} from '@/lib/cast-bridge';
import { Drawer } from './drawer';
import { Icon } from './icon';
import { Spinner } from './states';
import { useToast } from './toast';

type Phase = 'idle' | 'loading' | 'ready' | 'starting';

interface ActiveCast {
  deviceId: string;
  deviceName: string;
  title: string;
  mode: 'relay' | 'direct';
}

/**
 * 投屏入口：只在鸿蒙客户端注入 window.libretvCast 后显示。
 * 点按 → 原生 SSDP 发现 DLNA 电视 → 选择设备 → 云端生成签名流地址 → 原生 SOAP 投屏。
 */
export function CastButton({
  url,
  title,
  onCastStart,
  className,
}: {
  url: string;
  title: string;
  /** 投屏真正开始播放后回调：父级用来暂停本机播放器 */
  onCastStart?: () => void;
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

  const activeRef = useRef<ActiveCast | null>(null);
  const discoverSeqRef = useRef(0);
  const playSeqRef = useRef(0);
  const prepareAbortRef = useRef<AbortController | null>(null);
  const onCastStartRef = useRef(onCastStart);
  onCastStartRef.current = onCastStart;

  const setActiveCast = (next: ActiveCast | null) => {
    activeRef.current = next;
    setActive(next);
  };

  useEffect(() => {
    setSupported(hasCastBridge());
  }, []);

  // 卸载时：取消未完成的 prepare、递增序号让在途 play 完成后自动 stop、并停止已生效的投屏
  useEffect(() => {
    return () => {
      discoverSeqRef.current += 1;
      playSeqRef.current += 1;
      prepareAbortRef.current?.abort();
      prepareAbortRef.current = null;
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
  }, [url]);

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
        const prepared = await prepareCast(url, title, abort.signal);
        if (seq !== playSeqRef.current) return;
        const result = await playCast({
          deviceId: device.id,
          url: prepared.castUrl,
          title,
          contentType: prepared.contentType,
          protocolInfo: prepared.protocolInfo,
          mode: 'auto',
        });
        // playCast 期间用户已换集/卸载/取消：原生可能已开始投屏，主动补发一次 stop
        if (seq !== playSeqRef.current) {
          void stopCast().catch(() => {});
          return;
        }
        setActiveCast({
          deviceId: device.id,
          deviceName: device.name,
          title,
          mode: result.mode,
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
    [url, title, toast]
  );

  const handleStop = useCallback(async () => {
    if (!activeRef.current) return;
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
    toast('已停止投屏', 'info');
  }, [toast]);

  if (!supported || !url) return null;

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
            <div className="rounded-lg border border-line bg-surface-raised p-4">
              <div className="flex items-center gap-3">
                <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-accent/10">
                  <Icon name="cast" className="h-5 w-5 text-accent" />
                </span>
                <div className="min-w-0">
                  <p className="truncate text-sm font-medium text-content">{active.deviceName}</p>
                  <p className="truncate text-xs text-muted">{active.title}</p>
                </div>
              </div>
              <p className="mt-3 text-xs leading-relaxed text-faint">
                {active.mode === 'relay'
                  ? '正在通过手机中转播放：请保持手机与电视连接同一 Wi-Fi，并保持 App 运行。'
                  : '电视正在直接播放云端投屏流。'}
              </p>
            </div>
            <button type="button" className="btn-primary w-full text-sm" onClick={() => { void handleStop(); }}>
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
              需与电视连接同一 Wi-Fi。仅支持 DLNA 电视；投屏期间本机的广告过滤、跳过片段、自动连播暂不生效。
            </p>
          </div>
        )}
      </Drawer>
    </>
  );
}
