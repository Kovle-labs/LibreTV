'use client';

import { useEffect, useMemo, useState } from 'react';
import type { SearchResultItem, SourceConfig } from '@/lib/types';
import { useAppStore } from '@/lib/store';
import { qualityKey } from '@/lib/quality';
import { formatRemarks, inferGroupRemarks } from '@/lib/remarks';
import { cn } from '@/lib/utils';
import { SmartImage } from './smart-image';
import { QualityBadge } from './quality-badge';
import { useQualityProbe } from './use-quality-probe';
import { useInView } from './use-in-view';

// —— 跨源同名聚合 ——

export interface AggregatedGroup {
  /** 稳定的影片标识：不依赖成员来源列表，流式新源抵达时不会重建卡片或关掉抽屉 */
  key: string;
  name: string;
  year?: string;
  typeName?: string;
  pic?: string;
  remarks?: string;
  isPan?: boolean;
  items: SearchResultItem[];
}

function buildGroup(
  key: string,
  name: string,
  year: string | undefined,
  items: SearchResultItem[],
  isPan = false
): AggregatedGroup {
  return {
    key,
    name,
    year,
    typeName: items.find((i) => i.typeName)?.typeName,
    pic: items.find((i) => i.pic)?.pic,
    // 同一部剧各源文案详略不同（「全34集」/「完结」/「更新至34集」），推到统一结论，
    // 否则同一部剧的来源列表会看起来状态各异
    remarks: inferGroupRemarks(items.map((i) => i.remarks)),
    isPan,
    items,
  };
}

/**
 * 把扁平的跨源搜索结果按「同名影片」聚合：
 * - 网盘资源独立成卡，带独立标识，不按相似名称强行并入普通点播源；
 * - 普通点播源以名称分桶；桶内年份不一致时（同名翻拍）按年份拆分；
 * - 组 key 只与作品标识有关，不把成员 sourceKey 拼进去，避免流式结果抵达时卡片重建。
 */
export function aggregateResults(list: SearchResultItem[]): AggregatedGroup[] {
  const byName = new Map<string, SearchResultItem[]>();
  const panByName = new Map<string, SearchResultItem[]>();
  for (const item of list) {
    const k = (item.name || '').trim();
    if (!k) continue;
    if (item.pan) {
      if (!panByName.has(k)) panByName.set(k, []);
      panByName.get(k)!.push(item);
      continue;
    }
    if (!byName.has(k)) byName.set(k, []);
    byName.get(k)!.push(item);
  }
  const groups: AggregatedGroup[] = [];
  for (const [name, items] of byName) {
    const years = [...new Set(items.map((i) => i.year).filter(Boolean))] as string[];
    if (years.length > 1) {
      for (const y of years) {
        groups.push(buildGroup(`cms|${name}|${y}`, name, y, items.filter((i) => i.year === y)));
      }
      const noYear = items.filter((i) => !i.year);
      if (noYear.length) groups.push(buildGroup(`cms|${name}|`, name, undefined, noYear));
    } else {
      groups.push(buildGroup(`cms|${name}|${years[0] ?? ''}`, name, years[0], items));
    }
  }
  for (const [name, items] of panByName) {
    groups.push(buildGroup(`pan|${name}`, name, items.find((i) => i.year)?.year, items, true));
  }
  return groups;
}

/**
 * 聚合影片卡片（统一入口）：
 * - 单源、多源、网盘都保持定高网格卡片，不再原地展开撑高推挤下方卡片；
 * - 点击统一打开详情与选源抽屉，在覆盖层内完成选集与换源。
 */
