'use client';

import Link from 'next/link';
import { useEffect, useState } from 'react';
import { usePathname, useRouter } from 'next/navigation';
import { ThemeToggle } from './theme';
import { requestShowDownloadManager } from './download-manager';
import { Icon, type IconName } from './icon';
import { SearchHistoryDropdown, useSearchHistory } from './search-history';
import {
  GlideNav,
  requestOpenCommandPalette,
  requestOpenHistory,
  requestOpenSettings,
  subscribeSettingsOpen,
  type GlideNavItem,
} from './motion';
import { cn } from '@/lib/utils';

type NavKey = 'home' | 'live' | 'about';

const NAV_ITEMS: GlideNavItem<NavKey>[] = [
  { id: 'home', label: '点播', href: '/' },
  { id: 'live', label: '直播', href: '/live', dot: 'live' },
  { id: 'about', label: '关于', href: '/about' },
];

/**
 * 全站导航：
 * - 桌面端（sm+）：毛玻璃单行顶栏（Logo、保留原生 Link 的磁吸滑块导航、⌘K 快捷面板入口、主题、历史、下载、设置）；
 * - 移动端（<sm）：精简毛玻璃顶栏（Logo + 历史 + 下载 + 主题）+ 固定底部标签栏（点播 / 直播 / 设置）。
 */
export function Header({ showSearch = false }: { showSearch?: boolean }) {
  const router = useRouter();
  const pathname = usePathname();
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [query, setQuery] = useState('');
  const searchHistory = useSearchHistory(query);

  useEffect(() => subscribeSettingsOpen(setSettingsOpen), []);

  const activeNav: NavKey =
    pathname === '/live' ? 'live' : pathname === '/about' ? 'about' : 'home';

  const submitSearch = (text: string) => {
    const q = text.trim().slice(0, 100);
    if (!q) return;
    searchHistory.close();
    router.push(`/?s=${encodeURIComponent(q)}`);
    searchHistory.record(q);
  };

  const pickHistory = (text: string) => {
    setQuery(text);
    submitSearch(text);
  };

  return (
    <>
      <header className="sticky top-0 z-40 glass-surface border-b border-line">
        <div className="max-w-6xl mx-auto px-4 h-14 flex items-center gap-2 sm:gap-3">
          <Link
            href="/"
            aria-label="LibreTV 首页"
            className="flex items-center gap-2 shrink-0 transition-transform duration-150 active:scale-95"
          >
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img src="/icons/icon-512.png" alt="LibreTV" className="w-7 h-7 rounded-lg shadow-sm" />
            <span className="text-sm font-bold tracking-tight brand-gradient">LibreTV</span>
          </Link>

          {/* 桌面端主导航：原生 Link + 磁吸滑动指示胶囊 */}
          <div className="hidden sm:flex items-center ml-1">
            <GlideNav items={NAV_ITEMS} value={activeNav} ariaLabel="主导航" />
          </div>

          {showSearch && (
            <form
              className="flex-1 max-w-xl hidden sm:block"
              onSubmit={(e) => {
                e.preventDefault();
                submitSearch(query);
              }}
            >
              <div ref={searchHistory.containerRef} className="relative">
                <input
                  className={cn(
                    'input w-full h-9',
                    searchHistory.visible &&
                      'rounded-b-none border-accent border-b-line bg-surface-raised focus-visible:ring-0'
                  )}
                  aria-label="搜索影片"
                  placeholder="搜索影片..."
                  value={query}
                  maxLength={100}
                  onChange={(e) => {
                    setQuery(e.target.value);
                    searchHistory.resetActive();
                  }}
                  onFocus={searchHistory.onFocus}
                  onKeyDown={(e) => searchHistory.onKeyDown(e, pickHistory)}
                  role="combobox"
                  aria-expanded={searchHistory.visible}
                  aria-controls="header-search-history"
                  aria-autocomplete="list"
                  aria-activedescendant={
                    searchHistory.visible && searchHistory.activeIndex >= 0
                      ? `header-search-history-${searchHistory.activeIndex}`
                      : undefined
                  }
                />
                {searchHistory.visible && (
                  <SearchHistoryDropdown
                    id="header-search-history"
                    matches={searchHistory.matches}
                    activeIndex={searchHistory.activeIndex}
                    onPick={pickHistory}
                    onRemove={searchHistory.remove}
                    onClearAll={searchHistory.clearAll}
                  />
                )}
              </div>
            </form>
          )}

          {/* 窄屏占位 */}
          <div className="flex-1 sm:hidden" />

          {/* 桌面 / 平板：快捷命令入口 + 工具图标 */}
          <nav className="hidden sm:flex items-center gap-1 ml-auto" aria-label="快捷工具">
            <button
              type="button"
              onClick={requestOpenCommandPalette}
              title="全局快捷命令与搜索 (⌘K / Ctrl+K)"
              aria-label="打开快捷命令面板"
              className="inline-flex items-center gap-2 h-8 px-2.5 mr-1 rounded-lg bg-chip/90 border border-line text-xs text-faint hover:text-content hover:border-accent/60 hover:bg-hover transition-all duration-150"
            >
              <Icon name="search" className="w-3.5 h-3.5 shrink-0" />
              <span className="hidden md:inline whitespace-nowrap">搜片 / 跳转</span>
              <kbd className="px-1.5 py-0.5 text-[10px] font-mono rounded bg-surface-raised border border-line text-muted">
                ⌘K
              </kbd>
            </button>
            <ThemeToggle />
            <IconButton label="观看历史" onClick={requestOpenHistory}>
              <Icon name="clock" />
            </IconButton>
            <IconButton label="下载管理" onClick={requestShowDownloadManager}>
              <Icon name="download" />
            </IconButton>
            <IconButton label="设置" onClick={requestOpenSettings}>
              <Icon name="gear" />
            </IconButton>
          </nav>

          {/* 手机顶栏：露出观看历史、下载与主题快捷入口 */}
          <div className="sm:hidden flex items-center gap-1 shrink-0">
            <IconButton label="观看历史" onClick={requestOpenHistory}>
              <Icon name="clock" />
            </IconButton>
            <IconButton label="下载管理" onClick={requestShowDownloadManager}>
              <Icon name="download" />
            </IconButton>
            <ThemeToggle />
          </div>
        </div>
      </header>

      {/* 手机底部固定标签栏：点播 / 直播 / 设置 */}
      <nav
        aria-label="底部导航"
        className="sm:hidden fixed bottom-0 inset-x-0 z-40 border-t border-line glass-surface pb-[env(safe-area-inset-bottom)]"
      >
        <div className="grid grid-cols-3 h-14">
          <BottomTabLink href="/" icon="home" active={pathname === '/' && !settingsOpen}>
            点播
          </BottomTabLink>
          <BottomTabLink href="/live" icon="bolt" active={pathname === '/live' && !settingsOpen}>
            直播
          </BottomTabLink>
          <BottomTabAction
            icon="gear"
            active={settingsOpen}
            onClick={requestOpenSettings}
          >
            设置
          </BottomTabAction>
        </div>
      </nav>
    </>
  );
}

