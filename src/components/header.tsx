'use client';

import Link from 'next/link';
import { useState } from 'react';
import { usePathname, useRouter } from 'next/navigation';
import { ThemeToggle } from './theme';
import { SourceManagerDrawer } from './source-manager';
import { HistoryPanel } from './history-panel';
import { requestShowDownloadManager } from './download-manager';
import { Icon, type IconName } from './icon';
import { SearchHistoryDropdown, useSearchHistory } from './search-history';
import { cn } from '@/lib/utils';

/**
 * 全站导航：
 * - 桌面端（sm+）：单行顶栏（Logo、点播、直播、关于、主题、历史、下载、设置）；
 * - 移动端（<sm）：精简顶栏（Logo + 下载 + 主题）+ 固定底部标签栏（点播 / 直播 / 历史 / 设置），
 *   全部单手拇指一键直达，彻底取消挡住搜索框的顶部折叠汉堡菜单。
 */
export function Header({ showSearch = false }: { showSearch?: boolean }) {
  const router = useRouter();
  const pathname = usePathname();
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [query, setQuery] = useState('');
  const searchHistory = useSearchHistory(query);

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
      <header className="sticky top-0 z-40 bg-surface/90 backdrop-blur border-b border-line">
        <div className="max-w-6xl mx-auto px-4 h-14 flex items-center gap-2 sm:gap-3">
          <Link href="/" aria-label="LibreTV 首页" className="flex items-center gap-2 shrink-0">
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img src="/icons/icon-512.png" alt="LibreTV" className="w-7 h-7 rounded-lg" />
            <span className="sm:hidden text-sm font-semibold text-content">LibreTV</span>
          </Link>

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

          {/* 桌面 / 平板：完整导航 */}
          <nav className="hidden sm:flex items-center gap-1 ml-auto">
            <HeaderLink href="/" active={pathname === '/'}>
              点播
            </HeaderLink>
            <HeaderLink href="/live" active={pathname === '/live'}>
              直播
            </HeaderLink>
            <HeaderLink href="/about" active={pathname === '/about'}>
              关于
            </HeaderLink>
            <ThemeToggle />
            <IconButton label="观看历史" onClick={() => setHistoryOpen(true)}>
              <Icon name="clock" />
            </IconButton>
            <IconButton label="下载管理" onClick={requestShowDownloadManager}>
              <Icon name="download" />
            </IconButton>
            <IconButton label="设置" onClick={() => setSettingsOpen(true)}>
              <Icon name="gear" />
            </IconButton>
          </nav>

          {/* 手机顶栏：只保留次要快捷图标（下载、主题），主导航全部放在底部拇指区 */}
          <div className="sm:hidden flex items-center gap-1 shrink-0">
            <IconButton label="下载管理" onClick={requestShowDownloadManager}>
              <Icon name="download" />
            </IconButton>
            <ThemeToggle />
          </div>
        </div>
      </header>

      {/* 手机底部固定标签栏：拇指区一键直达，不再遮挡顶部搜索框 */}
      <nav
        aria-label="底部导航"
        className="sm:hidden fixed bottom-0 inset-x-0 z-40 border-t border-line bg-surface/95 backdrop-blur pb-[env(safe-area-inset-bottom)]"
      >
        <div className="grid grid-cols-4 h-14">
          <BottomTabLink href="/" icon="home" active={pathname === '/' && !historyOpen && !settingsOpen}>
            点播
          </BottomTabLink>
          <BottomTabLink href="/live" icon="bolt" active={pathname === '/live' && !historyOpen && !settingsOpen}>
            直播
          </BottomTabLink>
          <BottomTabAction
            icon="clock"
            active={historyOpen}
            onClick={() => {
              setSettingsOpen(false);
              setHistoryOpen(true);
            }}
          >
            历史
          </BottomTabAction>
          <BottomTabAction
            icon="gear"
            active={settingsOpen}
            onClick={() => {
              setHistoryOpen(false);
              setSettingsOpen(true);
            }}
          >
            设置
          </BottomTabAction>
        </div>
      </nav>

      <SourceManagerDrawer open={settingsOpen} onClose={() => setSettingsOpen(false)} />
      <HistoryPanel open={historyOpen} onClose={() => setHistoryOpen(false)} />
    </>
  );
}

function HeaderLink({ href, active, children }: { href: string; active: boolean; children: React.ReactNode }) {
  return (
    <Link
      href={href}
      className={cn(
        'px-2.5 py-1.5 rounded-md text-sm transition-colors',
        active ? 'text-content bg-hover' : 'text-muted hover:text-content'
      )}
    >
      {children}
    </Link>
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
      className="p-2 rounded-md text-muted hover:text-content hover:bg-hover transition-colors"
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
        'flex flex-col items-center justify-center gap-0.5 text-[11px] transition-colors',
        active ? 'text-accent font-medium' : 'text-muted hover:text-content'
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
        'flex flex-col items-center justify-center gap-0.5 text-[11px] transition-colors',
        active ? 'text-accent font-medium' : 'text-muted hover:text-content'
      )}
    >
      <Icon name={icon} className="w-5 h-5" />
      <span>{children}</span>
    </button>
  );
}