export function AggregatedCard({
  group,
  onOpen,
  sources,
  index = 0,
}: {
  group: AggregatedGroup;
  onOpen: (group: AggregatedGroup) => void;
  /** 完整源配置：探测画质需要 source.url / source.detail，搜索结果里只带 sourceUrl */
  sources?: SourceConfig[];
  index?: number;
}) {
  const imageProxyMode = useAppStore((s) => s.imageProxyMode);
  const customImageProxy = useAppStore((s) => s.customImageProxy);
  const [imgFailed, setImgFailed] = useState(false);
  const showImg = !!group.pic && !imgFailed;

  const multi = group.items.length > 1;
  const adult = useMemo(() => group.items.some((i) => i.isAdult), [group.items]);
  const itemsSignature = useMemo(
    () => group.items.map((i) => `${i.sourceKey}_${i.vodId}`).join(','),
    [group.items]
  );

  const { qualities, probing, progress, prime, probeQueued, retry } = useQualityProbe(sources);

  // 先读画质缓存：收起态卡片直接展示已知最高画质
  useEffect(() => {
    prime(group.items);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [group.key, itemsSignature]);

  // 单源普通卡片进入视口后经全局限流队列探画质；网盘源不做 m3u8 探测
  const shouldAutoProbe = !multi && !group.isPan;
  const { ref: inViewRef, inView } = useInView<HTMLDivElement>(shouldAutoProbe);
  useEffect(() => {
    if (shouldAutoProbe && inView) probeQueued(group.items);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [shouldAutoProbe, inView, group.key, itemsSignature]);

  const singleItem = multi ? undefined : group.items[0];
  const singleKey = singleItem && !group.isPan ? qualityKey(singleItem.sourceKey, singleItem.vodId) : undefined;

  const shouldStagger = index < 16;

  return (
    <div
      ref={inViewRef}
      style={shouldStagger ? ({ '--stagger-i': index } as React.CSSProperties) : undefined}
      className={cn('group card card-cinema h-full hover:border-accent/55', shouldStagger && 'stagger-enter')}
    >
      <div
        className="flex h-full cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-accent/60"
        role="button"
        tabIndex={0}
        onClick={() => onOpen(group)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            onOpen(group);
          }
        }}
        aria-label={`查看《${group.name}》详情${multi ? `（${group.items.length} 个来源）` : ''}`}
      >
        {showImg ? (
          <div className="relative flex-shrink-0 w-[105px] sm:w-[120px] min-h-[158px] sm:min-h-[180px] bg-chip overflow-hidden">
            <SmartImage
              url={group.pic}
              mode={imageProxyMode}
              customProxy={customImageProxy}
              alt={group.name}
              className="absolute inset-0 h-full w-full object-cover transition-transform duration-500 ease-[cubic-bezier(0.22,1,0.36,1)] group-hover:scale-105"
              onExhausted={() => setImgFailed(true)}
            />
            <div className="absolute inset-0 bg-gradient-to-r from-black/25 to-transparent" />
          </div>
        ) : (
          <div className="relative flex-shrink-0 w-[105px] sm:w-[120px] min-h-[158px] sm:min-h-[180px] bg-chip/70 border-r border-line/50 flex flex-col items-center justify-center gap-1.5 px-2 text-center">
            <svg className="w-7 h-7 text-faint" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden>
              <path
                strokeLinecap="round"
                strokeLinejoin="round"
                strokeWidth={1.5}
                d="M7 4v16m10-16v16M3 6a1 1 0 011-1h1a1 1 0 011 1v12a1 1 0 01-1 1H4a1 1 0 01-1-1V6zm4 0a1 1 0 011-1h1a1 1 0 011 1v12a1 1 0 01-1 1h-1a1 1 0 01-1-1V6zm8 0a1 1 0 011-1h1a1 1 0 011 1v12a1 1 0 01-1 1h-1a1 1 0 01-1-1V6zm4 0a1 1 0 011-1h1a1 1 0 011 1v12a1 1 0 01-1 1h-1a1 1 0 01-1-1V6z"
              />
            </svg>
            {group.isPan && <span className="text-[10px] text-accent font-medium">网盘资源</span>}
          </div>
        )}

        <div className="p-2.5 flex flex-col flex-grow min-w-0">
          <div className="flex-grow">
            <h3 className="font-semibold text-sm text-content mb-1.5 line-clamp-2" title={group.name}>
              {group.name}
            </h3>
            <div className="flex flex-wrap gap-1 mb-1.5">
              {group.isPan && (
                <span className="tag bg-emerald-500/15 text-emerald-600 dark:text-emerald-400 font-medium">
                  网盘 4K
                </span>
              )}
              {group.typeName && !group.isPan && (
                <span className="tag bg-accent/15 text-accent">{group.typeName}</span>
              )}
              {group.year && (
                <span className="tag bg-purple-500/15 text-purple-600 dark:text-purple-300">{group.year}</span>
              )}
              {adult && <span className="tag bg-pink-500/15 text-pink-600 dark:text-pink-400">(18+)</span>}
              {singleKey && (
                <QualityBadge
                  entry={qualities[singleKey]}
                  loading={probing[singleKey]}
                  onRetry={singleItem ? () => retry([singleItem]) : undefined}
                />
              )}
            </div>
            <p className="text-xs text-muted line-clamp-2 mb-2">{group.remarks || '暂无介绍'}</p>
          </div>
          <div className="flex items-center justify-between gap-1.5 mt-auto pt-1.5 border-t border-line">
            <span className="tag bg-chip text-muted truncate max-w-[72%]">
              {multi ? `${group.items.length} 个来源` : group.items[0].sourceName}
            </span>
            <span className="flex items-center gap-1 shrink-0">
              {multi && progress.best && (
                <span
                  className="tag bg-accent/15 text-accent font-medium"
                  title={
                    progress.known < progress.total
                      ? `已探到 / 实测的最高画质（${progress.known}/${progress.total} 个来源已有结论）`
                      : '已探到 / 实测的最高画质'
                  }
                >
                  {progress.best}
                </span>
              )}
              <svg
                className="w-3.5 h-3.5 text-faint transition-transform duration-200 group-hover:translate-x-0.5 group-hover:text-accent"
                fill="none"
                stroke="currentColor"
                viewBox="0 0 24 24"
                aria-hidden
              >
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 5l7 7-7 7" />
              </svg>
            </span>
          </div>
        </div>
      </div>
    </div>
  );
}

