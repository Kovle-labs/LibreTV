'use client';

import type { ReactNode } from 'react';

/**
 * 路由切换过渡容器：Next.js App Router 会在每次路由跳转（首页 ↔ 播放页 ↔ 直播页）
 * 时重新挂载 template，从而自然触发柔和的页面进入动效。
 * 动画结束不保留 transform（无 forwards），避免影响子元素 sticky 顶栏与 fixed 定位。
 */
export default function Template({ children }: { children: ReactNode }) {
  return <div className="animate-page-enter min-h-screen">{children}</div>;
}
