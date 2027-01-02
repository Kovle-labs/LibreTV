'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import { api } from '@/lib/client-api';
import { useAppStore } from '@/lib/store';
import { cn } from '@/lib/utils';
import type { DoubanItem } from '@/lib/types';
import {
  MOVIE_TAGS,
  TV_TAGS,
  normalizeDoubanCategories,
  type DoubanCategory,
} from '@/lib/douban-categories';
import { mergeRecommendationPages, nextRecommendationOffset, RECOMMEND_PAGE_SIZE } from '@/lib/recommendation-pages';
import { DoubanCard } from './video-card';
import { GlideTabs, type GlideTabItem } from './motion';

const WEEKDAYS = ['周一', '周二', '周三', '周四', '周五', '周六', '周日'];

type RecommendSource = 'douban' | 'bangumi' | 'hot-list';

const RECOMMEND_SOURCE_TABS: GlideTabItem<RecommendSource>[] = [
  { id: 'douban', label: '豆瓣热门' },
  { id: 'bangumi', label: '新番放送' },
  { id: 'hot-list', label: '影视热榜' },
];

const DOUBAN_TYPE_TABS: GlideTabItem<'movie' | 'tv'>[] = [
  { id: 'movie', label: '电影' },
  { id: 'tv', label: '剧集' },
];

/**
 * 首页推荐区：
 * - 推荐数据源切换器留在共同父级，切换三大源时不卸载 GlideTabs，
 *   保留键盘焦点与磁吸胶囊的连续滑动过渡。
 */
export function RecommendSection({ onPick }: { onPick: (title: string) => void }) {
  const doubanEnabled = useAppStore((s) => s.doubanEnabled);
  const recommendSource = useAppStore((s) => s.recommendSource);
  const rawCategories = useAppStore((s) => s.doubanCategories);
  const updateSettings = useAppStore((s) => s.updateSettings);

  const categories = useMemo(() => normalizeDoubanCategories(rawCategories), [rawCategories]);
  const [doubanType, setDoubanType] = useState<'movie' | 'tv'>(categories[0]?.type ?? 'movie');

  if (!doubanEnabled) return null;

  const showDoubanTypeTabs = recommendSource === 'douban' && categories.length === 0;

  return (
    <section aria-label="影视推荐">
      <div className="flex flex-wrap items-center justify-between gap-2 mb-3">
        <GlideTabs
          tabs={RECOMMEND_SOURCE_TABS}
          value={recommendSource}
          onChange={(next) => updateSettings({ recommendSource: next })}
          ariaLabel="推荐数据源"
          size="sm"
        />
        {showDoubanTypeTabs && (
          <GlideTabs
            tabs={DOUBAN_TYPE_TABS}
            value={doubanType}
            onChange={setDoubanType}
            ariaLabel="影片类型"
            size="sm"
          />
        )}
      </div>

      {recommendSource === 'bangumi' ? (
        <BangumiView onPick={onPick} />
      ) : recommendSource === 'hot-list' ? (
        <HotListView onPick={onPick} />
      ) : (
        <DoubanView onPick={onPick} categories={categories} type={doubanType} />
      )}
    </section>
  );
}

/**
 * 豆瓣推荐：影视切换 + 标签筛选；设置里配置了自定义栏目时改为按栏目切换。
 */
