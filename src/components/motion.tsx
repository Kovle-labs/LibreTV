'use client';

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { createPortal } from 'react-dom';
import Link from 'next/link';
import { usePathname, useRouter } from 'next/navigation';
import { useLiveQuery } from 'dexie-react-hooks';
import { db, type HistoryEntry } from '@/lib/db';
import { resolveSource, useAppStore } from '@/lib/store';
import { buildWatchUrl, cn, hasOpenModal } from '@/lib/utils';
import { Icon, type IconName } from './icon';
import { useTheme } from './theme';
import { useFocusTrap } from './use-focus-trap';
import { SourceManagerDrawer } from './source-manager';
import { HistoryPanel } from './history-panel';
import { requestShowDownloadManager } from './download-manager';

export interface GlideTabItem<T extends string> {
  id: T;
  label: string;
  icon?: IconName;
  dot?: 'live';
}

export interface GlideNavItem<T extends string> extends GlideTabItem<T> {
  href: string;
}

interface IndicatorState {
  left: number;
  width: number;
  ready: boolean;
}

function useGlideIndicator<T extends string>(
  value: T,
  containerRef: React.RefObject<HTMLElement | null>,
  itemRefs: React.MutableRefObject<Map<T, HTMLElement>>,
  depsKey: string
): IndicatorState {
  const [indicator, setIndicator] = useState<IndicatorState>({
    left: 0,
    width: 0,
    ready: false,
  });

  const measure = useCallback(() => {
    const activeEl = itemRefs.current.get(value);
    if (!activeEl) return;
    const left = activeEl.offsetLeft;
    const width = activeEl.offsetWidth;
    setIndicator((prev) =>
      prev.ready && prev.left === left && prev.width === width ? prev : { left, width, ready: true }
    );
  }, [value, itemRefs]);

  useLayoutEffect(() => {
    measure();
  }, [measure, depsKey]);

  useEffect(() => {
    const el = containerRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(() => measure());
    ro.observe(el);
    const activeEl = itemRefs.current.get(value);
    if (activeEl) ro.observe(activeEl);
    return () => ro.disconnect();
  }, [containerRef, itemRefs, value, measure, depsKey]);

  return indicator;
}

/**
 * 磁吸滑动分段选项卡：
 * - Roving tabindex（激活项 tabIndex=0，其余 -1）+ 方向键/Home/End 切换并同步移动焦点；
 * - 尺寸未变化时不重复 setState，避免虚拟列表滚动或高频更新触发多余测量。
 */
export function GlideTabs<T extends string>({
  tabs,
  value,
  onChange,
  ariaLabel,
  size = 'md',
  fullWidth = false,
  variant = 'pill',
  className,
}: {
  tabs: GlideTabItem<T>[];
  value: T;
  onChange: (id: T) => void;
  ariaLabel: string;
  size?: 'sm' | 'md';
  fullWidth?: boolean;
  variant?: 'pill' | 'soft';
  className?: string;
}) {
  const containerRef = useRef<HTMLDivElement>(null);
  const btnRefs = useRef<Map<T, HTMLElement>>(new Map());
  const depsKey = tabs.map((t) => `${t.id}:${t.label}`).join('|');
  const indicator = useGlideIndicator(value, containerRef, btnRefs, depsKey);

  const selectByIndex = (nextIdx: number) => {
    const target = tabs[nextIdx];
    if (!target) return;
    onChange(target.id);
    btnRefs.current.get(target.id)?.focus();
  };

  return (
    <div
      ref={containerRef}
      role="tablist"
      aria-label={ariaLabel}
      className={cn(
        'relative inline-flex items-center p-0.5 rounded-xl border border-line bg-chip/90 gap-0.5 select-none',
        fullWidth && 'flex w-full',
        className
      )}
      onKeyDown={(e) => {
        const idx = tabs.findIndex((t) => t.id === value);
        if (idx === -1) return;
        if (e.key === 'ArrowRight') {
          e.preventDefault();
          selectByIndex((idx + 1) % tabs.length);
        } else if (e.key === 'ArrowLeft') {
          e.preventDefault();
          selectByIndex((idx - 1 + tabs.length) % tabs.length);
        } else if (e.key === 'Home') {
          e.preventDefault();
          selectByIndex(0);
        } else if (e.key === 'End') {
          e.preventDefault();
          selectByIndex(tabs.length - 1);
        }
      }}
    >
      <span
        aria-hidden
        className={cn(
          'glide-indicator pointer-events-none absolute top-0.5 bottom-0.5 left-0 rounded-[9px]',
          variant === 'pill'
            ? 'bg-surface-raised border border-accent/25 shadow-sm'
            : 'bg-accent/15 border border-accent/25',
          indicator.ready ? 'opacity-100' : 'opacity-0'
        )}
        style={{
          width: `${indicator.width}px`,
          transform: `translate3d(${indicator.left}px, 0, 0)`,
        }}
      />
      {tabs.map((t) => {
        const active = t.id === value;
        return (
          <button
            key={t.id}
            ref={(node) => {
              if (node) btnRefs.current.set(t.id, node);
              else btnRefs.current.delete(t.id);
            }}
            type="button"
            role="tab"
            tabIndex={active ? 0 : -1}
            aria-selected={active}
            onClick={() => onChange(t.id)}
            className={cn(
              'relative z-[1] inline-flex items-center justify-center gap-1.5 whitespace-nowrap rounded-[9px] transition-colors duration-150',
              'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40',
              fullWidth && 'flex-1 min-w-0',
              size === 'sm' ? 'px-2.5 py-1 text-xs' : 'px-3 py-1.5 text-xs sm:text-[13px]',
              active
                ? variant === 'soft'
                  ? 'text-accent font-semibold'
                  : 'text-content font-semibold'
                : 'text-muted hover:text-content'
            )}
          >
            {t.dot === 'live' && <span className="live-dot !w-1.5 !h-1.5 shrink-0" />}
            {t.icon && <Icon name={t.icon} className="w-3.5 h-3.5 shrink-0" />}
            <span className="truncate">{t.label}</span>
          </button>
        );
      })}
    </div>
  );
}