/** 影片卡片：封面加载失败时逐级降级到占位图（未聚合的单一结果使用） */
export function VideoCard({ item, onClick }: { item: SearchResultItem; onClick: () => void }) {
  const imageProxyMode = useAppStore((s) => s.imageProxyMode);
  const customImageProxy = useAppStore((s) => s.customImageProxy);
  const [imgFailed, setImgFailed] = useState(false);
  const showImg = !!item.pic && !imgFailed;

  return (
    <div
      className="card cursor-pointer hover:border-accent/50 hover:shadow-md h-full transition-all focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40"
      role="button"
      tabIndex={0}
      onClick={onClick}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          onClick();
        }
      }}
    >
      <div className="flex h-full">
        {showImg ? (
          <div className="relative flex-shrink-0 w-[105px] sm:w-[120px] min-h-[158px] sm:min-h-[180px] bg-chip overflow-hidden">
            <SmartImage
              url={item.pic}
              mode={imageProxyMode}
              customProxy={customImageProxy}
              alt={item.name}
              className="absolute inset-0 h-full w-full object-cover"
              onExhausted={() => setImgFailed(true)}
            />
            <div className="absolute inset-0 bg-gradient-to-r from-black/25 to-transparent" />
          </div>
        ) : (
          <div className="flex-shrink-0 w-[105px] sm:w-[120px] min-h-[158px] sm:min-h-[180px] bg-chip/70 border-r border-line/50 flex items-center justify-center">
            <svg className="w-7 h-7 text-faint" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.5} d="M7 4v16m10-16v16M3 6a1 1 0 011-1h1a1 1 0 011 1v12a1 1 0 01-1 1H4a1 1 0 01-1-1V6zm4 0a1 1 0 011-1h1a1 1 0 011 1v12a1 1 0 01-1 1h-1a1 1 0 01-1-1V6zm8 0a1 1 0 011-1h1a1 1 0 011 1v12a1 1 0 01-1 1h-1a1 1 0 01-1-1V6zm4 0a1 1 0 011-1h1a1 1 0 011 1v12a1 1 0 01-1 1h-1a1 1 0 01-1-1V6z" />
            </svg>
          </div>
        )}

        <div className="p-2.5 flex flex-col flex-grow min-w-0">
          <div className="flex-grow">
            <h3 className="font-semibold text-sm text-content mb-1.5 line-clamp-2" title={item.name}>
              {item.name}
            </h3>
            <div className="flex flex-wrap gap-1 mb-1.5">
              {item.typeName && <span className="tag bg-accent/15 text-accent">{item.typeName}</span>}
              {item.year && <span className="tag bg-purple-500/15 text-purple-600 dark:text-purple-300">{item.year}</span>}
            </div>
            <p className="text-xs text-muted line-clamp-2 mb-2">{formatRemarks(item.remarks) || '暂无介绍'}</p>
          </div>
          <div className="flex items-center justify-between mt-auto pt-1.5 border-t border-line">
            <span className="tag bg-chip text-muted truncate max-w-[80%]">{item.sourceName}</span>
          </div>
        </div>
      </div>
    </div>
  );
}

