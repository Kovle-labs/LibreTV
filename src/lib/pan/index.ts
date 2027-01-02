import type { PanProvider } from '../types';
import type { PanDriver } from './driver';
import { quarkDriver } from './quark';

const DRIVERS: Partial<Record<PanProvider, PanDriver>> = {
  quark: quarkDriver,
};

export function getPanDriver(provider: PanProvider): PanDriver | null {
  return DRIVERS[provider] ?? null;
}

/** 从请求头 X-Pan-Cookie 读取用户本机配置的个人网盘 Cookie（严禁记录日志或写入缓存键） */
export function extractPanCookie(req: Request): string {
  return (req.headers.get('x-pan-cookie') || '').trim();
}

/** 解析本次请求使用的网盘 Cookie：仅使用用户本机个人 Cookie，不再读取全局/全站共享 Cookie */
export function resolvePanCookie(req: Request, _provider: PanProvider): string {
  void _provider;
  return extractPanCookie(req);
}
