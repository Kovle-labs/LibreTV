'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import { api } from '@/lib/client-api';
import type { SourceConfig, SearchResultItem } from '@/lib/types';
import { buildWatchUrl, cn, formatTime } from '@/lib/utils';
import { useAppStore, resolveSource } from '@/lib/store';
import { qualityKey } from '@/lib/quality';
import { useToast } from './toast';
import { Icon } from './icon';
import { EmptyState, LoadingState, Spinner } from './states';
import { Drawer } from './drawer';
import { QualityBadge } from './quality-badge';
import { useQualityProbe } from './use-quality-probe';

/**
 * 播放页换源抽屉：
 * - 与搜索详情抽屉统一为纵向来源列表，复用 Drawer（桌面右侧、手机底部可下滑）；
 * - 边搜边测速、边返回边展示，不再等最慢的源卡死整个面板；
 * - 默认保持稳定顺序不乱跳，提供显式「默认 / 按速度 / 按画质」排序；
 * - 目标源包含当前集时保留当前播放进度并用 router.replace 替换历史栈；
 * - 目标源集数不足时明确提示并让用户选择（最新一集 / 第 1 集），绝不静默跳回第 1 集。
 */

interface Candidate {
  source: SourceConfig;
  result: SearchResultItem;
  testing: boolean;
  ms?: number;
  ok?: boolean;
  episodes?: number;
  error?: string;
}

const candidateKey = (c: Candidate) => `${c.source.key}_${c.result.vodId}`;

const isCurrentCandidate = (c: Candidate, sourceKey: string, vodId: string) =>
  c.source.key === sourceKey && String(c.result.vodId) === String(vodId);

