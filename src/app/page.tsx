'use client';

import { Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import { useQuery } from '@tanstack/react-query';
import { useLiveQuery } from 'dexie-react-hooks';
import { Header } from '@/components/header';
import { RecommendSection } from '@/components/douban-section';
import { DetailModal } from '@/components/detail-modal';
import { AggregatedCard, aggregateResults, type AggregatedGroup } from '@/components/video-card';
import { useAppStore, resolveSource, isInDisabledSubscription, isSourceDisabled } from '@/lib/store';
import { api } from '@/lib/client-api';
import type { SourceSearchOutcome } from '@/lib/types';
import { SearchHistoryDropdown, useSearchHistory } from '@/components/search-history';
import { buildWatchUrl, cn, formatDisableTtl, formatTime, validateSourceUrl } from '@/lib/utils';
import { useToast } from '@/components/toast';
import { EmptyState, ErrorState } from '@/components/states';
import { Icon } from '@/components/icon';
import { Dropdown } from '@/components/dropdown';
import { Drawer } from '@/components/drawer';
import { SiteFooter } from '@/components/site-footer';
import { SmartImage } from '@/components/smart-image';
import { db, type HistoryEntry } from '@/lib/db';
import {
  applySearchFilters,
  buildFilterOptions,
  DEFAULT_SEARCH_FILTERS,
  hasActiveSearchFilters,
  type SearchFilterState,
  type SortOrder,
  type StatusFilter,
} from '@/lib/search-filters';

/**
 * 首页：搜索（URL ?s= 驱动，筛选同步 URL 可后退/分享）+ 继续观看 + 豆瓣推荐。
 * 搜索状态由 React Query 管理，失败源在结果区顶部以非阻塞方式展示。
 */
const RESULT_PAGE_SIZE = 60;
const VISIBLE_COUNT_STORAGE_PREFIX = 'libretv:visible-count:';

function parseStatus(raw: string | null): StatusFilter {
  return raw === 'completed' || raw === 'ongoing' ? raw : 'all';
}

function parseSort(raw: string | null): SortOrder {
  return raw === 'year' || raw === 'episodes' ? raw : 'default';
}

export default function HomePage() {
  return (
    <Suspense>
      <HomeContent />
    </Suspense>
  );
}

function HomeContent() {
  const searchParams = useSearchParams();
  const router = useRouter();
  const { toast } = useToast();
  const urlQuery = searchParams.get('s') || '';

  // 精确订阅所需字段：无关 store 变化不触发首页整树重渲染
  const customAPIs = useAppStore((s) => s.customAPIs);
  const envSources = useAppStore((s) => s.envSources);
  const selectedKeys = useAppStore((s) => s.selectedKeys);
  const yellowFilter = useAppStore((s) => s.yellowFilter);
  const sourceHealth = useAppStore((s) => s.sourceHealth);
  const subscriptions = useAppStore((s) => s.subscriptions);
  const panSearchSources = useAppStore((s) => s.panSearchSources);

  const [input, setInput] = useState(urlQuery);
  /** 详情抽屉绑定稳定 group.key，流式搜索新源抵达时实时更新来源列表而不关闭面板 */
  const [detailGroupKey, setDetailGroupKey] = useState<string | null>(null);
  const [mobileFilterOpen, setMobileFilterOpen] = useState(false);
  /** 流式搜索中已结算的源（data 就绪前用于增量渲染） */
  const [streamedOutcomes, setStreamedOutcomes] = useState<SourceSearchOutcome[]>([]);
  const inputRef = useRef<HTMLInputElement>(null);

  // URL 驱动搜索：?s= 变化时同步输入框（返回首页时清空残留的搜索词）
  useEffect(() => {
    setInput(urlQuery);
  }, [urlQuery]);

  // 筛选与排序全部派生自 URL：进播放页再返回时自动保留筛选状态
  const filters: SearchFilterState = useMemo(
    () => ({
      source: searchParams.get('src') || 'all',
      year: searchParams.get('year') || 'all',
      typeName: searchParams.get('type') || 'all',
      status: parseStatus(searchParams.get('status')),
      sort: parseSort(searchParams.get('sort')),
    }),
    [searchParams]
  );

  const activeFilterCount = useMemo(() => {
    let n = 0;
    if (filters.source !== 'all') n++;
    if (filters.year !== 'all') n++;
    if (filters.typeName !== 'all') n++;
    if (filters.status !== 'all') n++;
    return n;
  }, [filters]);

  const setUrlFilters = useCallback(
    (next: SearchFilterState) => {
      const sp = new URLSearchParams();
      if (urlQuery) sp.set('s', urlQuery);
      if (next.source !== 'all') sp.set('src', next.source);
      if (next.year !== 'all') sp.set('year', next.year);
      if (next.typeName !== 'all') sp.set('type', next.typeName);
      if (next.status !== 'all') sp.set('status', next.status);
      if (next.sort !== 'default') sp.set('sort', next.sort);
      router.replace(`/?${sp.toString()}`, { scroll: false });
    },
    [router, urlQuery]
  );

  const updateFilter = useCallback(
    <K extends keyof SearchFilterState>(key: K, value: SearchFilterState[K]) => {
      setUrlFilters({ ...filters, [key]: value });
    },
    [filters, setUrlFilters]
  );

  const resetFilters = useCallback(() => {
    setUrlFilters(DEFAULT_SEARCH_FILTERS);
  }, [setUrlFilters]);

  // 源名回显：失败/停用提示里显示友好名称而非裸 key
  const sourceName = (key: string) =>
    customAPIs.find((a) => a.key === key)?.name ??
    envSources.find((a) => a.key === key)?.name ??
    panSearchSources.find((p) => p.key === key)?.name ??
    key;

  const querySources = useMemo(() => {
    const seen = new Set<string>();
    return selectedKeys
      .map((key) => resolveSource({ customAPIs, envSources }, key))
      .filter((s): s is NonNullable<typeof s> => {
        if (!s || !validateSourceUrl(s.url) || seen.has(s.key)) return false;
        seen.add(s.key);
        return true;
      })
      .filter((s) => !isInDisabledSubscription({ subscriptions }, s.key));
  }, [customAPIs, envSources, selectedKeys, subscriptions]);

  const enabledPanSources = useMemo(
    () => panSearchSources.filter((s) => s.enabled && validateSourceUrl(s.url)),
    [panSearchSources]
  );

  const totalSearchSources = querySources.length + enabledPanSources.length;

  const querySourceSignature = useMemo(
    () =>
      [
        ...querySources.map((s) => `${s.key}:${s.url}`),
        ...enabledPanSources.map((s) => `pan:${s.key}:${s.url}`),
      ].join('|'),
    [querySources, enabledPanSources]
  );

  const disabledSources = useMemo(
    () => selectedKeys.filter((key) => isSourceDisabled({ sourceHealth }, key)),
    [selectedKeys, sourceHealth]
  );

  const offSubscriptionSources = useMemo(
    () =>
      selectedKeys.filter(
        (key) => !isSourceDisabled({ sourceHealth }, key) && isInDisabledSubscription({ subscriptions }, key)
      ),
    [selectedKeys, sourceHealth, subscriptions]
  );

  const searchQuery = useQuery({
    queryKey: ['search', urlQuery, querySourceSignature, yellowFilter],
    queryFn: ({ signal }) => {
      setStreamedOutcomes([]);
      const sources = querySources.filter(
        (s) => !isSourceDisabled({ sourceHealth: useAppStore.getState().sourceHealth }, s.key)
      );
      if (sources.length === 0 && enabledPanSources.length === 0) return { list: [], failures: [] };
      return api.search(urlQuery.slice(0, 100), sources, yellowFilter, {
        signal,
        panSources: enabledPanSources,
        onSource: (outcome) => {
          setStreamedOutcomes((prev) => [...prev, outcome]);
          if (enabledPanSources.some((p) => p.key === outcome.sourceKey)) return;
          for (const ev of useAppStore.getState().recordSourceHealth([outcome])) {
            toast(
              ev.permanent
                ? `「${sourceName(ev.key)}」多次失败，已停止参与搜索，可在设置中恢复`
                : `「${sourceName(ev.key)}」连续超时/失败，已停用 ${formatDisableTtl(ev.ttlMs ?? 0)}`,
              'warning'
            );
          }
        },
      });
    },
    enabled: Boolean(urlQuery) && totalSearchSources > 0,
    staleTime: 300_000,
  });

  const searchHistory = useSearchHistory(input);

  const runSearch = (q: string) => {
    const query = q.trim().slice(0, 100);
    if (!query) {
      toast('请输入搜索内容', 'info');
      inputRef.current?.focus();
      return;
    }
    if (totalSearchSources === 0) {
      toast('请先在设置中添加并勾选点播源或网盘搜索源', 'warning');
      return;
    }
    // 发起新搜索时回到顶部，避免从靠下的推荐点进搜索后首屏停在中段结果
    router.push(`/?s=${encodeURIComponent(query)}`);
    window.scrollTo({ top: 0, behavior: 'auto' });
    searchHistory.record(query);
  };

  const pickHistory = (text: string) => {
    setInput(text);
    searchHistory.close();
    runSearch(text);
  };

  const isSearching = Boolean(urlQuery) && searchQuery.isFetching && !searchQuery.data;
  const streamedList = useMemo(
    () => streamedOutcomes.flatMap((o) => o.list),
    [streamedOutcomes]
  );
  const list = useMemo(
    () => searchQuery.data?.list ?? (isSearching ? streamedList : []),
    [searchQuery.data, isSearching, streamedList]
  );
  const failures =
    searchQuery.data?.failures ??
    streamedOutcomes
      .filter((o) => !o.ok)
      .map((o) => ({ sourceKey: o.sourceKey, error: o.error || '请求失败', timedOut: o.timedOut }));

  const groups = useMemo(() => aggregateResults(list), [list]);

  // 来源选项合并点播源与网盘源名称，避免网盘源只显示裸 key
  const allNamedSources = useMemo(
    () => [
      ...querySources.map((s) => ({ key: s.key, name: s.name })),
      ...enabledPanSources.map((p) => ({ key: p.key, name: p.name })),
    ],
    [querySources, enabledPanSources]
  );
  const filterOptions = useMemo(() => buildFilterOptions(groups, allNamedSources), [groups, allNamedSources]);
  const filteredGroups = useMemo(() => applySearchFilters(groups, filters), [groups, filters]);
  const filtersActive = hasActiveSearchFilters(filters);

  // 分批渲染：按当前搜索+筛选条件在 sessionStorage 记住展开批数，从播放页返回时不再退回前 60 部
  const visibleStorageKey = useMemo(
    () =>
      urlQuery
        ? `${VISIBLE_COUNT_STORAGE_PREFIX}${urlQuery}|${filters.source}|${filters.year}|${filters.typeName}|${filters.status}|${filters.sort}`
        : '',
    [urlQuery, filters]
  );
  const [visibleCount, setVisibleCount] = useState(RESULT_PAGE_SIZE);

  useEffect(() => {
    if (!visibleStorageKey) {
      setVisibleCount(RESULT_PAGE_SIZE);
      return;
    }
    try {
      const saved = parseInt(sessionStorage.getItem(visibleStorageKey) || '', 10);
      setVisibleCount(Number.isFinite(saved) && saved > RESULT_PAGE_SIZE ? saved : RESULT_PAGE_SIZE);
    } catch {
      setVisibleCount(RESULT_PAGE_SIZE);
    }
  }, [visibleStorageKey]);

  const loadMore = () => {
    setVisibleCount((prev) => {
      const next = prev + RESULT_PAGE_SIZE;
      if (visibleStorageKey) {
        try {
          sessionStorage.setItem(visibleStorageKey, String(next));
        } catch {
          /* 忽略存储受限 */
        }
      }
      return next;
    });
  };

  const visibleGroups = useMemo(() => filteredGroups.slice(0, visibleCount), [filteredGroups, visibleCount]);

  // 当前打开详情抽屉的影片分组：从 filteredGroups / groups 实时取最新数据
  const activeDetailGroup: AggregatedGroup | null = useMemo(() => {
    if (!detailGroupKey) return null;
    return (
      filteredGroups.find((g) => g.key === detailGroupKey) ??
      groups.find((g) => g.key === detailGroupKey) ??
      null
    );
  }, [detailGroupKey, filteredGroups, groups]);

  return (
    <div className="min-h-screen flex flex-col">
      <Header />

      <main className="relative flex-1 max-w-6xl w-full mx-auto px-4 py-6">
        {/* 首屏氛围渐变 */}
        {!urlQuery && (
          <div
            aria-hidden
            className="pointer-events-none absolute inset-x-0 top-0 h-[420px] -z-10"
            style={{
              background:
                'radial-gradient(60% 60% at 50% 0%, rgba(35,173,229,0.10) 0%, rgba(35,173,229,0.03) 45%, transparent 75%)',
            }}
          />
        )}

        {/* 搜索区 */}
        <section className={cn('flex flex-col items-center', urlQuery ? 'mb-6' : 'mt-6 sm:mt-10 mb-8')}>
          {!urlQuery && (
            <header className="text-center mb-5 space-y-2">
              <h1 className="text-4xl sm:text-5xl font-extrabold tracking-tight brand-gradient">LibreTV</h1>
              {totalSearchSources > 0 && (
                <p className="inline-flex items-center gap-2 text-xs text-muted">
                  <span className="inline-block w-1.5 h-1.5 rounded-full bg-success shadow-[0_0_8px_rgb(var(--c-success))]" />
                  <span>
                    {querySources.length} 个点播源
                    {enabledPanSources.length > 0 ? ` · ${enabledPanSources.length} 个网盘 4K 源已就绪` : '已就绪'}
                  </span>
                </p>
              )}
            </header>
          )}
          {urlQuery && <h1 className="sr-only">LibreTV 视频搜索</h1>}
          <div ref={searchHistory.containerRef} className="relative w-full max-w-2xl">
            <form
              className="w-full"
              onSubmit={(e) => {
                e.preventDefault();
                runSearch(input);
              }}
            >
              <div
                className={cn(
                  'flex items-stretch min-h-12 pl-4 border shadow-md',
                  'transition-all duration-200',
                  searchHistory.visible
                    ? 'rounded-t-2xl rounded-b-none border-accent border-b-line bg-surface-raised'
                    : 'rounded-2xl border-line glass-surface focus-within:border-accent focus-within:ring-2 focus-within:ring-accent/25 focus-within:-translate-y-0.5'
                )}
              >
                <input
                  ref={inputRef}
                  className="flex-1 min-w-0 pr-2 bg-transparent text-sm text-content placeholder:text-faint focus:outline-none"
                  placeholder="输入影片名称..."
                  value={input}
                  maxLength={100}
                  onChange={(e) => {
                    setInput(e.target.value);
                    searchHistory.resetActive();
                  }}
                  onFocus={searchHistory.onFocus}
                  onKeyDown={(e) => searchHistory.onKeyDown(e, pickHistory)}
                  role="combobox"
                  aria-label="搜索影片"
                  aria-expanded={searchHistory.visible}
                  aria-controls="home-search-history"
                  aria-autocomplete="list"
                  aria-activedescendant={
                    searchHistory.visible && searchHistory.activeIndex >= 0
                      ? `home-search-history-${searchHistory.activeIndex}`
                      : undefined
                  }
                />
                {input && (
                  <button
                    type="button"
                    className="shrink-0 self-center mr-1 p-1.5 rounded-full text-faint hover:text-content hover:bg-hover transition-colors"
                    onClick={() => {
                      setInput('');
                      searchHistory.resetActive();
                      inputRef.current?.focus();
                    }}
                    aria-label="清空"
                  >
                    <Icon name="close" className="w-4 h-4" />
                  </button>
                )}
                <button
                  type="submit"
                  className={cn(
                    'btn-primary shrink-0 px-5 font-semibold !shadow-none hover:!translate-y-0 active:brightness-95',
                    '!rounded-l-none',
                    searchHistory.visible ? '!rounded-tr-2xl !rounded-br-none' : '!rounded-r-2xl'
                  )}
                >
                  <Icon name="search" className="w-4 h-4" />
                  搜索
                </button>
              </div>
            </form>

            {searchHistory.visible && (
              <SearchHistoryDropdown
                id="home-search-history"
                matches={searchHistory.matches}
                activeIndex={searchHistory.activeIndex}
                onPick={pickHistory}
                onRemove={searchHistory.remove}
                onClearAll={searchHistory.clearAll}
              />
            )}
          </div>
        </section>

        {/* 搜索结果 */}
        {urlQuery && (
          <section aria-label="搜索结果" className="mb-10">
            <div className="relative overflow-hidden rounded-xl border border-line bg-card/85 px-3.5 py-2.5 mb-3 flex items-center justify-between gap-2">
              <h2 className="text-sm text-muted min-w-0 truncate">
                “<span className="text-content font-semibold">{urlQuery}</span>” 的搜索结果
                {isSearching ? (
                  <span className="text-faint tabular-nums">
                    （已就绪 {streamedOutcomes.length}/{totalSearchSources} 个源…）
                  </span>
                ) : (
                  searchQuery.data && (
                    <span className="text-faint tabular-nums">
                      （
                      {filtersActive ? `显示 ${filteredGroups.length} / ${groups.length} 部影片` : `${groups.length} 部影片`}
                      {' · '}
                      {list.length} 条结果{failures.length > 0 && `，${failures.length} 个源失败`}）
                    </span>
                  )
                )}
              </h2>
              {totalSearchSources > 0 && isSearching && (
                <div
                  aria-hidden
                  className="stream-progress-bar absolute inset-x-0 bottom-0 h-0.5"
                  style={{
                    transform: `scaleX(${Math.max(0.08, streamedOutcomes.length / totalSearchSources)})`,
                  }}
                />
              )}
            </div>

            {failures.length > 0 && (
              <details className="mb-3 text-xs bg-chip rounded-lg px-3 py-2">
                <summary className="cursor-pointer select-none text-muted">
                  {failures.length} 个源暂不可用
                </summary>
                <div className="mt-1.5 flex flex-wrap gap-x-3 gap-y-1">
                  {failures.map((f) => (
                    <span key={f.sourceKey} className={f.timedOut ? 'text-warning' : 'text-faint'}>
                      {f.timedOut ? '⏱' : '✗'} {sourceName(f.sourceKey)}
                      {f.timedOut ? ' 超时' : ''}
                    </span>
                  ))}
                </div>
              </details>
            )}

            {disabledSources.length > 0 && (
              <div className="mb-3 text-xs text-faint bg-chip rounded-lg px-3 py-2">
                {disabledSources.length} 个源已暂停（可在设置中恢复）：{disabledSources.map((key) => sourceName(key)).join('、')}
              </div>
            )}

            {offSubscriptionSources.length > 0 && (
              <div className="mb-3 text-xs text-faint bg-chip rounded-lg px-3 py-2">
                {offSubscriptionSources.length} 个源所属订阅已停用：{offSubscriptionSources.map((key) => sourceName(key)).join('、')}
              </div>
            )}

            {totalSearchSources === 0 ? (
              <NoSourceGuide hasSources={customAPIs.length > 0 || envSources.length > 0 || panSearchSources.length > 0} />
            ) : searchQuery.isError && groups.length === 0 ? (
              <ErrorState
                message={
                  searchQuery.error instanceof Error
                    ? `搜索请求失败：${searchQuery.error.message}`
                    : '搜索请求失败，请检查网络或服务状态后重试'
                }
                onRetry={() => void searchQuery.refetch()}
                className="!py-16"
              />
            ) : groups.length > 0 ? (
              <>
                {/* 移动端筛选条：收敛为「筛选（角标）+ 排序」，点击展开底部面板一次选完 */}
                <div className="flex sm:hidden items-center gap-2 pb-3 mb-4 border-b border-line/60">
                  <button
                    type="button"
                    className={cn(
                      'inline-flex items-center gap-1.5 rounded-full border px-3 py-1.5 text-xs min-h-[36px] transition-colors',
                      activeFilterCount > 0
                        ? 'border-accent bg-accent/15 text-accent font-medium'
                        : 'border-line bg-chip/70 text-content'
                    )}
                    onClick={() => setMobileFilterOpen(true)}
                  >
                    <Icon name="filter" className="w-3.5 h-3.5" />
                    筛选{activeFilterCount > 0 ? ` · ${activeFilterCount}` : ''}
                  </button>
                  <Dropdown
                    ariaLabel="结果排序"
                    align="auto"
                    variant="pill"
                    placeholder="排序"
                    highlight={filters.sort !== 'default'}
                    className="min-h-[36px] px-3"
                    value={filters.sort}
                    onChange={(v) => updateFilter('sort', v as SortOrder)}
                    options={[
                      { value: 'default', label: '默认排序' },
                      { value: 'year', label: '年份最新' },
                      { value: 'episodes', label: '集数最多' },
                    ]}
                  />
                  {filtersActive && (
                    <button
                      type="button"
                      className="ml-auto inline-flex items-center gap-1 rounded-full border border-line bg-chip/70 px-3 py-1.5 text-xs min-h-[36px] text-faint hover:text-content transition-colors"
                      onClick={resetFilters}
                    >
                      <Icon name="close" className="w-3 h-3" />
                      清除
                    </button>
                  )}
                </div>

                {/* 桌面端筛选条：保持平铺直接筛选 */}
                <div className="hidden sm:flex flex-wrap items-center gap-2 pb-3 mb-4 border-b border-line/60">
                  <span
                    className={cn(
                      'inline-flex items-center gap-1 text-xs shrink-0 mr-0.5',
                      filtersActive ? 'text-accent' : 'text-faint'
                    )}
                    title="筛选"
                  >
                    <Icon name="filter" className="w-3.5 h-3.5" />
                    <span>筛选</span>
                  </span>
                  {filterOptions.sources.length > 1 && (
                    <Dropdown
                      ariaLabel="按点播源筛选"
                      align="auto"
                      variant="pill"
                      placeholder="来源"
                      highlight={filters.source !== 'all'}
                      className="min-w-[4.25rem] max-w-[9rem]"
                      value={filters.source}
                      onChange={(v) => updateFilter('source', v)}
                      options={[
                        { value: 'all', label: '全部来源' },
                        ...filterOptions.sources.map((o) => ({
                          value: o.value,
                          label: o.label,
                          hint: `${o.count} 部`,
                          hintInline: true,
                        })),
                      ]}
                    />
                  )}
                  {filterOptions.years.length > 0 && (
                    <Dropdown
                      ariaLabel="按年份筛选"
                      align="auto"
                      variant="pill"
                      placeholder="年份"
                      highlight={filters.year !== 'all'}
                      className="min-w-[4.25rem] max-w-[7rem]"
                      value={filters.year}
                      onChange={(v) => updateFilter('year', v)}
                      options={[
                        { value: 'all', label: '全部年份' },
                        ...filterOptions.years.map((o) => ({
                          value: o.value,
                          label: o.label,
                          hint: `${o.count} 部`,
                          hintInline: true,
                        })),
                      ]}
                    />
                  )}
                  {filterOptions.types.length > 0 && (
                    <Dropdown
                      ariaLabel="按类型筛选"
                      align="auto"
                      variant="pill"
                      placeholder="类型"
                      highlight={filters.typeName !== 'all'}
                      className="min-w-[4.25rem] max-w-[8rem]"
                      value={filters.typeName}
                      onChange={(v) => updateFilter('typeName', v)}
                      options={[
                        { value: 'all', label: '全部类型' },
                        ...filterOptions.types.map((o) => ({
                          value: o.value,
                          label: o.label,
                          hint: `${o.count} 部`,
                          hintInline: true,
                        })),
                      ]}
                    />
                  )}
                  <Dropdown
                    ariaLabel="按完结状态筛选"
                    align="auto"
                    variant="pill"
                    placeholder="状态"
                    highlight={filters.status !== 'all'}
                    className="min-w-[4.25rem] max-w-[7rem]"
                    value={filters.status}
                    onChange={(v) => updateFilter('status', v as StatusFilter)}
                    options={[
                      { value: 'all', label: '全部状态' },
                      { value: 'completed', label: '已完结' },
                      { value: 'ongoing', label: '连载中' },
                    ]}
                  />
                  <div className="flex items-center gap-1.5 ml-auto">
                    <span className="w-px h-4 bg-line mr-1" aria-hidden />
                    <Dropdown
                      ariaLabel="结果排序"
                      align="auto"
                      variant="pill"
                      placeholder="排序"
                      highlight={filters.sort !== 'default'}
                      className="min-w-[4.25rem] max-w-[7rem]"
                      value={filters.sort}
                      onChange={(v) => updateFilter('sort', v as SortOrder)}
                      options={[
                        { value: 'default', label: '默认排序' },
                        { value: 'year', label: '年份最新' },
                        { value: 'episodes', label: '集数最多' },
                      ]}
                    />
                    {filtersActive && (
                      <button
                        type="button"
                        className="inline-flex items-center gap-1 rounded-full border border-line bg-chip/70 px-2.5 py-1 text-xs text-faint hover:bg-hover hover:text-content transition-colors"
                        onClick={resetFilters}
                        title="清除所有筛选条件"
                      >
                        <Icon name="close" className="w-3 h-3" />
                        清除
                      </button>
                    )}
                  </div>
                </div>

                {filteredGroups.length > 0 ? (
                  <>
                    <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3 items-stretch">
                      {visibleGroups.map((group, idx) => (
                        <AggregatedCard
                          key={group.key}
                          group={group}
                          index={idx}
                          sources={querySources}
                          onOpen={(g) => setDetailGroupKey(g.key)}
                        />
                      ))}
                    </div>
                    {filteredGroups.length > visibleCount && (
                      <div className="flex justify-center mt-4">
                        <button className="btn-ghost btn-sm" onClick={loadMore}>
                          加载更多（还有 {filteredGroups.length - visibleCount} 部）
                        </button>
                      </div>
                    )}
                  </>
                ) : (
                  <EmptyState
                    icon="search"
                    title="没有符合筛选条件的结果"
                    description="试试放宽筛选条件或重置筛选"
                    action={
                      <button className="btn-primary btn-sm" onClick={resetFilters}>
                        重置筛选
                      </button>
                    }
                    className="!py-16"
                  />
                )}

                {/* 移动端筛选底部面板 */}
                <Drawer
                  open={mobileFilterOpen}
                  onClose={() => setMobileFilterOpen(false)}
                  title="筛选搜索结果"
                  mobileSheet
                  footer={
                    <div className="flex items-center gap-2">
                      {activeFilterCount > 0 && (
                        <button
                          type="button"
                          className="btn-ghost btn-sm"
                          onClick={resetFilters}
                        >
                          重置
                        </button>
                      )}
                      <button
                        type="button"
                        className="btn-primary flex-1 justify-center"
                        onClick={() => setMobileFilterOpen(false)}
                      >
                        查看 {filteredGroups.length} 部影片
                      </button>
                    </div>
                  }
                >
                  <div className="space-y-4">
                    {filterOptions.years.length > 0 && (
                      <FilterChipGroup
                        label="年份"
                        value={filters.year}
                        onChange={(v) => updateFilter('year', v)}
                        options={[
                          { value: 'all', label: '全部' },
                          ...filterOptions.years.map((o) => ({ value: o.value, label: `${o.label} (${o.count})` })),
                        ]}
                      />
                    )}
                    {filterOptions.types.length > 0 && (
                      <FilterChipGroup
                        label="类型"
                        value={filters.typeName}
                        onChange={(v) => updateFilter('typeName', v)}
                        options={[
                          { value: 'all', label: '全部' },
                          ...filterOptions.types.map((o) => ({ value: o.value, label: `${o.label} (${o.count})` })),
                        ]}
                      />
                    )}
                    <FilterChipGroup
                      label="状态"
                      value={filters.status}
                      onChange={(v) => updateFilter('status', v as StatusFilter)}
                      options={[
                        { value: 'all', label: '全部' },
                        { value: 'completed', label: '已完结' },
                        { value: 'ongoing', label: '连载中' },
                      ]}
                    />
                    {filterOptions.sources.length > 1 && (
                      <FilterChipGroup
                        label="仅看指定来源"
                        value={filters.source}
                        onChange={(v) => updateFilter('source', v)}
                        options={[
                          { value: 'all', label: '全部来源' },
                          ...filterOptions.sources.map((o) => ({ value: o.value, label: `${o.label} (${o.count})` })),
                        ]}
                      />
                    )}
                  </div>
                </Drawer>
              </>
            ) : isSearching ? (
              <ResultsSkeleton />
            ) : (
              <EmptyState
                icon="search"
                title="没有找到匹配的结果"
                description="请尝试其他关键词或更换点播源"
                className="!py-16"
              />
            )}
          </section>
        )}

        {/* 首页：有记录时紧凑露出「继续观看」，无记录不占位 */}
        {!urlQuery && <ContinueWatchingStrip />}

        {/* 首页推荐（有搜索时隐藏） */}
        {!urlQuery && (
          <RecommendSection
            onPick={(title) => {
              setInput(title);
              runSearch(title);
            }}
          />
        )}
      </main>

      <SiteFooter />

      <DetailModal
        group={activeDetailGroup}
        sources={querySources}
        onClose={() => setDetailGroupKey(null)}
      />
    </div>
  );
}

function FilterChipGroup({
  label,
  value,
  onChange,
  options,
}: {
  label: string;
  value: string;
  onChange: (v: string) => void;
  options: { value: string; label: string }[];
}) {
  return (
    <div>
      <p className="text-xs font-medium text-muted mb-2">{label}</p>
      <div className="flex flex-wrap gap-1.5">
        {options.map((opt) => {
          const active = opt.value === value;
          return (
            <button
              key={opt.value}
              type="button"
              onClick={() => onChange(opt.value)}
              className={cn(
                'px-3 py-1.5 rounded-full text-xs border transition-colors min-h-[32px]',
                active
                  ? 'border-accent bg-accent/15 text-accent font-medium'
                  : 'border-line bg-chip text-muted hover:text-content'
              )}
            >
              {opt.label}
            </button>
          );
        })}
      </div>
    </div>
  );
}

/** 首页「继续观看」一行：仅在有观看记录时渲染，空记录零占位 */
function ContinueWatchingStrip() {
  const history = useLiveQuery(
    () => db.history.orderBy('timestamp').reverse().limit(10).toArray(),
    []
  );
  const customAPIs = useAppStore((s) => s.customAPIs);
  const envSources = useAppStore((s) => s.envSources);
  const imageProxyMode = useAppStore((s) => s.imageProxyMode);
  const customImageProxy = useAppStore((s) => s.customImageProxy);

  if (!history || history.length === 0) return null;

  return (
    <section aria-label="继续观看" className="mb-8">
      <div className="flex items-center justify-between mb-2.5">
        <h2 className="text-sm font-semibold text-content">继续观看</h2>
        <span className="text-xs text-faint">最近 {history.length} 条</span>
      </div>
      <div className="flex gap-2.5 overflow-x-auto pb-2 scrollbar-thin">
        {history.map((item) => (
          <ContinueWatchingCard
            key={item.id}
            item={item}
            sourceName={
              resolveSource({ customAPIs, envSources }, item.sourceKey)?.name ??
              (item.panProvider ? '夸克网盘 4K' : item.sourceKey)
            }
            sourceUrl={resolveSource({ customAPIs, envSources }, item.sourceKey)?.url}
            sourceDetail={resolveSource({ customAPIs, envSources }, item.sourceKey)?.detail}
            imageProxyMode={imageProxyMode}
            customImageProxy={customImageProxy}
          />
        ))}
      </div>
    </section>
  );
}

function ContinueWatchingCard({
  item,
  sourceName,
  sourceUrl,
  sourceDetail,
  imageProxyMode,
  customImageProxy,
}: {
  item: HistoryEntry;
  sourceName: string;
  sourceUrl?: string;
  sourceDetail?: string;
  imageProxyMode: 'direct' | 'proxy' | 'custom';
  customImageProxy: string;
}) {
  const [imgFailed, setImgFailed] = useState(false);
  const hasPercent =
    item.playbackPosition > 10 && item.duration > 0 && item.playbackPosition < item.duration * 0.95;
  const percent = hasPercent ? Math.round((item.playbackPosition / item.duration) * 100) : 0;

  const href = buildWatchUrl({
    sourceKey: item.sourceKey,
    vodId: item.vodId,
    index: item.episodeIndex,
    title: item.title,
    sourceUrl: sourceUrl ?? item.sourceUrl,
    detail: sourceDetail,
    panProvider: item.panProvider,
    panShare: item.panShare,
    panPwd: item.panPwd,
  });

  return (
    <Link
      href={href}
      className="group shrink-0 w-56 sm:w-64 card card-cinema hover:border-accent/55 flex items-center gap-2.5 p-2"
    >
      <div className="relative w-11 h-15 aspect-[2/3] shrink-0 rounded-lg bg-chip overflow-hidden flex items-center justify-center">
        {item.pic && !imgFailed ? (
          <SmartImage
            url={item.pic}
            mode={imageProxyMode}
            customProxy={customImageProxy}
            alt=""
            className="w-full h-full object-cover transition-transform duration-300 group-hover:scale-105"
            onExhausted={() => setImgFailed(true)}
          />
        ) : (
          <Icon name="clock" className="w-4 h-4 text-faint" />
        )}
        <span
          aria-hidden
          className="absolute inset-0 bg-black/45 flex items-center justify-center text-white opacity-0 scale-75 group-hover:opacity-100 group-hover:scale-100 transition-all duration-200"
        >
          <svg className="w-4 h-4 translate-x-0.5" fill="currentColor" viewBox="0 0 24 24">
            <path d="M8 5v14l11-7z" />
          </svg>
        </span>
      </div>
      <div className="min-w-0 flex-1">
        <p className="text-xs font-semibold text-content truncate group-hover:text-accent transition-colors">
          {item.title}
        </p>
        <p className="text-[11px] text-muted truncate mt-0.5 tabular-nums">
          {item.totalEpisodes > 0 ? `第 ${item.episodeIndex + 1} 集` : '继续播放'}
          {hasPercent ? ` · ${formatTime(item.playbackPosition)}` : ''}
        </p>
        <p className="text-[10px] text-faint truncate mt-0.5">{sourceName}</p>
        {hasPercent && (
          <div className="mt-1.5 h-1 rounded-full bg-chip overflow-hidden">
            <div
              className="h-full rounded-full bg-gradient-to-r from-accent to-pink-500 transition-all duration-300"
              style={{ width: `${percent}%` }}
            />
          </div>
        )}
      </div>
    </Link>
  );
}

function ResultsSkeleton() {
  return (
    <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
      {Array.from({ length: 6 }).map((_, i) => (
        <div key={i} className="card flex h-28 overflow-hidden">
          <div className="w-[96px] sm:w-[112px] shrink-0 bg-chip animate-pulse" />
          <div className="flex-1 p-2.5 space-y-2">
            <div className="h-4 w-3/4 rounded bg-chip animate-pulse" />
            <div className="h-3 w-1/2 rounded bg-chip animate-pulse" />
            <div className="h-3 w-full rounded bg-chip animate-pulse" />
          </div>
        </div>
      ))}
    </div>
  );
}

/** 无点播源 / 未勾选点播源时的引导（替代旧版首屏静默空白） */
function NoSourceGuide({ hasSources = false }: { hasSources?: boolean }) {
  return (
    <div className="border border-dashed border-line rounded-xl p-10 text-center max-w-lg mx-auto">
      <h3 className="text-content font-medium mb-2">{hasSources ? '尚未勾选点播源或网盘源' : '先添加一个搜索源'}</h3>
      <p className="text-sm text-muted leading-relaxed">
        {hasSources ? (
          <>点击右上角「设置」，勾选要参与搜索的点播源或网盘搜索源后重新搜索。</>
        ) : (
          <>
            LibreTV 不内置任何采集站。点击右上角「设置 → 源管理」，添加
            Apple CMS 采集站（如 <code className="text-accent text-xs">https://example.com/api.php/provide/vod</code>）
            或网盘搜索源后即可开始搜索。
          </>
        )}
      </p>
    </div>
  );
}