/**
 * 磁吸滑动路由导航（保留原生 Link + aria-current="page"，支持中键/⌘+点击新标签打开与复制链接）。
 */
export function GlideNav<T extends string>({
  items,
  value,
  ariaLabel,
  className,
}: {
  items: GlideNavItem<T>[];
  value: T;
  ariaLabel: string;
  className?: string;
}) {
  const containerRef = useRef<HTMLElement>(null);
  const linkRefs = useRef<Map<T, HTMLElement>>(new Map());
  const depsKey = items.map((t) => `${t.id}:${t.label}`).join('|');
  const indicator = useGlideIndicator(value, containerRef, linkRefs, depsKey);

  return (
    <nav
      ref={containerRef}
      aria-label={ariaLabel}
      className={cn(
        'relative inline-flex items-center p-0.5 rounded-xl border border-line bg-chip/90 gap-0.5 select-none',
        className
      )}
    >
      <span
        aria-hidden
        className={cn(
          'glide-indicator pointer-events-none absolute top-0.5 bottom-0.5 left-0 rounded-[9px]',
          'bg-surface-raised border border-accent/25 shadow-sm',
          indicator.ready ? 'opacity-100' : 'opacity-0'
        )}
        style={{
          width: `${indicator.width}px`,
          transform: `translate3d(${indicator.left}px, 0, 0)`,
        }}
      />
      {items.map((item) => {
        const active = item.id === value;
        return (
          <Link
            key={item.id}
            ref={(node) => {
              if (node) linkRefs.current.set(item.id, node);
              else linkRefs.current.delete(item.id);
            }}
            href={item.href}
            aria-current={active ? 'page' : undefined}
            className={cn(
              'relative z-[1] inline-flex items-center justify-center gap-1.5 whitespace-nowrap rounded-[9px] px-2.5 py-1 text-xs transition-colors duration-150',
              'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40',
              active ? 'text-content font-semibold' : 'text-muted hover:text-content'
            )}
          >
            {item.dot === 'live' && <span className="live-dot !w-1.5 !h-1.5 shrink-0" />}
            {item.icon && <Icon name={item.icon} className="w-3.5 h-3.5 shrink-0" />}
            <span>{item.label}</span>
          </Link>
        );
      })}
    </nav>
  );
}

/** 正在播放律动音柱（用于当前剧集与当前直播频道） */
export function EqualizerBars({ className }: { className?: string }) {
  return (
    <span className={cn('eq-bars shrink-0', className)} aria-hidden>
      <span />
      <span />
      <span />
    </span>
  );
}

const OPEN_CMD_EVENT = 'libretv:open-command-palette';
const OPEN_SETTINGS_EVENT = 'libretv:open-settings';
const OPEN_HISTORY_EVENT = 'libretv:open-history';
const SETTINGS_STATE_EVENT = 'libretv:settings-open-change';

export function requestOpenCommandPalette() {
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent(OPEN_CMD_EVENT));
  }
}

export function requestOpenSettings() {
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent(OPEN_SETTINGS_EVENT));
  }
}