function DoubanView({
  onPick,
  categories,
  type,
}: {
  onPick: (title: string) => void;
  categories: DoubanCategory[];
  type: 'movie' | 'tv';
}) {
  const custom = categories.length > 0;
  const first = categories[0];
  const [activeId, setActiveId] = useState<string | null>(first?.id ?? null);
  const [tag, setTag] = useState(first?.tag ?? '热门');
  const loadMoreRef = useRef<HTMLDivElement>(null);

  // 切换电影/剧集时回到「热门」标签
  const prevTypeRef = useRef(type);
  useEffect(() => {
    if (!custom && prevTypeRef.current !== type) {
      prevTypeRef.current = type;
      setTag('热门');
    }
  }, [type, custom]);

  useEffect(() => {
    if (!custom) {
      if (activeId !== null) setActiveId(null);
      return;
    }
    if (!categories.some((c) => c.id === activeId)) {
      setActiveId(categories[0].id);
    }
  }, [custom, categories, activeId]);

  // 自定义栏目模式下直接从当前命中栏目派生 type 与 tag，避免切换推荐源后父子状态脱节
  const activeCategory = custom
    ? (categories.find((c) => c.id === activeId) ?? categories[0])
    : null;
  const effectiveType = activeCategory ? activeCategory.type : type;
  const effectiveTag = activeCategory ? activeCategory.tag : tag;

  const query = useInfiniteQuery({
    queryKey: ['douban-scroll', effectiveType, effectiveTag, RECOMMEND_PAGE_SIZE],
    initialPageParam: 0,
    queryFn: ({ pageParam, signal }) =>
      api.douban(effectiveType, effectiveTag, pageParam, RECOMMEND_PAGE_SIZE, signal),
    getNextPageParam: (last, pages, offset) => nextRecommendationOffset(last, pages, offset),
    retry: false,
  });

  const tags = effectiveType === 'movie' ? MOVIE_TAGS : TV_TAGS;
  const items = useMemo(() => mergeRecommendationPages(query.data?.pages ?? []), [query.data]);
  const { hasNextPage, isFetching, isFetchNextPageError, fetchNextPage } = query;

  useEffect(() => {
    const target = loadMoreRef.current;
    if (!target || !hasNextPage || isFetching || isFetchNextPageError || typeof IntersectionObserver === 'undefined') return;
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) void fetchNextPage({ cancelRefetch: false });
    }, { rootMargin: '600px 0px' });
    observer.observe(target);
    return () => observer.disconnect();
  }, [hasNextPage, isFetching, isFetchNextPageError, fetchNextPage, effectiveType, effectiveTag]);

  const selectCategory = (c: DoubanCategory) => {
    if (c.id === activeId) return;
    setActiveId(c.id);
  };

  return (
    <div>
      {custom ? (
        <div className="flex flex-wrap gap-1.5 mb-4">
          {categories.map((c) => (
            <ChipButton key={c.id} active={c.id === activeId} onClick={() => selectCategory(c)}>
              {c.name}
            </ChipButton>
          ))}
        </div>
      ) : (
        <div className="flex flex-wrap gap-1.5 mb-4">
          {tags.map((t) => (
            <ChipButton key={t} active={t === tag} onClick={() => setTag(t)}>
              {t}
            </ChipButton>
          ))}
        </div>
      )}

      {query.isError && items.length === 0 ? (
        <div className="text-center text-sm text-faint py-8">
          <p>推荐内容加载失败</p>
          <button className="btn-ghost btn-sm mt-2" onClick={() => void query.refetch()}>重试</button>
        </div>
      ) : query.isLoading ? (
        <GridSkeleton />
      ) : items.length === 0 ? (
        <p className="text-center text-sm text-faint py-8">该分类暂无推荐内容</p>
      ) : (
        <div
          data-recommendation-grid
          className="grid grid-cols-3 sm:grid-cols-4 md:grid-cols-6 lg:grid-cols-8 gap-2.5 sm:gap-3"
        >
          {items.map((item, idx) => (
            <DoubanCard key={item.id} item={item} index={idx} onClick={() => onPick(item.title)} />
          ))}
        </div>
      )}
      {items.length > 0 && (
        <div ref={loadMoreRef} data-recommendation-more className="text-center text-sm text-muted py-6">
          {query.isFetchingNextPage ? (
            <p role="status">正在加载更多推荐...</p>
          ) : query.isFetchNextPageError ? (
            <div role="status">
              <p>加载更多失败，已加载内容仍可浏览</p>
              <button className="btn-ghost btn-sm mt-2" onClick={() => void query.fetchNextPage({ cancelRefetch: false })}>重试加载更多</button>
            </div>
          ) : query.hasNextPage ? (
            <button className="btn-ghost btn-sm" onClick={() => void query.fetchNextPage({ cancelRefetch: false })}>加载更多</button>
          ) : (
            <p role="status">已显示全部 {items.length} 部推荐</p>
          )}
        </div>
      )}
    </div>
  );
}

