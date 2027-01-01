import type { PanProvider } from '../types';
import type { PanDriver } from './driver';
import { quarkDriver } from './quark';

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