export function SwitchSourceModal({
  currentTitle,
  currentSourceKey,
  currentVodId,
  currentIndex,
  getCurrentTime,
  onClose,
}: {
  currentTitle: string;
  currentSourceKey: string;
  currentVodId: string;
  currentIndex: number;
  /** 读取当前播放秒数：换到含同一集的新源时用来延续进度 */
  getCurrentTime?: () => number;
  onClose: () => void;
}) {
  const store = useAppStore();
  const router = useRouter();
  const { toast } = useToast();

  const [candidates, setCandidates] = useState<Candidate[]>([]);
  const [searching, setSearching] = useState(true);
  const [searchedCount, setSearchedCount] = useState(0);
  const [sortMode, setSortMode] = useState<'default' | 'speed' | 'quality'>('default');
  const [filterText, setFilterText] = useState('');
  const [retestingKey, setRetestingKey] = useState('');
  /** 集数不足时的行内确认目标，避免静默跳回第 1 集 */
  const [shortConfirm, setShortConfirm] = useState<Candidate | null>(null);
  const retestAbortRef = useRef<AbortController | null>(null);

  const sources = useMemo(() => {
    const seen = new Set<string>();
    return store.selectedKeys
      .map((key) => resolveSource(store, key))
      .filter((s): s is SourceConfig => {
        if (!s || seen.has(s.key)) return false;
        seen.add(s.key);
        return true;
      });
  }, [store]);

  const { qualities, probing, probe, retry } = useQualityProbe(sources);
  const probeRef = useRef(probe);
  probeRef.current = probe;

  useEffect(() => {
    const controller = new AbortController();
    let cancelled = false;
    const seenKeys = new Set<string>();
    const title = currentTitle.trim();

    setCandidates([]);
    setSearching(true);
    setSearchedCount(0);
    setShortConfirm(null);

    const handleSourceHits = (source: SourceConfig, hits: SearchResultItem[]) => {
      if (cancelled) return;
      const exact =
        hits.find((r) => (r.name || '').trim() === title) ??
        hits.find((r) => (r.name || '').trim().startsWith(title));
      if (!exact) return;
      const key = `${source.key}_${exact.vodId}`;
      if (seenKeys.has(key)) return;
      seenKeys.add(key);

      const initial: Candidate = { source, result: exact, testing: true };
      setCandidates((prev) => {
        // 当前播放的源固定置顶，其余按返回顺序追加，不乱跳
        if (isCurrentCandidate(initial, currentSourceKey, currentVodId)) {
          return [initial, ...prev];
        }
        return [...prev, initial];
      });

      // 立刻单独测速该源并回填，不等其他源
      void api.detailSpeed(exact.vodId, source, controller.signal).then((r) => {
        if (cancelled) return;
        setCandidates((prev) =>
          prev.map((x) =>
            candidateKey(x) === key
              ? {
                  ...x,
                  testing: false,
                  ok: r.ok,
                  ms: r.ms,
                  episodes: r.detail?.episodes.length ?? 0,
                  error: r.ok ? undefined : r.error,
                }
              : x
          )
        );
        if (r.ok) probeRef.current([exact]);
      });
    };

    const sourceByKey = new Map(sources.map((s) => [s.key, s]));

    api
      .search(currentTitle, sources, store.yellowFilter, {
        signal: controller.signal,
        onSource: (outcome) => {
          if (cancelled) return;
          setSearchedCount((n) => n + 1);
          const s = sourceByKey.get(outcome.sourceKey);
          if (s && outcome.list.length > 0) handleSourceHits(s, outcome.list);
        },
      })
      .then(({ list }) => {
        if (cancelled) return;
        // 兜底：若命中非流式缓存，补扫一次返回列表
        for (const s of sources) {
          const hits = list.filter((r) => r.sourceKey === s.key);
          if (hits.length > 0) handleSourceHits(s, hits);
        }
      })
      .catch((err) => {
        const aborted = err instanceof DOMException && err.name === 'AbortError';
        if (!cancelled && !aborted) {
          toast(err instanceof Error ? err.message : '换源搜索失败', 'error');
        }
      })
      .finally(() => {
        if (!cancelled) setSearching(false);
      });

    return () => {
      cancelled = true;
      controller.abort();
      retestAbortRef.current?.abort();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [currentTitle, store.yellowFilter]);

  const displayed = useMemo(() => {
    const kw = filterText.trim().toLowerCase();
    const list = kw
      ? candidates.filter((c) => c.source.name.toLowerCase().includes(kw))
      : candidates;

    if (sortMode === 'default') return list;

    return [...list].sort((a, b) => {
      const aCur = isCurrentCandidate(a, currentSourceKey, currentVodId);
      const bCur = isCurrentCandidate(b, currentSourceKey, currentVodId);
      if (aCur !== bCur) return aCur ? -1 : 1;
      if (sortMode === 'speed') {
        const msA = a.ok ? a.ms ?? 99_999 : 99_999;
        const msB = b.ok ? b.ms ?? 99_999 : 99_999;
        return msA - msB;
      }
      const hA = qualities[qualityKey(a.source.key, a.result.vodId)]?.height ?? 0;
      const hB = qualities[qualityKey(b.source.key, b.result.vodId)]?.height ?? 0;
      return hB - hA;
    });
  }, [candidates, filterText, sortMode, currentSourceKey, currentVodId, qualities]);

  const retest = async (c: Candidate) => {
    const key = candidateKey(c);
    setRetestingKey(key);
    retestAbortRef.current?.abort();
    const controller = new AbortController();
    retestAbortRef.current = controller;
    try {
      const r = await api.detailSpeed(c.result.vodId, c.source, controller.signal);
      if (controller.signal.aborted) return;
      setCandidates((prev) =>
        prev.map((x) =>
          candidateKey(x) === key
            ? {
                ...x,
                testing: false,
                ok: r.ok,
                ms: r.ms,
                episodes: r.detail?.episodes.length ?? 0,
                error: r.ok ? undefined : r.error,
              }
            : x
        )
      );
      if (r.ok) retry([c.result]);
    } finally {
      if (retestAbortRef.current === controller) {
        retestAbortRef.current = null;
        setRetestingKey('');
      }
    }
  };

  const commitSwitch = (c: Candidate, targetIndex: number, keepPosition: boolean) => {
    const pos = keepPosition ? getCurrentTime?.() ?? 0 : 0;
    onClose();
    // 使用 replace：换源不堆积返回栈，看完后按一次返回仍能回到原搜索结果
    router.replace(
      buildWatchUrl({
        sourceKey: c.source.key,
        vodId: c.result.vodId,
        index: targetIndex,
        title: c.result.name || currentTitle,
        sourceUrl: c.source.url,
        detail: c.source.detail,
        position: keepPosition && pos > 10 ? pos : undefined,
        panProvider: c.result.pan?.provider,
        panShare: c.result.pan?.shareUrl,
        panPwd: c.result.pan?.sharePwd,
      })
    );
  };

  const handleSelectCandidate = (c: Candidate) => {
    if (isCurrentCandidate(c, currentSourceKey, currentVodId)) return;
    if (c.testing) return;
    if (!c.episodes) {
      toast('该源无可用播放资源', 'warning');
      return;
    }
    // 目标源不含当前集：先提醒，让用户决定播最新集还是从第 1 集看，而不是静默跳走
    if (currentIndex >= c.episodes) {
      setShortConfirm(c);
      return;
    }
    commitSwitch(c, currentIndex, true);
  };

  const okCount = candidates.filter((c) => c.ok).length;
  const currentPos = getCurrentTime?.() ?? 0;

  return (
    <Drawer
      open
      onClose={onClose}
      title="切换资源"
      width="max-w-lg"
      mobileFull
      subheader={
        <div className="space-y-2">
          <div className="flex items-center justify-between gap-2">
            <div className="min-w-0">
              <p className="text-xs font-medium text-content truncate">{currentTitle}</p>
              <p className="text-[11px] text-faint tabular-nums">
                {searching
                  ? `搜索中 ${searchedCount}/${sources.length} · 已找到 ${candidates.length} 个来源`
                  : `共 ${candidates.length} 个来源 · ${okCount} 个可用`}
                {currentPos > 10 && ` · 切源保留进度 ${formatTime(currentPos)}`}
              </p>
            </div>
            <div className="inline-flex shrink-0 rounded-lg border border-line bg-chip p-0.5 text-[11px]">
              {(
                [
                  ['default', '默认'],
                  ['speed', '速度'],
                  ['quality', '画质'],
                ] as const
              ).map(([mode, label]) => (
                <button
                  key={mode}
                  type="button"
                  onClick={() => setSortMode(mode)}
                  className={cn(
                    'px-2 py-0.5 rounded-md transition-colors',
                    sortMode === mode
                      ? 'bg-surface-raised text-content font-medium shadow-sm'
                      : 'text-muted hover:text-content'
                  )}
                >
                  {label}
                </button>
              ))}
            </div>
          </div>
          {candidates.length > 8 && (
            <div className="relative">
              <Icon
                name="search"
                className="w-4 h-4 text-faint absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none"
              />
              <input
                type="text"
                className="input w-full pl-8 py-1.5 text-xs"
                placeholder="筛选来源名称..."
                value={filterText}
                onChange={(e) => setFilterText(e.target.value)}
                aria-label="筛选来源"
              />
            </div>
          )}
        </div>
      }
    >
      {shortConfirm && (
        <div className="mb-3 rounded-lg border border-warning/40 bg-warning/10 p-3 space-y-2">
          <p className="text-xs text-content leading-relaxed">
            「{shortConfirm.source.name}」仅更新至第 {shortConfirm.episodes} 集，不包含当前正在看的第{' '}
            {currentIndex + 1} 集。要怎么切换？
          </p>
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              className="btn-primary btn-sm"
              onClick={() => commitSwitch(shortConfirm, Math.max(0, (shortConfirm.episodes ?? 1) - 1), false)}
            >
              播放最新第 {shortConfirm.episodes} 集
            </button>
            <button
              type="button"
              className="btn-ghost btn-sm"
              onClick={() => commitSwitch(shortConfirm, 0, false)}
            >
              从第 1 集播放
            </button>
            <button
              type="button"
              className="btn-ghost btn-sm ml-auto"
              onClick={() => setShortConfirm(null)}
            >
              取消
            </button>
          </div>
        </div>
      )}

      {candidates.length === 0 ? (
        searching ? (
          <LoadingState label={`正在搜索各来源 (${searchedCount}/${sources.length})...`} />
        ) : (
          <EmptyState variant="plain" title="其他点播源未找到同名资源" />
        )
      ) : displayed.length === 0 ? (
        <EmptyState variant="plain" title="没有匹配的来源" />
      ) : (
        <ul className="space-y-2">
          {displayed.map((c) => {
            const key = candidateKey(c);
            const isCurrent = isCurrentCandidate(c, currentSourceKey, currentVodId);
            const qKey = qualityKey(c.source.key, c.result.vodId);
            const epCount = c.episodes ?? 0;
            const hasCurrentEp = epCount > currentIndex;
            const clickable = !isCurrent && !c.testing && epCount > 0;

            return (
              <li key={key}>
                <div
                  role={clickable ? 'button' : undefined}
                  tabIndex={clickable ? 0 : undefined}
                  onClick={clickable ? () => handleSelectCandidate(c) : undefined}
                  onKeyDown={
                    clickable
                      ? (e) => {
                          if (e.key === 'Enter' || e.key === ' ') {
                            e.preventDefault();
                            handleSelectCandidate(c);
                          }
                        }
                      : undefined
                  }
                  className={cn(
                    'rounded-lg border p-3 transition-colors',
                    'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/50',
                    isCurrent
                      ? 'border-accent bg-accent/10'
                      : clickable
                        ? 'border-line bg-chip/70 hover:border-accent/60 hover:bg-hover cursor-pointer'
                        : 'border-line/70 bg-chip/40'
                  )}
                >
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-1.5 min-w-0">
                      <span className="text-sm font-medium text-content truncate">{c.source.name}</span>
                      {isCurrent && (
                        <span className="tag bg-accent/15 text-accent shrink-0">当前播放</span>
                      )}
                      {!c.testing && c.ok && (
                        <QualityBadge
                          entry={qualities[qKey]}
                          loading={probing[qKey]}
                          onRetry={() => retry([c.result])}
                        />
                      )}
                    </div>

                    <div className="flex items-center gap-2 shrink-0">
                      {c.testing ? (
                        <span className="inline-flex items-center gap-1 text-xs text-faint">
                          <Spinner size="sm" />
                          测速中
                        </span>
                      ) : c.ok ? (
                        <span
                          className={cn(
                            'text-xs tabular-nums font-medium',
                            (c.ms ?? 0) > 2000 ? 'text-warning' : 'text-success'
                          )}
                        >
                          {c.ms}ms
                        </span>
                      ) : (
                        <button
                          type="button"
                          className="btn-ghost btn-sm !py-0.5 text-xs"
                          disabled={retestingKey === key}
                          onClick={(e) => {
                            e.stopPropagation();
                            void retest(c);
                          }}
                        >
                          {retestingKey === key ? '重测中...' : '重测'}
                        </button>
                      )}
                    </div>
                  </div>

                  <div className="mt-1.5 flex items-center justify-between gap-2 text-xs">
                    {c.testing ? (
                      <span className="text-faint">正在核对集数与响应速度...</span>
                    ) : !c.ok && !epCount ? (
                      <span className="text-danger truncate" title={c.error}>
                        {c.error || '源站不可用'}
                      </span>
                    ) : epCount === 0 ? (
                      <span className="text-faint">无可用剧集</span>
                    ) : hasCurrentEp ? (
                      <span className="text-muted">
                        含第 {currentIndex + 1} 集 · 共 {epCount} 集
                        {!c.ok && <span className="text-warning ml-1.5">（测速未通过，仍可尝试）</span>}
                      </span>
                    ) : (
                      <span className="text-warning">
                        仅更新至第 {epCount} 集（不含当前第 {currentIndex + 1} 集）
                      </span>
                    )}

                    {clickable && (
                      <span className="text-accent font-medium shrink-0">
                        {hasCurrentEp ? '切换 →' : '选择集数 →'}
                      </span>
                    )}
                  </div>
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </Drawer>
  );
}