/** 豆瓣推荐卡片（悬停景深上浮 + 封面慢缩放 + 播放引导微弹） */
export function DoubanCard({
  item,
  index = 0,
  onClick,
}: {
  item: { title: string; cover: string; rating?: string };
  index?: number;
  onClick: () => void;
}) {
  const imageProxyMode = useAppStore((s) => s.imageProxyMode);
  const customImageProxy = useAppStore((s) => s.customImageProxy);
  const [imgFailed, setImgFailed] = useState(false);
  useEffect(() => setImgFailed(false), [item.cover]);

  const shouldStagger = index < 16;

  return (
    <div
      style={shouldStagger ? ({ '--stagger-i': index } as React.CSSProperties) : undefined}
      className={cn(
        'group card card-cinema cursor-pointer hover:border-accent/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40',
        shouldStagger && 'stagger-enter'
      )}
      role="button"
      tabIndex={0}
      onClick={onClick}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          onClick();
        }
      }}
    >
      <div className="relative aspect-[2/3] bg-chip overflow-hidden">
        {item.cover && !imgFailed ? (
          <SmartImage
            url={item.cover}
            mode={imageProxyMode}
            customProxy={customImageProxy}
            alt={item.title}
            className="w-full h-full object-cover transition-transform duration-500 ease-[cubic-bezier(0.22,1,0.36,1)] group-hover:scale-105"
            onExhausted={() => setImgFailed(true)}
          />
        ) : (
          <div className="w-full h-full flex items-center justify-center bg-chip">
            <svg className="w-8 h-8 text-faint" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.5} d="M7 4v16m10-16v16M3 6a1 1 0 011-1h1a1 1 0 011 1v12a1 1 0 01-1 1H4a1 1 0 01-1-1V6zm4 0a1 1 0 011-1h1a1 1 0 011 1v12a1 1 0 01-1 1h-1a1 1 0 01-1-1V6zm8 0a1 1 0 011-1h1a1 1 0 011 1v12a1 1 0 01-1 1h-1a1 1 0 01-1-1V6zm4 0a1 1 0 011-1h1a1 1 0 011 1v12a1 1 0 01-1 1h-1a1 1 0 01-1-1V6z" />
            </svg>
          </div>
        )}
        <div
          aria-hidden
          className="pointer-events-none absolute inset-0 bg-gradient-to-t from-black/55 via-transparent to-transparent opacity-60 group-hover:opacity-90 transition-opacity duration-300"
        />
        <div
          aria-hidden
          className="pointer-events-none absolute inset-0 flex items-center justify-center opacity-0 group-hover:opacity-100 transition-opacity duration-200"
        >
          <span className="w-9 h-9 rounded-full bg-white/90 text-slate-950 flex items-center justify-center shadow-lg scale-75 group-hover:scale-100 transition-transform duration-300 ease-[cubic-bezier(0.34,1.4,0.64,1)]">
            <svg className="w-4 h-4 translate-x-0.5" fill="currentColor" viewBox="0 0 24 24">
              <path d="M8 5v14l11-7z" />
            </svg>
          </span>
        </div>
        {item.rating && (
          <span
            className={cn(
              'absolute top-1.5 right-1.5 tag bg-black/65 backdrop-blur-md border border-white/10 text-rating font-semibold tabular-nums'
            )}
          >
            ★ {item.rating}
          </span>
        )}
      </div>
      <div className="p-2">
        <div className="text-xs font-medium text-content truncate group-hover:text-accent transition-colors" title={item.title}>
          {item.title}
        </div>
      </div>
    </div>
  );
}
