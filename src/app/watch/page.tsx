'use client';

import { Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import dynamic from 'next/dynamic';
import { useRouter, useSearchParams } from 'next/navigation';
import Link from 'next/link';
import { useQuery } from '@tanstack/react-query';
import { api } from '@/lib/client-api';
// 播放器（artplayer + hls.js）按需加载：拆出独立 chunk，不占首屏 First Load JS
const PlayerShell = dynamic(() => import('@/components/player-shell').then((m) => m.PlayerShell), {
  ssr: false,
  loading: () => (
    <div className="w-full h-full flex items-center justify-center">
      <Spinner size="lg" />
    </div>
  ),
});
import { EmptyState, LoadingState, Spinner } from '@/components/states';
import { SwitchSourceModal } from '@/components/switch-source';
import { SkipMarkPanel } from '@/components/skip-mark-panel';
import {
  endingTailSeconds,
  skipMarkKey,
  validateSegment,
  withEndingTail,
  type SkipSegment,
} from '@/lib/skip-marks';
import type { PlayerSkipApi } from '@/components/player-shell';
import { useToast } from '@/components/toast';
import { enqueueDownload } from '@/components/download-manager';
import { Icon } from '@/components/icon';
import { EqualizerBars } from '@/components/motion';
import { CastButton } from '@/components/cast-button';
import { AirPlayButton } from '@/components/airplay-button';
import { INITIAL_AIRPLAY_STATE, type AirPlayState } from '@/lib/airplay';
import { createCastHandoff } from '@/lib/cast-handoff';
import { getNextEpisodePrefetcher, getVideoPrefetcher } from '@/lib/video-prefetcher';
import { useAuth } from '@/components/auth';
import { resolveSource, useAppStore } from '@/lib/store';
import { qualityKey } from '@/lib/quality';
import {
  clearProgress,
  progressKeyOf,
  saveProgress,
  updateHistoryProgress,
  upsertHistory,
  db,
} from '@/lib/db';
import { cn, formatTime, hasOpenModal } from '@/lib/utils';
import { copyToClipboard } from '@/lib/clipboard';
import { episodeTooltip, getEpisodeLabels, hasLongEpisodeLabels } from '@/lib/episode-labels';
import type { PanProvider } from '@/lib/types';

/**
 * 播放页（唯一入口，替代旧版 watch.html → player.html 跳转链）。
 * 状态全部由 URL 驱动：/watch?source=xx&id=..&index=..&title=..
 * 集数列表由服务端详情接口获取；进度与历史走 IndexedDB。
 */
export default function WatchPage() {
  return (
    <Suspense>
      <WatchContent />
    </Suspense>
  );
}

function WatchContent() {
  const searchParams = useSearchParams();
  const router = useRouter();
  const store = useAppStore();
  const { checked, verified, setupRequired, openLogin } = useAuth();
  const autoLoginOpenedRef = useRef(false);
  useEffect(() => {
    if (checked && !verified && !autoLoginOpenedRef.current) {
      autoLoginOpenedRef.current = true;
      openLogin();
    }
  }, [checked, verified, openLogin]);
  const { toast } = useToast();

  const sourceKey = searchParams.get('source') || '';
  const vodId = searchParams.get('id') || '';
  const directUrl = searchParams.get('url') || '';
  const titleParam = searchParams.get('title') || '';
  const indexParam = parseInt(searchParams.get('index') || '0', 10) || 0;
  const panProvider = (searchParams.get('panProvider') || '') as PanProvider | '';
  const panShare = searchParams.get('panShare') || '';
  const panPwd = searchParams.get('panPwd') || '';
  const isPanMode = Boolean(panProvider && panShare);
  const panAccount = panProvider ? store.panAccounts[panProvider] : undefined;
  const panCookie = panAccount?.cookie || '';
  const hasPanAuth = Boolean(panCookie);
  const [preferredPanQuality, setPreferredPanQuality] = useState<string>(() => {
    if (typeof window === 'undefined') return '';
    try {
      return window.localStorage.getItem('libretv_pan_quality') || '';
    } catch {
      return '';
    }
  });

  const [reversed, setReversed] = useState(false);
  const [switchOpen, setSwitchOpen] = useState(false);
  const [skipPanelOpen, setSkipPanelOpen] = useState(false);
  const [airplayState, setAirplayState] = useState<AirPlayState>(INITIAL_AIRPLAY_STATE);
  /** 无 HLS 转码流时尝试浏览器原生播放直链，若浏览器无法解码则降级到外部播放器面板 */
  const [directFallbackFailed, setDirectFallbackFailed] = useState(false);
  // 播放器对外暴露的精确时间读取与投屏交接接口，随播放器卸载置空
  const playerApiRef = useRef<PlayerSkipApi | null>(null);
  // 投屏交接同步标志：本页每次挂载仅创建一次，传给 PlayerShell 阻断远端播放时的本机拉流与写回
  const [castHandoff] = useState(() => createCastHandoff());
  // 播放框：小屏「跳过标记」抽屉要按它的底边算剩余高度，避免压住画面
  const playerFrameRef = useRef<HTMLDivElement | null>(null);
  const [sheetMaxHeight, setSheetMaxHeight] = useState<number | undefined>(undefined);

  useEffect(() => {
    if (!skipPanelOpen) return;
    const measure = () => {
      // 桌面端抽屉贴右侧、整屏高，不受播放器位置影响
      if (window.matchMedia('(min-width: 1024px)').matches) {
        setSheetMaxHeight(undefined);
        return;
      }
      const box = playerFrameRef.current?.getBoundingClientRect();
      if (!box) {
        setSheetMaxHeight(undefined);
        return;
      }
      const viewport = window.visualViewport?.height ?? window.innerHeight;
      const room = viewport - box.bottom - 12;
      // 不超过视口 60%；矮窗下最多压到 160px，再小就没法用了
      setSheetMaxHeight(Math.round(Math.max(160, Math.min(viewport * 0.6, room))));
    };
    measure();
    // 只在打开与尺寸变化时测：跟着滚动实时改高度会让抽屉边滚边长，很晃
    window.addEventListener('resize', measure);
    window.visualViewport?.addEventListener('resize', measure);
    return () => {
      window.removeEventListener('resize', measure);
      window.visualViewport?.removeEventListener('resize', measure);
    };
  }, [skipPanelOpen]);

  const source = resolveSource(store, sourceKey, {
    url: searchParams.get('sourceUrl') || undefined,
    detail: searchParams.get('detail') || undefined,
  });

  // 详情查询：网盘模式走 /api/pan/detail，CMS 模式走 /api/detail
  const detailQuery = useQuery({
    queryKey: isPanMode
      ? ['pan-detail', panProvider, panShare, panPwd, hasPanAuth]
      : ['detail', sourceKey, vodId, source?.url],
    queryFn: ({ signal }) => {
      if (isPanMode && panProvider) {
        return api.panDetail(
          {
            provider: panProvider,
            shareUrl: panShare,
            sharePwd: panPwd || undefined,
            sourceKey: sourceKey || `pan_${panProvider}`,
            sourceName: '夸克网盘',
            title: titleParam || undefined,
          },
          panCookie,
          signal
        );
      }
      return api.detail(vodId, source!, signal);
    },
    enabled: isPanMode ? Boolean(verified && hasPanAuth) : Boolean(source && vodId && verified),
    staleTime: 5 * 60_000,
  });

  const episodes = useMemo(() => detailQuery.data?.episodes ?? [], [detailQuery.data]);
  const episodeItems = useMemo(() => detailQuery.data?.episodeItems ?? [], [detailQuery.data]);
  const episodeLabels = useMemo(
    () => getEpisodeLabels(episodes, episodeItems),
    [episodes, episodeItems]
  );
  const longEpisodeLabels = useMemo(
    () => hasLongEpisodeLabels(episodeLabels) || episodeLabels.some((l) => l.length > 5),
    [episodeLabels]
  );
  const mediumEpisodeLabels = useMemo(
    () => !longEpisodeLabels && episodeLabels.some((l) => l.length > 3),
    [episodeLabels, longEpisodeLabels]
  );
  const videoTitle = titleParam || detailQuery.data?.videoInfo?.title || '未知视频';

  const currentIndex = useMemo(() => {
    if (episodes.length > 0) return Math.min(Math.max(indexParam, 0), episodes.length - 1);
    return indexParam;
  }, [episodes, indexParam]);

  const currentPanFile = isPanMode ? episodeItems[currentIndex]?.panFile : undefined;

  // 网盘分集换流：仅控制面转存并换取直链/HLS，视频流绝不经过公网服务器
  const panPlayQuery = useQuery({
    queryKey: [
      'pan-play',
      currentPanFile?.provider,
      currentPanFile?.pwdId,
      currentPanFile?.fid,
      hasPanAuth,
      panAccount?.webProxyEnabled !== false,
    ],
    queryFn: ({ signal }) =>
      api.panPlay(
        {
          panFile: currentPanFile!,
          tempDirName: panAccount?.tempDirName,
          maxTempFiles: panAccount?.maxTempFiles,
          withWebProxy: panAccount?.webProxyEnabled !== false,
        },
        panCookie,
        signal
      ),
    enabled: Boolean(isPanMode && currentPanFile && hasPanAuth && verified),
    staleTime: 30 * 60_000,
    retry: 1,
  });

  const panStream = panPlayQuery.data;
  const panVariants = useMemo(() => panStream?.hlsVariants ?? [], [panStream]);
  const activePanVariant = useMemo(() => {
    if (panVariants.length === 0) return undefined;
    if (preferredPanQuality) {
      const matched = panVariants.find((v) => v.label === preferredPanQuality);
      if (matched) return matched;
    }
    return panVariants[0];
  }, [panVariants, preferredPanQuality]);

  const handleSelectPanQuality = useCallback(
    (label: string) => {
      setPreferredPanQuality(label);
      try {
        window.localStorage.setItem('libretv_pan_quality', label);
      } catch {
        /* 忽略 */
      }
      toast(`已切换清晰度为 ${label}`, 'info');
    },
    [toast]
  );

  // 换集或换新流时重置直链降级状态
  useEffect(() => {
    setDirectFallbackFailed(false);
  }, [currentPanFile?.fid, panStream?.proxyDirectUrl, currentIndex]);

  const hasPanHlsProxy = Boolean(activePanVariant?.proxyUrl || panStream?.proxyHlsUrl);
  const isPlayingPanDirectFallback = Boolean(
    isPanMode &&
      panAccount?.webProxyEnabled !== false &&
      !hasPanHlsProxy &&
      panStream?.proxyDirectUrl &&
      !directFallbackFailed
  );

  // 当前播放地址：网盘模式在开启 Web 代理时优先走 HLS；无 HLS 时对浏览器原生可播容器（mp4/mov/webm）
  // 走 Range 代理直链兜底；关闭代理或解码失败时仅展示外部播放器（0 云流量）
  const currentUrl = useMemo(() => {
    if (isPanMode) {
      if (panAccount?.webProxyEnabled === false) return '';
      return (
        activePanVariant?.proxyUrl ||
        panStream?.proxyHlsUrl ||
        (!directFallbackFailed ? panStream?.proxyDirectUrl || '' : '')
      );
    }
    if (episodes.length > 0) {
      const idx = Math.min(Math.max(indexParam, 0), episodes.length - 1);
      return episodes[idx] || directUrl;
    }
    return directUrl;
  }, [
    isPanMode,
    panAccount?.webProxyEnabled,
    activePanVariant,
    panStream,
    directFallbackFailed,
    episodes,
    indexParam,
    directUrl,
  ]);

  // 跳过片段按剧名记忆：换集不变，换源到同名资源也能命中。
  // 标题缺失（直连链接）时退回 source:vodId，至少保证本源本片可用。
  const skipMarkFallback = `${sourceKey}:${vodId || currentUrl}`;
  const markKey = useMemo(
    () => skipMarkKey(videoTitle, skipMarkFallback),
    [videoTitle, skipMarkFallback]
  );
  const skipMark = store.skipMarks[markKey];
  const markedCount = skipMark?.segments.length ?? 0;

  // 中段两步态的起点：页面层持有，面板按钮与 Shift+S/E 共用同一份状态
  const [pendingStart, setPendingStart] = useState<number | null>(null);
  // 换集清空中段两步态：起点属于上一集，不能和新集的位置拼成区间
  useEffect(() => setPendingStart(null), [sourceKey, vodId, currentIndex]);

  const goEpisode = useCallback(
    (index: number) => {
      const sp = new URLSearchParams(searchParams.toString());
      sp.set('index', String(index));
      sp.set('url', episodes[index] || directUrl);
      sp.delete('position');
      router.replace(`/watch?${sp.toString()}`, { scroll: false });
    },
    [router, searchParams, episodes, directUrl]
  );

  // 进度恢复优先级：URL position 参数 > IndexedDB 记录
  const getRestorePosition = useCallback(async () => {
    const urlPos = parseInt(searchParams.get('position') || '0', 10) || 0;
    if (urlPos > 0) return urlPos;
    if (!vodId) return 0;
    const entry = await db.progress.get(progressKeyOf(sourceKey, vodId, currentIndex));
    return entry?.position ?? 0;
  }, [searchParams, sourceKey, vodId, currentIndex]);

  // 写入观看历史（进入页面即记录，进度后续增量更新）
  useEffect(() => {
    if (!verified || !sourceKey || !currentUrl) return;
    const timer = setTimeout(() => {
      upsertHistory({
        sourceKey,
        sourceUrl: source?.url,
        vodId: vodId || currentUrl,
        title: videoTitle,
        pic: detailQuery.data?.videoInfo?.cover,
        episodeIndex: currentIndex,
        panProvider: isPanMode ? panProvider : undefined,
        panShare: isPanMode ? panShare : undefined,
        panPwd: isPanMode && panPwd ? panPwd : undefined,
        totalEpisodes: episodes.length,
        playbackPosition: 0,
        duration: 0,
        timestamp: Date.now(),
      }).catch(() => {});
    }, 2000);
    return () => clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [verified, sourceKey, vodId, currentIndex, videoTitle, currentUrl]);

  // 持久化观看进度：供电视 onSyncProgress、停止投屏落盘及非投屏态本机进度共用
  const persistProgress = useCallback(
    (position: number, duration: number) => {
      if (vodId) {
        saveProgress(sourceKey, vodId, currentIndex, position, duration).catch(() => {});
        updateHistoryProgress(sourceKey, vodId || currentUrl, position, duration).catch(() => {});
      }
    },
    [sourceKey, vodId, currentIndex, currentUrl]
  );

  // 本机播放器进度与暂停写回：投屏远端播放期间同步拦截，保护电视进度
  const handleLocalProgress = useCallback(
    (position: number, duration: number) => {
      if (castHandoff.remote()) return;
      persistProgress(position, duration);
    },
    [castHandoff, persistProgress]
  );

  // 自动连播的 800ms 延迟切集要在卸载时取消，避免离开页面后跳转
  const autoNextTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => {
    if (autoNextTimer.current) clearTimeout(autoNextTimer.current);
  }, []);

  const handleEnded = useCallback(() => {
    if (castHandoff.remote()) return;
    if (vodId) clearProgress(sourceKey, vodId, currentIndex).catch(() => {});
    if (store.autoplayNext && currentIndex < episodes.length - 1) {
      autoNextTimer.current = setTimeout(() => goEpisode(currentIndex + 1), 800);
    }
  }, [castHandoff, store.autoplayNext, currentIndex, episodes.length, goEpisode, sourceKey, vodId]);

  // 快捷键（Shift+I/O/S/E）记录片段：校验后写入
  const handleRecordSegment = useCallback(
    (raw: SkipSegment) => {
      const duration = playerApiRef.current?.getDuration() ?? 0;
      const existing = useAppStore.getState().skipMarks[markKey]?.segments ?? [];
      // 与面板同一套规则：片尾写入前先换算成「距结尾多长」，跨集才能各自倒算起点
      const segment = withEndingTail(raw, duration);
      const error = validateSegment(segment, duration, existing);
      if (error) {
        toast(error, 'error');
        return;
      }
      useAppStore.getState().setSkipMark(markKey, [...existing, segment]);
      const label =
        segment.type === 'opening' ? '片头结束' : segment.type === 'ending' ? '片尾开始' : '中段片段';
      const tail = endingTailSeconds(segment);
      // 中段命中时的表现取决于全局「自动跳过片段」，记完就说清楚，避免"标了却没反应"
      const hint =
        segment.type === 'middle'
          ? useAppStore.getState().autoSkipSegments
            ? '，命中时将自动跳过'
            : '，命中时显示跳过按钮'
          : segment.type === 'ending' && tail !== null
            ? `，最后 ${formatTime(tail)} 会被跳过（各集按本集时长倒算起点）`
            : '';
      toast(`已记录${label}${hint}`, 'success');
    },
    [markKey, toast]
  );

  // Alt+←/→ 集数切换快捷键（存在模态弹窗或输入焦点时不穿透）
  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if (!e.altKey || hasOpenModal()) return;
      const target = e.target as HTMLElement | null;
      if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.tagName === 'SELECT')) {
        return;
      }
      if (e.key === 'ArrowLeft' && currentIndex > 0) {
        e.preventDefault();
        goEpisode(currentIndex - 1);
      } else if (e.key === 'ArrowRight' && currentIndex < episodes.length - 1) {
        e.preventDefault();
        goEpisode(currentIndex + 1);
      }
    };
    document.addEventListener('keydown', handler);
    return () => document.removeEventListener('keydown', handler);
  }, [currentIndex, episodes.length, goEpisode]);

  const orderedEpisodes = reversed ? [...episodes].map((_, i) => episodes.length - 1 - i) : episodes.map((_, i) => i);

  if (!verified) {
    return (
      <div className="min-h-screen flex items-center justify-center px-4">
        <div className="text-center max-w-sm space-y-3">
          {!checked ? (
            <div className="flex flex-col items-center gap-2">
              <Spinner size="md" />
              <p className="text-faint text-sm">正在检查访问权限...</p>
            </div>
          ) : (
            <>
              <h1 className="text-content font-medium">
                {setupRequired ? '服务尚未配置访问密码' : '需要验证后才能观看'}
              </h1>
              <p className="text-sm text-muted leading-relaxed">
                {setupRequired
                  ? '管理员需在部署配置中设置 PASSWORD 环境变量后才能使用本服务。'
                  : '请输入访问密码以继续观看，或返回首页。'}
              </p>
              <div className="flex items-center justify-center gap-2 pt-1">
                {!setupRequired && (
                  <button type="button" className="btn-primary btn-sm" onClick={openLogin}>
                    输入密码
                  </button>
                )}
                <Link href="/" className="btn-ghost btn-sm">
                  返回首页
                </Link>
              </div>
            </>
          )}
        </div>
      </div>
    );
  }

  if (!source && !isPanMode) {
    return (
      <div className="min-h-screen flex items-center justify-center px-4">
        <div className="text-center max-w-md">
          <h1 className="text-content font-medium mb-2">点播源不存在</h1>
          <p className="text-sm text-muted mb-4">
            该视频来自点播源「{sourceKey}」，但它可能已被删除。请在设置中重新添加后重试。
          </p>
          <Link href="/" className="btn-primary">返回首页</Link>
        </div>
      </div>
    );
  }

  const downloadPanM3u = () => {
    if (!panStream) return;
    const ua = panStream.headers['User-Agent'] || '';
    const ref = panStream.headers.Referer || '';
    const lines = ['#EXTM3U', `#EXTINF:-1,${panStream.filename || videoTitle}`];
    if (ua) lines.push(`#EXTVLCOPT:http-user-agent=${ua}`);
    if (ref) lines.push(`#EXTVLCOPT:http-referrer=${ref}`);
    lines.push(panStream.directUrl);
    const blob = new Blob([lines.join('\n') + '\n'], { type: 'audio/x-mpegurl;charset=utf-8' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `${(panStream.filename || videoTitle).replace(/[\\/:*?"<>|]/g, '_')}.m3u`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 5000);
    toast('已导出 .m3u，可用 IINA / PotPlayer / VLC 直接打开', 'success');
  };

  const castUrl = isPanMode
    ? panStream?.headers?.Cookie && panStream.directUrl
      ? panStream.directUrl
      : activePanVariant?.url || panStream?.hlsUrl || panStream?.directUrl || ''
    : currentUrl;
  const castSourceLoading = Boolean(
    !castUrl &&
      (detailQuery.isLoading ||
        detailQuery.isFetching ||
        (isPanMode && (panPlayQuery.isLoading || panPlayQuery.isFetching)))
  );
  const castSourceError =
    !castUrl && !castSourceLoading
      ? panPlayQuery.isError
        ? panPlayQuery.error instanceof Error
          ? panPlayQuery.error.message
          : '获取网盘播放地址失败'
        : detailQuery.isError
          ? detailQuery.error instanceof Error
            ? detailQuery.error.message
            : '获取剧集播放地址失败'
          : isPanMode && !hasPanAuth
            ? '请先在设置中登录夸克网盘账号'
            : undefined
      : undefined;

  return (
    <div className="min-h-screen flex flex-col">
      <header className="sticky top-0 z-40 glass-surface border-b border-line">
        <div className="max-w-7xl mx-auto px-3 sm:px-4 h-14 flex items-center gap-1.5 sm:gap-3">
          <BackButton />
          <HomeButton />
          <div className="min-w-0 flex-1">
            <h1 className="text-sm font-semibold text-content truncate">{videoTitle}</h1>
            <p className="text-xs text-faint truncate">
              {isPanMode ? '夸克网盘 4K' : source?.name}
              {episodes.length > 0 &&
                (episodeLabels[currentIndex] && episodeLabels[currentIndex] !== String(currentIndex + 1)
                  ? ` · ${episodeLabels[currentIndex]}（${currentIndex + 1}/${episodes.length}）`
                  : ` · 第 ${currentIndex + 1}/${episodes.length} 集`)}
            </p>
          </div>
          <div className="ml-auto flex items-center gap-1.5 sm:gap-2 shrink-0">
            <AirPlayButton
              state={airplayState}
              onTrigger={() => playerApiRef.current?.showAirPlay?.() ?? false}
            />
            <CastButton
              url={castUrl}
              title={videoTitle}
              disableRelay={Boolean(isPanMode && panStream?.headers?.Cookie && panStream.directUrl)}
              directHeaders={
                isPanMode && panStream?.headers?.Cookie && panStream.directUrl
                  ? panStream.headers
                  : undefined
              }
              directFilename={isPanMode ? panStream?.filename : undefined}
              fallbackCastUrl={
                isPanMode ? activePanVariant?.url || panStream?.hlsUrl || panStream?.directUrl : undefined
              }
              panSessionToken={isPanMode ? panStream?.castSessionToken : undefined}
              sourceLoading={castSourceLoading}
              sourceError={castSourceError}
              onRetrySource={() => {
                if (isPanMode && !detailQuery.isError) void panPlayQuery.refetch();
                else void detailQuery.refetch();
              }}
              getCurrentTime={() => playerApiRef.current?.getCurrentTime() ?? 0}
              getDuration={() => playerApiRef.current?.getDuration() ?? 0}
              onCastStart={() => {
                // 先同步进入远端态，再挂起本机播放器，防止 video:pause 抢先回写或启动无限预取
                castHandoff.enter();
                if (playerApiRef.current) {
                  playerApiRef.current.suspendForCast();
                } else {
                  getVideoPrefetcher().stop();
                  getNextEpisodePrefetcher().stop();
                }
              }}
              onSyncProgress={persistProgress}
              onCastStop={(pos, tvDuration) => {
                const knownDuration = Math.max(
                  tvDuration ?? 0,
                  playerApiRef.current?.getDuration() ?? 0
                );
                if (pos > 0 && knownDuration > 0) {
                  persistProgress(pos, knownDuration);
                }
                if (playerApiRef.current) {
                  playerApiRef.current.resumeAfterCast(pos);
                } else {
                  castHandoff.leave();
                }
              }}
            />
            <button
              className="btn-ghost btn-sm"
              onClick={() => {
                if (!currentUrl) return;
                enqueueDownload({
                  url: currentUrl,
                  // 多集才带集数后缀；单集影片（含电影）文件名就是纯标题
                  title: `${videoTitle}${episodes.length > 1 ? ` 第${currentIndex + 1}集` : ''}`,
                  format: 'MP4',
                });
                // 「已加入下载队列」由 DownloadManager 在真正入队后提示：
                // 这里先提示的话，用户随后取消保存位置会出现「已加入→已取消」的矛盾
              }}
            >
              {/* 手机上顶栏放不下完整按钮：只留图标，aria-label 保证可访问性 */}
              <Icon name="download" className="w-4 h-4 sm:hidden" />
              <span className="hidden sm:inline">下载本集</span>
              <span className="sr-only sm:hidden">下载本集</span>
            </button>
            <button className="btn-ghost btn-sm" onClick={() => setSwitchOpen(true)}>
              切换资源
            </button>
          </div>
        </div>
      </header>

      <main className="flex-1 max-w-7xl w-full mx-auto px-4 py-4">
        <div className="grid grid-cols-1 lg:grid-cols-[1fr_320px] gap-4">
          <div className="min-w-0">
            <div
              ref={playerFrameRef}
              className={cn(
                'aspect-video bg-black rounded-xl overflow-hidden player-ambient-stage',
                store.ambientGlow && 'ambient-on'
              )}
            >
              {currentUrl ? (
                <PlayerShell
                  url={currentUrl}
                  title={videoTitle}
                  adFilter={store.adFilter}
                  autoplayNext={store.autoplayNext}
                  skipMark={skipMark}
                  autoSkipSegments={store.autoSkipSegments}
                  volumeBoost={store.volumeBoost}
                  miniProgressBar={store.miniProgressBar}
                  pendingStart={pendingStart}
                  onPendingStart={setPendingStart}
                  onPlayerApi={(api) => { playerApiRef.current = api; }}
                  onAirPlayChange={setAirplayState}
                  onRecordSegment={handleRecordSegment}
                  episodeKey={`${sourceKey}:${vodId}:${currentIndex}`}
                  nextUrl={currentIndex + 1 < episodes.length ? episodes[currentIndex + 1] : undefined}
                  nextEpisodeKey={currentIndex + 1 < episodes.length ? `${sourceKey}:${vodId}:${currentIndex + 1}` : undefined}
                  getRestorePosition={getRestorePosition}
                  onTimeUpdate={handleLocalProgress}
                  onPause={handleLocalProgress}
                  onEnded={handleEnded}
                  castHandoff={castHandoff}
                  hasPrevEpisode={currentIndex > 0}
                  hasNextEpisode={episodes.length > 0 && currentIndex < episodes.length - 1}
                  onPrevEpisode={() => goEpisode(currentIndex - 1)}
                  onNextEpisode={() => goEpisode(currentIndex + 1)}
                  onQuality={(height) => {
                    // 播放实测是最权威的画质来源，回写后搜索列表里该「源 + 影片」直接显示
                    if (!sourceKey || !vodId) return;
                    useAppStore.getState().setQuality({
                      [qualityKey(sourceKey, vodId)]: { height, from: 'play', timestamp: Date.now() },
                    });
                  }}
                  onRequestSwitchSource={() => setSwitchOpen(true)}
                  onNativeMediaError={
                    isPlayingPanDirectFallback ? () => setDirectFallbackFailed(true) : undefined
                  }
                />
              ) : (
                <div className="w-full h-full flex items-center justify-center p-4 text-center">
                  {detailQuery.isLoading || panPlayQuery.isLoading ? (
                    <div className="flex flex-col items-center gap-2">
                      <Spinner size="lg" />
                      {isPanMode && <p className="text-xs text-white/75">正在转存并换取夸克 4K 播放流…</p>}
                    </div>
                  ) : isPanMode && !hasPanAuth ? (
                    <p className="text-white/80 text-sm">请先在「设置 → 源管理 → 网盘源 (4K)」登录自己的夸克网盘账号</p>
                  ) : isPanMode && panStream ? (
                    <div className="space-y-3 max-w-md">
                      <p className="text-sm text-white font-medium">
                        {panAccount?.webProxyEnabled === false
                          ? '已获取夸克 4K 原画直链'
                          : directFallbackFailed
                            ? '当前浏览器暂不支持解码该原画格式'
                            : '夸克暂未提供该文件的网页转码流'}
                      </p>
                      <p className="text-xs text-white/70">
                        {panStream.filename ? `${panStream.filename} · ` : ''}
                        {panAccount?.webProxyEnabled === false
                          ? '已关闭「网页内直接播放」，请使用本地播放器打开原画：'
                          : '请使用本地播放器直接打开原画：'}
                      </p>
                      <div className="flex flex-wrap justify-center gap-2">
                        <a href={`iina://weblink?url=${encodeURIComponent(panStream.directUrl)}`} className="btn-primary btn-sm">
                          IINA 打开
                        </a>
                        <a
                          href={`infuse://x-callback-url/play?url=${encodeURIComponent(panStream.directUrl)}`}
                          className="btn-ghost btn-sm !bg-white/10 !text-white !border-white/20 hover:!bg-white/20"
                        >
                          Infuse 打开
                        </a>
                        <a
                          href={`potplayer://${panStream.directUrl}`}
                          className="btn-ghost btn-sm !bg-white/10 !text-white !border-white/20 hover:!bg-white/20"
                        >
                          PotPlayer
                        </a>
                        <button
                          type="button"
                          className="btn-ghost btn-sm !bg-white/10 !text-white !border-white/20 hover:!bg-white/20"
                          onClick={downloadPanM3u}
                        >
                          下载 .m3u
                        </button>
                        <button
                          type="button"
                          className="btn-ghost btn-sm !bg-white/10 !text-white !border-white/20 hover:!bg-white/20"
                          onClick={async () => {
                            const ok = await copyToClipboard(panStream.directUrl);
                            toast(ok ? '原画直链已复制' : '复制失败', ok ? 'success' : 'error');
                          }}
                        >
                          复制原画直链
                        </button>
                      </div>
                    </div>
                  ) : (
                    <div className="space-y-3 max-w-md">
                      <p className="text-white/80 text-sm">
                        {panPlayQuery.error instanceof Error
                          ? panPlayQuery.error.message
                          : detailQuery.isError
                            ? (detailQuery.error instanceof Error ? detailQuery.error.message : '视频加载失败，请尝试其他资源')
                            : '无可用播放地址'}
                      </p>
                      <div className="flex flex-wrap justify-center gap-2">
                        <button
                          type="button"
                          className="btn-ghost btn-sm !bg-white/10 !text-white !border-white/20 hover:!bg-white/20"
                          onClick={() => void detailQuery.refetch()}
                        >
                          重试
                        </button>
                        <button
                          type="button"
                          className="btn-primary btn-sm"
                          onClick={() => setSwitchOpen(true)}
                        >
                          切换资源
                        </button>
                      </div>
                    </div>
                  )}
                </div>
              )}
            </div>

            {isPanMode && panStream && currentUrl && (
              <div className="mt-3 rounded-lg border border-line bg-surface-raised px-3 py-2.5 flex flex-col gap-2.5 text-xs overflow-hidden">
                <div className="flex flex-col gap-2 xl:flex-row xl:items-center xl:justify-between">
                  <div className="flex items-center gap-2 min-w-0 flex-1">
                    <span className="shrink-0 whitespace-nowrap rounded bg-emerald-500/15 px-1.5 py-0.5 text-[11px] font-medium text-emerald-600 dark:text-emerald-400">
                      夸克 {activePanVariant?.label || (isPlayingPanDirectFallback ? '原画' : '4K')}
                    </span>
                    <span className="min-w-0 flex-1 truncate text-muted" title={panStream.filename}>
                      {panStream.filename}
                    </span>
                  </div>
                  <div className="flex flex-wrap items-center gap-1.5 min-w-0 xl:shrink-0">
                    <a
                      href={`iina://weblink?url=${encodeURIComponent(panStream.directUrl)}`}
                      className="btn-ghost btn-sm text-xs"
                    >
                      IINA
                    </a>
                    <a
                      href={`infuse://x-callback-url/play?url=${encodeURIComponent(panStream.directUrl)}`}
                      className="btn-ghost btn-sm text-xs"
                    >
                      Infuse
                    </a>
                    <a href={`potplayer://${panStream.directUrl}`} className="btn-ghost btn-sm text-xs">
                      PotPlayer
                    </a>
                    <button type="button" className="btn-ghost btn-sm text-xs" onClick={downloadPanM3u}>
                      导出 .m3u
                    </button>
                    <button
                      type="button"
                      className="btn-ghost btn-sm text-xs"
                      onClick={async () => {
                        const ok = await copyToClipboard(panStream.directUrl);
                        toast(ok ? '原画直链已复制' : '复制失败', ok ? 'success' : 'error');
                      }}
                    >
                      复制原画直链
                    </button>
                  </div>
                </div>
                {panAccount?.webProxyEnabled !== false && panVariants.length > 1 && (
                  <div className="flex flex-wrap items-center gap-1.5 pt-2 border-t border-line/60">
                    <span className="text-[11px] text-faint mr-1">网页画质</span>
                    {panVariants.map((variant) => {
                      const active = activePanVariant?.label === variant.label;
                      return (
                        <button
                          key={variant.label}
                          type="button"
                          onClick={() => handleSelectPanQuality(variant.label)}
                          className={cn(
                            'rounded-md px-2 py-0.5 text-[11px] font-medium transition-colors',
                            active
                              ? 'bg-accent text-on-accent'
                              : 'bg-chip text-muted hover:text-content hover:bg-hover'
                          )}
                        >
                          {variant.label}
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>
            )}

            {/* 操作栏 */}
            <div className="flex flex-wrap items-center gap-2 mt-3">
              <button
                className="btn-ghost btn-sm"
                disabled={currentIndex <= 0}
                onClick={() => goEpisode(currentIndex - 1)}
              >
                上一集
              </button>
              <button
                className="btn-ghost btn-sm"
                disabled={episodes.length === 0 || currentIndex >= episodes.length - 1}
                onClick={() => goEpisode(currentIndex + 1)}
              >
                下一集
              </button>
              <button
                className={cn('btn-ghost btn-sm', skipPanelOpen && 'border-accent/60 bg-accent/10 text-accent')}
                aria-expanded={skipPanelOpen}
                aria-haspopup="dialog"
                onClick={() => setSkipPanelOpen((v) => !v)}
                title={
                  markedCount > 0
                    ? `本剧已标记 ${markedCount} 段${skipMark?.enabled === false ? '（本剧跳过已关闭）' : ''}`
                    : '标记片头 / 中段 / 片尾，供本剧各集自动跳过'
                }
              >
                跳过标记{markedCount > 0 ? ` (${markedCount})` : ''}
                {markedCount > 0 && skipMark?.enabled === false && (
                  <span className="ml-1 inline-block size-1.5 rounded-full bg-faint" aria-label="本剧跳过已关闭" />
                )}
              </button>
              <button
                type="button"
                className={cn(
                  'hidden dark:inline-flex btn-ghost btn-sm',
                  store.ambientGlow && 'border-accent/45 bg-accent/10 text-accent'
                )}
                aria-pressed={store.ambientGlow}
                title="暗色模式下在播放器边缘呈现柔和影院氛围光"
                onClick={() => {
                  const next = !store.ambientGlow;
                  store.updateSettings({ ambientGlow: next });
                  toast(next ? '影院氛围光已开启' : '影院氛围光已关闭', 'info');
                }}
              >
                <Icon name="sparkles" className="w-3.5 h-3.5" />
                氛围光
              </button>
              <label className="flex items-center gap-1.5 text-xs text-muted ml-auto cursor-pointer">
                <input
                  type="checkbox"
                  className="h-3.5 w-3.5 accent-[#2563eb]"
                  checked={store.autoplayNext}
                  onChange={(e) => store.updateSettings({ autoplayNext: e.target.checked })}
                />
                自动连播
              </label>
            </div>

            <SkipMarkPanel
              open={skipPanelOpen}
              onClose={() => setSkipPanelOpen(false)}
              markKey={markKey}
              pendingStart={pendingStart}
              onPendingStart={setPendingStart}
              mobileMaxHeight={sheetMaxHeight}
              getPlayerClock={() => {
                const api = playerApiRef.current;
                if (!api) return null;
                return {
                  currentTime: api.getCurrentTime(),
                  duration: api.getDuration(),
                  seek: (s) => api.seek(s),
                  pause: () => api.pause(),
                  isPaused: () => api.isPaused(),
                };
              }}
            />
          </div>

          {/* 剧集侧栏 */}
          <aside className="min-w-0 bg-card border border-line rounded-xl p-3.5 h-fit shadow-sm">
            <div className="flex items-center justify-between gap-2 mb-2.5">
              <h2 className="text-sm font-semibold text-content">
                剧集列表{episodes.length > 0 && `（${episodes.length}）`}
              </h2>
              {/* 排列开关紧贴它所作用的列表：放在这里才看得出它管的是这一栏的顺序 */}
              {episodes.length > 1 && (
                <button
                  className="btn-ghost btn-sm shrink-0"
                  onClick={() => setReversed((v) => !v)}
                  aria-label={reversed ? '切换为正序排列' : '切换为倒序排列'}
                  title="调整剧集列表的排列顺序"
                >
                  <Icon
                    name="arrowDown"
                    className={cn('w-3.5 h-3.5 transition-transform', reversed && 'rotate-180')}
                  />
                  {reversed ? '正序排列' : '倒序排列'}
                </button>
              )}
            </div>
            {episodes.length === 0 ? (
              detailQuery.isLoading ? (
                <LoadingState />
              ) : (
                <EmptyState variant="plain" title={detailQuery.isError ? '获取剧集失败' : '暂无剧集信息'} />
              )
            ) : (
              <div
                className={cn(
                  'grid gap-2 max-h-[65vh] overflow-y-auto scrollbar-thin pr-1',
                  longEpisodeLabels
                    ? 'grid-cols-2 sm:grid-cols-3 lg:grid-cols-2'
                    : mediumEpisodeLabels
                      ? 'grid-cols-3 sm:grid-cols-5 lg:grid-cols-3'
                      : 'grid-cols-5 sm:grid-cols-7 lg:grid-cols-4'
                )}
              >
                {orderedEpisodes.map((realIndex) => (
                  <EpisodeButton
                    key={realIndex}
                    index={realIndex}
                    label={episodeLabels[realIndex] ?? String(realIndex + 1)}
                    active={realIndex === currentIndex}
                    dense={!longEpisodeLabels && !mediumEpisodeLabels}
                    onClick={() => goEpisode(realIndex)}
                  />
                ))}
              </div>
            )}
            <p className="hidden md:block text-[10px] text-faint mt-3 leading-relaxed">
              快捷键：空格 播放/暂停 · ←/→ 快退/快进 5s · ↑/↓ 音量 · F 全屏 · Alt+←/→ 切换集数
            </p>
          </aside>
        </div>
      </main>

      {switchOpen && (
        <SwitchSourceModal
          currentTitle={videoTitle}
          currentSourceKey={sourceKey}
          currentVodId={vodId}
          currentIndex={currentIndex}
          getCurrentTime={() => playerApiRef.current?.getCurrentTime() ?? 0}
          onClose={() => setSwitchOpen(false)}
        />
      )}
    </div>
  );
}

/** 集数按钮：激活时自动滚动进可视区（长剧列表）；优先展示源站集名 */
function EpisodeButton({
  index,
  label,
  active,
  dense,
  onClick,
}: {
  index: number;
  label: string;
  active: boolean;
  dense?: boolean;
  onClick: () => void;
}) {
  const ref = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (active) ref.current?.scrollIntoView({ block: 'nearest' });
  }, [active]);

  return (
    <button
      ref={ref}
      className={cn(
        'btn btn-sm !px-2 !gap-1 text-center truncate tabular-nums',
        active ? 'episode-active' : 'btn-ghost hover:-translate-y-0.5'
      )}
      title={episodeTooltip(label, index)}
      onClick={onClick}
    >
      {active && <EqualizerBars className={dense ? 'hidden sm:inline-flex' : undefined} />}
      <span className="truncate">{label}</span>
    </button>
  );
}

function BackButton() {
  const router = useRouter();
  return (
    <button
      className="p-2 -ml-2 rounded-md text-muted hover:text-content hover:bg-hover transition-colors"
      onClick={() => {
        if (window.history.length > 1) router.back();
        else router.push('/');
      }}
      aria-label="返回"
    >
      <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M15 19l-7-7 7-7" />
      </svg>
    </button>
  );
}

/** 首页按钮：直达首页，避免从外链进入时逐级 back */
function HomeButton() {
  return (
    <Link
      href="/"
      className="p-2 rounded-md text-muted hover:text-content hover:bg-hover transition-colors"
      aria-label="回首页"
      title="回首页"
    >
      <Icon name="home" className="w-5 h-5" />
    </Link>
  );
}
