/**
 * 投屏交接同步状态：在 React 渲染周期之外立即表达「当前是否由远端电视接管播放」。
 *
 * 关键用途：
 * - 成功起投后先同步调用 `enter()` 再调用本机 `pause()` / `suspendForCast()`，
 *   阻断 `video:pause`、`visibilitychange`、卸载与 `ended` 的本机进度回写及无限预取；
 * - 结束投屏交还播放器时在完成重建/进度对齐保护后调用 `leave()`，普通暂停恢复原有逻辑；
 * - 系统原生 AirPlay 继续走本机 `<video>`，不调用本交接状态。
 */
export interface CastHandoff {
  enter(): void;
  leave(): void;
  remote(): boolean;
}

export function createCastHandoff(): CastHandoff {
  let active = false;
  return {
    enter() {
      active = true;
    },
    leave() {
      active = false;
    },
    remote() {
      return active;
    },
  };
}