export function requestOpenHistory() {
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent(OPEN_HISTORY_EVENT));
  }
}

export function subscribeSettingsOpen(cb: (open: boolean) => void): () => void {
  if (typeof window === 'undefined') return () => {};
  const handler = (e: Event) => cb(Boolean((e as CustomEvent<boolean>).detail));
  window.addEventListener(SETTINGS_STATE_EVENT, handler);
  return () => window.removeEventListener(SETTINGS_STATE_EVENT, handler);
}

/** 播放器处于原生全屏或 Artplayer 网页全屏时返回 true：此时禁止弹出遮挡/抢焦点的浮层 */
function isPlayerFullscreen(): boolean {
  if (typeof document === 'undefined') return false;
  return Boolean(document.fullscreenElement || document.querySelector('.art-fullscreen-web'));
}

/**
 * 全站常驻覆盖层（挂载于 Providers）：
 * - 统一托管设置抽屉、观看历史抽屉与 ⌘K 快捷命令面板；
 * - 播放页（不渲染 Header）也能正常使用 ⌘K 与快捷打开设置/历史/下载。
 */
export function GlobalOverlays() {
  const pathname = usePathname();
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(false);

  const setSettings = useCallback((open: boolean) => {
    setSettingsOpen(open);
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent(SETTINGS_STATE_EVENT, { detail: open }));
    }
  }, []);

  // 路由切换时自动关闭全局抽屉，避免跳转至播放页/直播页后遮罩仍挡住画面
  useEffect(() => {
    setSettings(false);
    setHistoryOpen(false);
  }, [pathname, setSettings]);

  useEffect(() => {
    const onSettings = () => setSettings(true);
    const onHistory = () => setHistoryOpen(true);
    window.addEventListener(OPEN_SETTINGS_EVENT, onSettings);
    window.addEventListener(OPEN_HISTORY_EVENT, onHistory);
    return () => {
      window.removeEventListener(OPEN_SETTINGS_EVENT, onSettings);
      window.removeEventListener(OPEN_HISTORY_EVENT, onHistory);
    };
  }, [setSettings]);

  return (
    <>
      <SourceManagerDrawer open={settingsOpen} onClose={() => setSettings(false)} />
      <HistoryPanel open={historyOpen} onClose={() => setHistoryOpen(false)} />
      <CommandPalette
        onOpenSettings={() => setSettings(true)}
        onOpenHistory={() => setHistoryOpen(true)}
        onOpenDownloads={requestShowDownloadManager}
      />
    </>
  );
}

interface CommandItem {
  id: string;
  label: string;
  hint?: string;
  badge?: string;
  icon: ReactNode;
  run: () => void;
}

const LISTBOX_ID = 'libretv-command-palette-list';

/**
 * 全局快捷命令面板（⌘K / Ctrl+K）：
 * - 全屏（原生全屏 / Artplayer 网页全屏）或已有模态弹窗时不抢焦点；
 * - 完整中文输入法组合态保护（isComposing / keyCode === 229）；
 * - 复用 useFocusTrap 约束 Tab 循环并归还焦点 + 锁定背景滚动 + 键盘切换自动滚入视野。
 */
