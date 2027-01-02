'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import { api } from '@/lib/client-api';
import type { SearchResultItem, SourceConfig, VideoDetail } from '@/lib/types';
import { buildWatchUrl, cn, formatTime } from '@/lib/utils';
import { compactRemarks, formatRemarks } from '@/lib/remarks';
import { episodeTooltip, getEpisodeLabels, hasLongEpisodeLabels } from '@/lib/episode-labels';
import { qualityKey } from '@/lib/quality';
import { SmartImage } from './smart-image';
import { useAppStore, resolveSource, readQualities } from '@/lib/store';
import { useToast } from './toast';
import { addSearchHistory, db, type HistoryEntry } from '@/lib/db';
import { copyToClipboard } from '@/lib/clipboard';
import { EmptyState, ErrorState, LoadingState } from './states';
import { Drawer } from './drawer';
import { QualityBadge } from './quality-badge';
import { useQualityProbe } from './use-quality-probe';
import { Icon } from './icon';
import type { AggregatedGroup } from './video-card';

/** 长剧分段大小（超过 60 集启用分段标签，减少滚动负担） */
const EPISODE_CHUNK_SIZE = 50;

const itemKeyOf = (item: SearchResultItem) => `${item.sourceKey}_${item.vodId}`;

/**
 * 统一的「详情 + 选集 + 选源」抽屉：
 * - 复用 Drawer（桌面右侧覆盖、手机底部可下滑面板），开关对搜索结果卡片零位移；
 * - 单源与多源共用同一心智：先给「继续观看 / 立即播放」主按钮和选集，想比较/更换来源时一键切到来源列表；
 * - 来源列表探测画质只原地更新徽章，不自动跳位；用户点「按画质排序」才重排。
 */
