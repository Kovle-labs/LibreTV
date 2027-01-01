import type { PanProvider } from '../types';
import type { PanDriver } from './driver';
import { quarkDriver } from './quark';
import { getSharedPanCookie } from './shared-cookie';

const DRIVERS: Partial<Record<PanProvider, PanDriver>> = {
  quark: quarkDriver,
};

export function getPanDriver(provider: PanProvider): PanDriver | null {
  return DRIVERS[provider] ?? null;
}

/** 从请求头 X-Pan-Cookie 读取用户手动填写的网盘 Cookie（严禁记录日志或写入缓存键） */
export function extractPanCookie(req: Request): string {
  return (req.headers.get('x-pan-cookie') || '').trim();
}

/** 解析本次请求最终使用的网盘 Cookie：用户本机个人 Cookie 优先，未填时回退至全站共享 Cookie */
export function resolvePanCookie(req: Request, provider: PanProvider): string {
  const personal = extractPanCookie(req);
  if (personal) return personal;
  return getSharedPanCookie(provider);
}
