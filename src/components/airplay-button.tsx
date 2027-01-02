'use client';

import type { AirPlayState } from '@/lib/airplay';
import { cn } from '@/lib/utils';
import { Icon } from './icon';
import { useToast } from './toast';

/**
 * 网页端隔空播放（AirPlay）入口按钮：
 * - 仅在支持 WebKit AirPlay API 的环境（iOS / iPadOS / macOS Safari 与 iOS WKWebView）渲染；
 * - 无线投送激活时以主题色与脉冲圆点高亮，提示用户当前处于 AirPlay 状态；
 * - 点击同步唤起系统原生 AirPlay 设备选择器（必须在用户点击手势内同步触发）。
 */
export function AirPlayButton({
  state,
  onTrigger,
  variant = 'toolbar',
  className,
}: {
  state: AirPlayState;
  onTrigger: () => boolean;
  /** toolbar：带文字标签的顶栏按钮（点播页）；icon：纯图标紧凑按钮（直播信息条） */
  variant?: 'toolbar' | 'icon';
  className?: string;
}) {
  const { toast } = useToast();

  if (!state.supported) return null;

  const label = state.wireless
    ? '隔空播放中'
    : state.available
      ? '隔空播放 (AirPlay)'
      : '隔空播放（未发现可用设备）';

  const handleClick = () => {
    const opened = onTrigger();
    if (!opened) {
      toast('当前视频暂不支持隔空播放，请稍后重试', 'info');
    } else if (!state.available && !state.wireless) {
      toast('未检测到隔空播放设备，请确认与电视/Apple TV 处于同一 Wi-Fi', 'info');
    }
  };

  if (variant === 'icon') {
    return (
      <button
        type="button"
        className={cn(
          'relative rounded-md p-2 transition-colors',
          state.wireless
            ? 'text-accent bg-accent/10'
            : 'text-muted hover:text-accent hover:bg-hover',
          className
        )}
        onClick={handleClick}
        title={label}
        aria-label={label}
      >
        <Icon name="airplay" className="w-4 h-4" />
        {state.wireless && (
          <span className="absolute top-1.5 right-1.5 h-1.5 w-1.5 rounded-full bg-accent animate-pulse" />
        )}
      </button>
    );
  }

  return (
    <button
      type="button"
      className={cn(
        'btn-ghost btn-sm relative',
        state.wireless && 'border-accent/50 bg-accent/10 text-accent',
        className
      )}
      onClick={handleClick}
      title={label}
      aria-label={label}
    >
      <span className="relative flex items-center justify-center">
        <Icon name="airplay" className={cn('w-4 h-4', state.wireless && 'text-accent')} />
        {state.wireless && (
          <span className="absolute -top-0.5 -right-0.5 h-2 w-2 rounded-full bg-accent animate-pulse" />
        )}
      </span>
      <span className="hidden sm:inline">{state.wireless ? '隔空播放中' : 'AirPlay'}</span>
      <span className="sr-only sm:hidden">{label}</span>
    </button>
  );
}