export function CommandPalette({
  onOpenSettings,
  onOpenHistory,
  onOpenDownloads,
}: {
  onOpenSettings: () => void;
  onOpenHistory: () => void;
  onOpenDownloads: () => void;
}) {
  const router = useRouter();
  const { resolved, setTheme } = useTheme();
  const customAPIs = useAppStore((s) => s.customAPIs);
  const envSources = useAppStore((s) => s.envSources);

  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [activeIdx, setActiveIdx] = useState(0);
  const dialogRef = useRef<HTMLDivElement>(null);
  const itemRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const keyboardNavRef = useRef(false);
  const lastPointerRef = useRef<{ x: number; y: number } | null>(null);

  useFocusTrap(open, dialogRef);

  const recentHistory = useLiveQuery<HistoryEntry[]>(
    () => (open ? db.history.orderBy('timestamp').reverse().limit(3).toArray() : Promise.resolve([] as HistoryEntry[])),
    [open]
  );

  // 打开时锁定背景滚动，避免模态下背景滚动穿透
  useEffect(() => {
    if (!open) return;
    const prev = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      document.body.style.overflow = prev;
    };
  }, [open]);

  // 全局 ⌘K / Ctrl+K 与外部事件监听（全屏与已有模态弹窗时拒绝打开；Escape 捕获阶段优先截断）
  useEffect(() => {
    const canOpen = () => !hasOpenModal() && !isPlayerFullscreen();
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === 'Escape' && open) {
        e.preventDefault();
        e.stopImmediatePropagation();
        setOpen(false);
        return;
      }
      if (e.repeat || e.defaultPrevented) return;
      if ((e.metaKey || e.ctrlKey) && !e.altKey && e.key.toLowerCase() === 'k') {
        if (!open && !canOpen()) return;
        e.preventDefault();
        setOpen((v) => !v);
      }
    };
    const onOpenEvt = () => {
      if (canOpen()) setOpen(true);
    };
    window.addEventListener('keydown', onKeyDown, true);
    window.addEventListener(OPEN_CMD_EVENT, onOpenEvt);
    return () => {
      window.removeEventListener('keydown', onKeyDown, true);
      window.removeEventListener(OPEN_CMD_EVENT, onOpenEvt);
    };
  }, [open]);

  useEffect(() => {
    if (open) {
      setQuery('');
      setActiveIdx(0);
      lastPointerRef.current = null;
    }
  }, [open]);

  const close = useCallback(() => setOpen(false), []);

  const items = useMemo<CommandItem[]>(() => {
    const trimmed = query.trim();
    const list: CommandItem[] = [];

    if (trimmed) {
      list.push({
        id: 'search-now',
        label: `聚合搜索「${trimmed}」`,
        hint: '在所有已启用点播源与网盘源中搜索',
        badge: 'Enter',
        icon: <Icon name="search" className="w-4 h-4 text-accent" />,
        run: () => {
          close();
          router.push(`/?s=${encodeURIComponent(trimmed.slice(0, 100))}`);
        },
      });
    }

    for (const h of recentHistory ?? []) {
      if (trimmed && !h.title.toLowerCase().includes(trimmed.toLowerCase())) continue;
      const src = resolveSource({ customAPIs, envSources }, h.sourceKey);
      list.push({
        id: `hist-${h.id}`,
        label: `继续观看《${h.title}》`,
        hint: `${src?.name ?? (h.panProvider ? '夸克网盘 4K' : h.sourceKey)}${h.totalEpisodes > 0 ? ` · 第 ${h.episodeIndex + 1} 集` : ''}`,
        badge: '续播',
        icon: <Icon name="clock" className="w-4 h-4 text-accent" />,
        run: () => {
          close();
          router.push(
            buildWatchUrl({
              sourceKey: h.sourceKey,
              vodId: h.vodId,
              index: h.episodeIndex,
              title: h.title,
              sourceUrl: src?.url ?? h.sourceUrl,
              detail: src?.detail,
              panProvider: h.panProvider,
              panShare: h.panShare,
              panPwd: h.panPwd,
            })
          );
        },
      });
    }

    const actions: CommandItem[] = [
      {
        id: 'go-home',
        label: '前往点播首页',
        hint: '推荐、搜索与继续观看',
        icon: <Icon name="home" className="w-4 h-4 text-muted" />,
        run: () => {
          close();
          router.push('/');
        },
      },
      {
        id: 'go-live',
        label: '前往电视直播',
        hint: 'IPTV 频道、EPG 节目单与测活',
        icon: <Icon name="bolt" className="w-4 h-4 text-danger" />,
        run: () => {
          close();
          router.push('/live');
        },
      },
      {
        id: 'open-history',
        label: '打开观看历史',
        hint: '查阅与搜索本地观影记录',
        icon: <Icon name="clock" className="w-4 h-4 text-muted" />,
        run: () => {
          close();
          onOpenHistory();
        },
      },
      {
        id: 'open-downloads',
        label: '打开下载管理',
        hint: '查看离线缓存与并发任务进度',
        icon: <Icon name="download" className="w-4 h-4 text-muted" />,
        run: () => {
          close();
          onOpenDownloads();
        },
      },
      {
        id: 'open-settings',
        label: '打开设置中心',
        hint: '点播源、网盘 4K、直播源与播放偏好',
        icon: <Icon name="gear" className="w-4 h-4 text-muted" />,
        run: () => {
          close();
          onOpenSettings();
        },
      },
      {
        id: 'toggle-theme',
        label: resolved === 'dark' ? '切换为亮色主题' : '切换为曜石暗色主题',
        hint: '实时切换全局亮暗外观',
        icon: <Icon name={resolved === 'dark' ? 'sun' : 'moon'} className="w-4 h-4 text-warning" />,
        run: () => {
          setTheme(resolved === 'dark' ? 'light' : 'dark');
          close();
        },
      },
    ];

    const kw = trimmed.toLowerCase();
    for (const act of actions) {
      if (!kw || act.label.toLowerCase().includes(kw) || act.hint?.toLowerCase().includes(kw)) {
        list.push(act);
      }
    }

    return list;
  }, [query, recentHistory, customAPIs, envSources, resolved, setTheme, router, close, onOpenHistory, onOpenDownloads, onOpenSettings]);

  useEffect(() => {
    setActiveIdx(0);
  }, [query]);

  // 键盘移动高亮后自动滚动到可视区域，避免执行看不见的命令
  useEffect(() => {
    if (!open || !keyboardNavRef.current) return;
    keyboardNavRef.current = false;
    itemRefs.current[activeIdx]?.scrollIntoView({ block: 'nearest' });
  }, [activeIdx, open]);

  if (!open || typeof document === 'undefined') return null;

  const activeOptionId = items[activeIdx] ? `${LISTBOX_ID}-opt-${items[activeIdx].id}` : undefined;

  return createPortal(
    <div
      className="fixed inset-0 z-[70] flex items-start justify-center pt-[12vh] px-4 bg-black/55 backdrop-blur-sm animate-fade-in"
      onClick={(e) => {
        if (e.target === e.currentTarget) close();
      }}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-label="快捷命令与搜索"
        tabIndex={-1}
        className="w-full max-w-lg rounded-2xl bg-surface-raised border border-line shadow-2xl overflow-hidden animate-spring-pop outline-none"
      >
        <div className="flex items-center gap-2.5 px-4 py-3 border-b border-line">
          <Icon name="search" className="w-4 h-4 text-accent shrink-0" />
          <input
            className="flex-1 min-w-0 bg-transparent text-sm text-content placeholder:text-faint focus:outline-none"
            placeholder="输入片名搜索，或跳转直播 / 设置 / 历史 / 主题…"
            value={query}
            role="combobox"
            aria-label="快捷命令搜索"
            aria-expanded={items.length > 0}
            aria-controls={LISTBOX_ID}
            aria-autocomplete="list"
            aria-activedescendant={activeOptionId}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing || e.keyCode === 229 || e.defaultPrevented) return;
              if (e.key === 'ArrowDown') {
                e.preventDefault();
                keyboardNavRef.current = true;
                setActiveIdx((i) => (items.length ? (i + 1) % items.length : 0));
              } else if (e.key === 'ArrowUp') {
                e.preventDefault();
                keyboardNavRef.current = true;
                setActiveIdx((i) => (items.length ? (i - 1 + items.length) % items.length : 0));
              } else if (e.key === 'Enter' && !e.repeat && items[activeIdx]) {
                e.preventDefault();
                items[activeIdx].run();
              }
            }}
          />
          <kbd className="hidden sm:inline-flex items-center px-1.5 py-0.5 text-[10px] font-mono rounded-md bg-chip border border-line text-faint shrink-0">
            ESC
          </kbd>
        </div>
        <div
          id={LISTBOX_ID}
          role="listbox"
          aria-label="可用命令"
          className="max-h-[min(60vh,380px)] overflow-y-auto scrollbar-thin p-2 space-y-0.5"
        >
          {items.map((item, idx) => {
            const active = idx === activeIdx;
            return (
              <button
                key={item.id}
                id={`${LISTBOX_ID}-opt-${item.id}`}
                ref={(el) => {
                  itemRefs.current[idx] = el;
                }}
                type="button"
                role="option"
                tabIndex={-1}
                aria-selected={active}
                onMouseMove={(e) => {
                  const prev = lastPointerRef.current;
                  if (prev && prev.x === e.clientX && prev.y === e.clientY) return;
                  lastPointerRef.current = { x: e.clientX, y: e.clientY };
                  if (activeIdx !== idx) setActiveIdx(idx);
                }}
                onClick={item.run}
                className={cn(
                  'w-full flex items-center gap-3 px-3 py-2.5 rounded-xl text-left transition-colors',
                  active ? 'bg-accent/15 ring-1 ring-accent/30 text-content' : 'text-muted hover:bg-hover'
                )}
              >
                <span className="shrink-0">{item.icon}</span>
                <span className="min-w-0 flex-1">
                  <span className="block text-sm font-medium text-content truncate">{item.label}</span>
                  {item.hint && <span className="block text-xs text-faint truncate mt-0.5">{item.hint}</span>}
                </span>
                {item.badge && (
                  <span className="tag bg-chip border border-line text-faint text-[10px] shrink-0">
                    {item.badge}
                  </span>
                )}
              </button>
            );
          })}
        </div>
      </div>
    </div>,
    document.body
  );
}