/** Bangumi 每日放送：星期筛选，一次拉全量无分页 */
function BangumiView({ onPick }: { onPick: (title: string) => void }) {
  const [weekday, setWeekday] = useState<number | 'all'>('all');

  const query = useQuery({
    queryKey: ['bangumi-calendar'],
    queryFn: ({ signal }) => api.bangumiCalendar(signal),
  });

  let items: DoubanItem[] = [];
  if (query.data) {
    items = weekday === 'all'
      ? query.data.days.flatMap((d) => d.items)
      : (query.data.days.find((d) => d.weekday === weekday)?.items ?? []);
  }

  return (
    <div>
      <div className="flex flex-wrap gap-1.5 mb-4">
        <ChipButton active={weekday === 'all'} onClick={() => setWeekday('all')}>
          全部
        </ChipButton>
        {WEEKDAYS.map((name, i) => (
          <ChipButton key={name} active={weekday === i + 1} onClick={() => setWeekday(i + 1)}>
            {name}
          </ChipButton>
        ))}
      </div>

      {query.isError ? (
        <p className="text-center text-sm text-faint py-8">推荐内容加载失败，可稍后重试或在设置中关闭</p>
      ) : query.isLoading ? (
        <GridSkeleton />
      ) : (
        <div className="grid grid-cols-3 sm:grid-cols-4 md:grid-cols-6 lg:grid-cols-8 gap-2.5 sm:gap-3">
          {items.map((item, idx) => (
            <DoubanCard key={item.id} item={item} index={idx} onClick={() => onPick(item.title)} />
          ))}
        </div>
      )}
    </div>
  );
}

const HOT_LISTS = [
  { id: 'douban_movie_weekly', label: '电影周榜' },
  { id: 'douban_tv_chinese', label: '国产剧周榜' },
  { id: 'douban_tv_global', label: '海外剧周榜' },
  { id: 'douban_show_chinese', label: '国内综艺' },
  { id: 'douban_show_global', label: '海外综艺' },
  { id: 'baidu_teleplay', label: '百度热播剧' },
];

/** 影视热榜（60s API）：豆瓣五个周榜 + 百度热播剧，chips 切换 */
function HotListView({ onPick }: { onPick: (title: string) => void }) {
  const [listId, setListId] = useState(HOT_LISTS[0].id);

  const query = useQuery({
    queryKey: ['hot-list', listId],
    queryFn: ({ signal }) => api.hotList(listId, signal),
  });

  const items = query.data?.items ?? [];

  return (
    <div>
      <div className="flex flex-wrap gap-1.5 mb-4">
        {HOT_LISTS.map((l) => (
          <ChipButton key={l.id} active={listId === l.id} onClick={() => setListId(l.id)}>
            {l.label}
          </ChipButton>
        ))}
      </div>

      {query.isError ? (
        <p className="text-center text-sm text-faint py-8">推荐内容加载失败，可稍后重试或在设置中关闭</p>
      ) : query.isLoading ? (
        <GridSkeleton />
      ) : (
        <div className="grid grid-cols-3 sm:grid-cols-4 md:grid-cols-6 lg:grid-cols-8 gap-2.5 sm:gap-3">
          {items.map((item, idx) => (
            <DoubanCard key={item.id} item={item} index={idx} onClick={() => onPick(item.title)} />
          ))}
        </div>
      )}
    </div>
  );
}

function GridSkeleton() {
  return (
    <div className="grid grid-cols-3 sm:grid-cols-4 md:grid-cols-6 lg:grid-cols-8 gap-2.5 sm:gap-3">
      {Array.from({ length: 16 }).map((_, i) => (
        <div key={i}>
          <div className="aspect-[2/3] rounded-xl bg-chip animate-pulse" />
          <div className="h-3 mt-2 rounded bg-chip animate-pulse" />
        </div>
      ))}
    </div>
  );
}

function ChipButton({ active, onClick, children }: { active: boolean; onClick: () => void; children: React.ReactNode }) {
  return (
    <button
      type="button"
      className={cn(
        'px-3 py-1 rounded-full text-xs border transition-all duration-150 active:scale-95',
        active
          ? 'bg-accent text-on-accent border-transparent font-semibold shadow-sm'
          : 'bg-chip/80 text-muted border-line hover:text-content hover:bg-hover'
      )}
      onClick={onClick}
    >
      {children}
    </button>
  );
}