function IconButton({
  label,
  onClick,
  expanded,
  children,
}: {
  label: string;
  onClick: () => void;
  expanded?: boolean;
  children: React.ReactNode;
}) {
  return (
    <button
      className="p-2 rounded-lg text-muted hover:text-content hover:bg-hover transition-all duration-150 hover:-translate-y-0.5 active:scale-95"
      title={label}
      aria-label={label}
      aria-expanded={expanded}
      onClick={onClick}
    >
      {children}
    </button>
  );
}

function BottomTabLink({
  href,
  icon,
  active,
  children,
}: {
  href: string;
  icon: IconName;
  active: boolean;
  children: React.ReactNode;
}) {
  return (
    <Link
      href={href}
      className={cn(
        'flex flex-col items-center justify-center gap-0.5 text-[11px] transition-all duration-150 active:scale-95',
        active ? 'text-accent font-semibold' : 'text-muted hover:text-content'
      )}
    >
      <Icon name={icon} className="w-5 h-5" />
      <span>{children}</span>
    </Link>
  );
}

function BottomTabAction({
  icon,
  active,
  onClick,
  children,
}: {
  icon: IconName;
  active: boolean;
  onClick: () => void;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={cn(
        'flex flex-col items-center justify-center gap-0.5 text-[11px] transition-all duration-150 active:scale-95',
        active ? 'text-accent font-semibold' : 'text-muted hover:text-content'
      )}
    >
      <Icon name={icon} className="w-5 h-5" />
      <span>{children}</span>
    </button>
  );
}