export function DetailModal({
  group,
  sources,
  onClose,
}: {
  group: AggregatedGroup | null;
  sources?: SourceConfig[];
  onClose: () => void;
}) {
  const store = useAppStore();
  const router = useRouter();
  const { toast } = useToast();

  const [view, setView] = useState<'detail' | 'sources'>('detail');
  const [selectedItemKey, setSelectedItemKey] = useState<string>('');
  const [historyByKey, setHistoryByKey] = useState<Record<string, HistoryEntry>>({});
  const [sourceFilter, setSourceFilter] = useState('');
  const [sourceSort, setSourceSort] = useState<'default' | 'quality'>('default');
  const [descExpanded, setDescExpanded] = useState(false);

  const [detail, setDetail] = useState<VideoDetail | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [reversed, setReversed] = useState(false);
  const [chunkIndex, setChunkIndex] = useState(0);
  const [posterFailed, setPosterFailed] = useState(false);
  const [reloadNonce, setReloadNonce] = useState(0);
  const abortRef = useRef<AbortController | null>(null);

  const items = useMemo(() => group?.items ?? [], [group]);
  const multi = items.length > 1;
  const { qualities, probing, progress, prime, probe, retry } = useQualityProbe(sources);

  // 打开一部新影片时：重置面板子状态，并读取该影片各来源的观看历史，挑出最佳默认来源
  const groupKey = group?.key ?? '';
  useEffect(() => {
    if (!groupKey || items.length === 0) {
      setSelectedItemKey('');
      setHistoryByKey({});
      setView('detail');
      setSourceFilter('');
      setSourceSort('default');
      setDescExpanded(false);
      return;
    }

    setView('detail');
    setSourceFilter('');
    setSourceSort('default');
    setDescExpanded(false);
    setReversed(false);
    prime(items);

    // 先同步选一个初始来源：已缓存最高画质 > 第一条
    const cached = readQualities(items.map((i) => ({ sourceKey: i.sourceKey, vodId: i.vodId })));
    let bestItem = items[0];
    let bestHeight = cached[qualityKey(bestItem.sourceKey, bestItem.vodId)]?.height ?? 0;
    for (const candidate of items) {
      const h = cached[qualityKey(candidate.sourceKey, candidate.vodId)]?.height ?? 0;
      if (h > bestHeight) {
        bestHeight = h;
        bestItem = candidate;
      }
    }
    setSelectedItemKey(itemKeyOf(bestItem));

    // 异步查观看历史：若曾看过某个来源，优先切回最近看过的来源（仅在用户尚未手动切换时）
    let cancelled = false;
    const ids = items.map(itemKeyOf);
    db.history
      .bulkGet(ids)
      .then((records) => {
        if (cancelled) return;
        const map: Record<string, HistoryEntry> = {};
        let latest: HistoryEntry | undefined;
        for (const rec of records) {
          if (!rec) continue;
          map[rec.id] = rec;
          if (!latest || rec.timestamp > latest.timestamp) latest = rec;
        }
        setHistoryByKey(map);
        if (latest) {
          setSelectedItemKey((prev) => (prev === itemKeyOf(bestItem) ? latest!.id : prev));
        }
      })
      .catch(() => {});

    return () => {
      cancelled = true;
    };
    // 只在新影片打开时重算默认选中项，流式新源抵达不打断用户当前选择
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [groupKey]);

  // 切到「来源列表」视图时启动画质探测（流式新到的来源也补探）
  const itemsSignature = useMemo(() => items.map(itemKeyOf).join(','), [items]);
  useEffect(() => {
    if (!group || view !== 'sources' || group.isPan) return;
    if (items.length > 0) probe(items);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [view, groupKey, itemsSignature]);

  const activeItem: SearchResultItem | null = useMemo(() => {
    if (items.length === 0) return null;
    return items.find((i) => itemKeyOf(i) === selectedItemKey) ?? items[0];
  }, [items, selectedItemKey]);

  const activeKey = activeItem ? itemKeyOf(activeItem) : '';
  const activeHistory = activeKey ? historyByKey[activeKey] : undefined;

  useEffect(() => {
    setPosterFailed(false);
  }, [activeItem?.pic, store.imageProxyMode, store.customImageProxy]);

  // 拉取当前选中来源的详情与剧集
  useEffect(() => {
    if (!activeItem) {
      setDetail(null);
      setError('');
      return;
    }
    setLoading(true);
    setError('');
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;

    if (activeItem.pan) {
      const cookie = store.panAccounts[activeItem.pan.provider]?.cookie || '';
      if (!cookie) {
        setLoading(false);
        setDetail(null);
        setError('请先在「设置 → 源管理 → 网盘源 (4K)」中登录自己的夸克网盘账号');
        return;
      }
      api
        .panDetail(
          {
            provider: activeItem.pan.provider,
            shareUrl: activeItem.pan.shareUrl,
            sharePwd: activeItem.pan.sharePwd,
            sourceKey: activeItem.sourceKey,
            sourceName: activeItem.sourceName,
            title: activeItem.name,
          },
          cookie,
          controller.signal
        )
        .then((d) => setDetail(d))
        .catch((err) => {
          if (err instanceof DOMException && err.name === 'AbortError') return;
          setDetail(null);
          setError(err instanceof Error ? err.message : '解析网盘资源失败');
        })
        .finally(() => setLoading(false));
      return () => controller.abort();
    }

    const source = resolveSource(store, activeItem.sourceKey, {
      url: activeItem.sourceUrl,
      name: activeItem.sourceName,
    });
    if (!source) {
      setLoading(false);
      setDetail(null);
      setError('点播源配置不存在（可能已被删除），请在设置中重新添加');
      return;
    }
    api
      .detail(activeItem.vodId, source, controller.signal)
      .then((d) => setDetail(d))
      .catch((err) => {
        if (err instanceof DOMException && err.name === 'AbortError') return;
        setDetail(null);
        setError(err instanceof Error ? err.message : '获取详情失败');
      })
      .finally(() => setLoading(false));
    return () => controller.abort();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeKey, reloadNonce]);

  const totalEpisodes = detail?.episodes.length ?? 0;
  const useChunks = totalEpisodes > 60;
  const chunkCount = useChunks ? Math.ceil(totalEpisodes / EPISODE_CHUNK_SIZE) : 1;

  // 默认定位到上次观看的那一集所在分段
  useEffect(() => {
    if (!useChunks) {
      setChunkIndex(0);
      return;
    }
    const target = activeHistory?.episodeIndex ?? 0;
    const clamped = Math.min(Math.max(target, 0), Math.max(0, totalEpisodes - 1));
    setChunkIndex(Math.floor(clamped / EPISODE_CHUNK_SIZE));
  }, [activeKey, totalEpisodes, useChunks, activeHistory?.episodeIndex]);

  const labels = useMemo(
    () => (detail ? getEpisodeLabels(detail.episodes, detail.episodeItems) : []),
    [detail]
  );
  const longLabels = useMemo(
    () => hasLongEpisodeLabels(labels) || labels.some((l) => l.length > 5),
    [labels]
  );
  const mediumLabels = useMemo(
    () => !longLabels && labels.some((l) => l.length > 3),
    [labels, longLabels]
  );

  const visibleEpisodeIndices = useMemo(() => {
    if (!detail) return [];
    const all = detail.episodes.map((_, i) => i);
    if (!useChunks) return reversed ? [...all].reverse() : all;
    const start = chunkIndex * EPISODE_CHUNK_SIZE;
    const end = Math.min(totalEpisodes, start + EPISODE_CHUNK_SIZE);
    const slice = all.slice(start, end);
    return reversed ? [...slice].reverse() : slice;
  }, [detail, useChunks, chunkIndex, totalEpisodes, reversed]);

  // 来源列表：默认严格按稳定顺序，绝不因画质探测返回而跳位；用户主动点「按画质」才排序
  const displayedSources = useMemo(() => {
    const kw = sourceFilter.trim().toLowerCase();
    const filtered = kw
      ? items.filter((i) => i.sourceName.toLowerCase().includes(kw))
      : items;
    if (sourceSort === 'default') return filtered;
    const heightOf = (item: SearchResultItem) =>
      qualities[qualityKey(item.sourceKey, item.vodId)]?.height ?? 0;
    return filtered
      .map((item, idx) => ({ item, idx }))
      .sort((a, b) => heightOf(b.item) - heightOf(a.item) || a.idx - b.idx)
      .map((e) => e.item);
  }, [items, sourceFilter, sourceSort, qualities]);

  const play = (index: number) => {
    if (!detail || !activeItem) return;
    const hasEpisode = Boolean(detail.episodes[index] || detail.episodeItems?.[index]?.panFile);
    if (!hasEpisode) return;
    addSearchHistory(activeItem.name).catch(() => {});
    onClose();
    router.push(
      buildWatchUrl({
        sourceKey: activeItem.sourceKey,
        vodId: activeItem.vodId,
        index,
        title: activeItem.name,
        sourceUrl: activeItem.sourceUrl,
        panProvider: activeItem.pan?.provider,
        panShare: activeItem.pan?.shareUrl,
        panPwd: activeItem.pan?.sharePwd,
      })
    );
  };

  const copyLinks = async () => {
    if (!detail) return;
    const ok = await copyToClipboard(detail.episodes.join('\n'));
    if (ok) toast('播放链接已复制', 'success');
    else toast('复制失败，请检查浏览器权限', 'error');
  };

  const info = detail?.videoInfo;
  const remarks = formatRemarks(info?.remarks ?? activeItem?.remarks);
  const metaRows = [
    info?.typeName && ['类型', info.typeName],
    info?.year && ['年份', info.year],
    info?.area && ['地区', info.area],
    info?.director && ['导演', info.director],
    info?.actor && ['主演', info.actor],
    remarks && ['状态', remarks],
  ].filter(Boolean) as [string, string][];

  const resumeIndex =
    activeHistory && totalEpisodes > 0
      ? Math.min(Math.max(activeHistory.episodeIndex, 0), totalEpisodes - 1)
      : 0;
  const hasResume = Boolean(activeHistory && totalEpisodes > 0);
  const resumeLabel = hasResume
    ? `继续观看 · 第 ${resumeIndex + 1} 集${
        activeHistory!.playbackPosition > 10 ? `（${formatTime(activeHistory!.playbackPosition)}）` : ''
      }`
    : totalEpisodes === 1
      ? '立即播放'
      : '播放第 1 集';

  const activeQualityKey =
    activeItem && !activeItem.pan ? qualityKey(activeItem.sourceKey, activeItem.vodId) : undefined;

  return (
    <Drawer
      open={Boolean(group)}
      onClose={onClose}
      title={group?.name ?? ''}
      width="max-w-xl"
      mobileFull
      resetScrollKey={`${groupKey}:${view}`}
      subheader={
        activeItem ? (
          <div className="flex items-center justify-between gap-2 min-w-0">
            <div className="flex items-center gap-1.5 min-w-0 flex-1">
              <span className="text-xs text-faint shrink-0 whitespace-nowrap">来源</span>
              <span className="text-xs font-semibold text-content truncate" title={activeItem.sourceName}>
                {activeItem.sourceName}
              </span>
              {activeItem.pan && (
                <span className="tag bg-emerald-500/15 text-emerald-600 dark:text-emerald-400 shrink-0">
                  网盘 4K
                </span>
              )}
              {activeQualityKey && (
                <QualityBadge
                  entry={qualities[activeQualityKey]}
                  loading={probing[activeQualityKey]}
                  onRetry={() => retry([activeItem])}
                  className="shrink-0"
                />
              )}
            </div>
            {multi && (
              <button
                type="button"
                className={cn(
                  'shrink-0 whitespace-nowrap inline-flex items-center gap-1 rounded-full border px-2.5 py-1 text-xs font-medium transition-all duration-150 active:scale-95',
                  view === 'sources'
                    ? 'border-accent bg-accent/15 text-accent'
                    : 'border-line bg-chip text-content hover:border-accent hover:text-accent'
                )}
                onClick={() => setView((v) => (v === 'detail' ? 'sources' : 'detail'))}
              >
                {view === 'sources' ? '← 返回剧集' : `全部来源 (${items.length})`}
              </button>
            )}
          </div>
        ) : undefined
      }
    >
      {view === 'sources' && multi ? (
        <div key="sources-pane" className="space-y-3 animate-spring-pop">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="text-xs text-faint tabular-nums">
              {progress.total > 0 && progress.done < progress.total
                ? `画质探测中 ${progress.done}/${progress.total}`
                : progress.best
                  ? `共 ${items.length} 个来源 · 最高 ${progress.best}`
                  : `共 ${items.length} 个来源`}
            </div>
            <div className="inline-flex rounded-lg border border-line bg-chip p-0.5 text-xs">
              <button
                type="button"
                onClick={() => setSourceSort('default')}
                className={cn(
                  'px-2 py-0.5 rounded-md transition-colors',
                  sourceSort === 'default' ? 'bg-surface-raised text-content font-medium shadow-sm' : 'text-muted hover:text-content'
                )}
              >
                默认顺序
              </button>
              <button
                type="button"
                onClick={() => setSourceSort('quality')}
                className={cn(
                  'px-2 py-0.5 rounded-md transition-colors',
                  sourceSort === 'quality' ? 'bg-surface-raised text-content font-medium shadow-sm' : 'text-muted hover:text-content'
                )}
              >
                按画质排序
              </button>
            </div>
          </div>

          {items.length > 8 && (
            <div className="relative">
              <Icon
                name="search"
                className="w-4 h-4 text-faint absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none"
              />
              <input
                type="text"
                className="input w-full pl-8 py-1.5 text-xs"
                placeholder="筛选来源名称..."
                value={sourceFilter}
                onChange={(e) => setSourceFilter(e.target.value)}
                aria-label="筛选来源"
              />
            </div>
          )}

          {displayedSources.length === 0 ? (
            <EmptyState variant="plain" title="没有匹配的来源" />
          ) : (
            <ul className="space-y-1.5">
              {displayedSources.map((candidate, idx) => {
                const cKey = itemKeyOf(candidate);
                const qKey = qualityKey(candidate.sourceKey, candidate.vodId);
                const isSelected = cKey === activeKey;
                const hist = historyByKey[cKey];
                const epLabel = compactRemarks(candidate.remarks);
                const panTag = candidate.pan
                  ? candidate.pan.qualityTags?.join(' ') || `#${candidate.vodId.replace(/^quark_/, '').slice(0, 6) || idx + 1}`
                  : undefined;
                return (
                  <li key={cKey}>
                    <div
                      role="button"
                      tabIndex={0}
                      className={cn(
                        'flex w-full items-center gap-2 rounded-lg border px-3 py-2.5 text-xs transition-colors cursor-pointer',
                        'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/50',
                        isSelected
                          ? 'border-accent bg-accent/10'
                          : 'border-line bg-chip/70 hover:border-accent/60 hover:bg-hover'
                      )}
                      onClick={() => {
                        setSelectedItemKey(cKey);
                        setView('detail');
                      }}
                      onKeyDown={(e) => {
                        if (e.key !== 'Enter' && e.key !== ' ') return;
                        e.preventDefault();
                        setSelectedItemKey(cKey);
                        setView('detail');
                      }}
                    >
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-1.5 min-w-0">
                          <span className="font-medium text-content truncate">
                            {candidate.pan ? `${candidate.sourceName} · 分享 ${idx + 1}` : candidate.sourceName}
                          </span>
                          {isSelected && (
                            <span className="tag bg-accent/15 text-accent shrink-0">当前</span>
                          )}
                          {hist && (
                            <span className="tag bg-emerald-500/15 text-emerald-600 dark:text-emerald-400 shrink-0">
                              上次看到第 {hist.episodeIndex + 1} 集
                            </span>
                          )}
                        </div>
                      </div>
                      {candidate.pan ? (
                        <span className="tag bg-emerald-500/15 text-emerald-600 dark:text-emerald-400 shrink-0">
                          {panTag}
                        </span>
                      ) : (
                        <QualityBadge
                          entry={qualities[qKey]}
                          loading={probing[qKey]}
                          onRetry={() => retry([candidate])}
                          className="min-w-[3.25rem] justify-center tabular-nums"
                        />
                      )}
                      {epLabel && !candidate.pan && (
                        <span className="text-faint shrink-0 tabular-nums">{epLabel}</span>
                      )}
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      ) : (
        <div key="detail-pane" className="space-y-4 animate-page-enter">
          {loading && <LoadingState label="正在获取剧集信息..." />}

          {!loading && error && (
            <div className="space-y-3">
              <ErrorState
                message={error || '获取失败'}
                onRetry={() => setReloadNonce((n) => n + 1)}
              />
              {multi && (
                <div className="flex justify-center">
                  <button
                    type="button"
                    className="btn-primary btn-sm"
                    onClick={() => setView('sources')}
                  >
                    切换其他来源（共 {items.length} 个）
                  </button>
                </div>
              )}
            </div>
          )}

          {!loading && !error && detail && activeItem && (
            <>
              {/* 顶部摘要：封面 + 关键信息 + 两行可展开简介 */}
              <div className="flex gap-3.5">
                {activeItem.pic && !posterFailed && (
                  <SmartImage
                    url={activeItem.pic}
                    mode={store.imageProxyMode}
                    customProxy={store.customImageProxy}
                    alt={activeItem.name}
                    className="w-20 sm:w-28 aspect-[2/3] object-cover rounded-lg bg-chip shrink-0 self-start"
                    loading="eager"
                    onExhausted={() => setPosterFailed(true)}
                  />
                )}
                <div className="min-w-0 flex-1 space-y-2">
                  {metaRows.length > 0 && (
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-x-4 gap-y-1 text-xs">
                      {metaRows.map(([k, v]) => (
                        <div key={k} className="truncate" title={`${k}: ${v}`}>
                          <span className="text-faint">{k}：</span>
                          <span className="text-content">{v}</span>
                        </div>
                      ))}
                    </div>
                  )}
                  {info?.desc && (
                    <div>
                      <p
                        className={cn(
                          'text-xs text-muted leading-relaxed',
                          !descExpanded && 'line-clamp-2'
                        )}
                      >
                        {info.desc}
                      </p>
                      {info.desc.length > 60 && (
                        <button
                          type="button"
                          className="text-[11px] text-accent hover:underline mt-0.5"
                          onClick={() => setDescExpanded((v) => !v)}
                        >
                          {descExpanded ? '收起简介' : '展开简介'}
                        </button>
                      )}
                    </div>
                  )}
                </div>
              </div>

              {totalEpisodes > 0 ? (
                <>
                  {/* 主操作行：永远把「继续观看 / 立即播放」作为唯一主按钮 */}
                  <div className="flex flex-wrap items-center gap-2">
                    <button
                      type="button"
                      className="btn-primary flex-1 sm:flex-initial justify-center"
                      onClick={() => play(hasResume ? resumeIndex : 0)}
                    >
                      <svg className="w-4 h-4 shrink-0" fill="currentColor" viewBox="0 0 24 24" aria-hidden>
                        <path d="M8 5v14l11-7z" />
                      </svg>
                      {resumeLabel}
                    </button>
                    {multi && (
                      <button
                        type="button"
                        className="btn-ghost btn-sm"
                        onClick={() => setView('sources')}
                      >
                        换源
                      </button>
                    )}
                    <button
                      type="button"
                      className="btn-ghost btn-sm ml-auto"
                      onClick={copyLinks}
                      title="复制全部剧集播放链接"
                    >
                      复制链接
                    </button>
                  </div>

                  {/* 选集区 */}
                  <div className="pt-2 border-t border-line/70 space-y-2.5">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="text-xs font-medium text-content">
                        剧集列表（共 {totalEpisodes} 集）
                      </span>
                      {totalEpisodes > 1 && (
                        <button
                          type="button"
                          className="btn-ghost btn-sm"
                          onClick={() => setReversed((v) => !v)}
                          aria-label={reversed ? '切换为正序排列' : '切换为倒序排列'}
                        >
                          <Icon
                            name="arrowDown"
                            className={cn('w-3.5 h-3.5 transition-transform', reversed && 'rotate-180')}
                          />
                          {reversed ? '正序' : '倒序'}
                        </button>
                      )}
                    </div>

                    {useChunks && (
                      <div className="flex gap-1.5 overflow-x-auto pb-1 scrollbar-thin">
                        {Array.from({ length: chunkCount }, (_, idx) => {
                          const start = idx * EPISODE_CHUNK_SIZE + 1;
                          const end = Math.min(totalEpisodes, (idx + 1) * EPISODE_CHUNK_SIZE);
                          return (
                            <button
                              key={idx}
                              type="button"
                              onClick={() => setChunkIndex(idx)}
                              className={cn(
                                'shrink-0 px-2.5 py-1 rounded-full text-xs border transition-colors',
                                chunkIndex === idx
                                  ? 'border-accent bg-accent/15 text-accent font-medium'
                                  : 'border-line bg-chip text-muted hover:text-content'
                              )}
                            >
                              {start}-{end}
                            </button>
                          );
                        })}
                      </div>
                    )}

                    <div
                      className={cn(
                        'grid gap-2',
                        longLabels
                          ? 'grid-cols-2 sm:grid-cols-3'
                          : mediumLabels
                            ? 'grid-cols-3 sm:grid-cols-4'
                            : 'grid-cols-4 sm:grid-cols-6'
                      )}
                    >
                      {visibleEpisodeIndices.map((realIndex) => {
                        const label = labels[realIndex] ?? String(realIndex + 1);
                        const isWatched = hasResume && realIndex === resumeIndex;
                        return (
                          <button
                            key={realIndex}
                            type="button"
                            className={cn(
                              'btn-sm !px-1.5 text-center truncate',
                              isWatched ? 'episode-active' : 'btn-ghost'
                            )}
                            onClick={() => play(realIndex)}
                            title={episodeTooltip(label, realIndex)}
                          >
                            {label}
                          </button>
                        );
                      })}
                    </div>
                  </div>
                </>
              ) : (
                <EmptyState
                  icon="alert"
                  title="未找到播放资源"
                  description={multi ? '当前来源暂无可播剧集，可以切换到其他来源试试' : '该视频可能暂时无法播放，请尝试其他视频'}
                  action={
                    multi ? (
                      <button type="button" className="btn-primary btn-sm" onClick={() => setView('sources')}>
                        切换其他来源
                      </button>
                    ) : undefined
                  }
                />
              )}
            </>
          )}
        </div>
      )}
    </Drawer>
  );
}
