import { randomBytes } from 'node:crypto';
import type { Dispatcher } from 'undici';
import { createUpstreamDispatcher } from '../ssrf';

export interface PanStreamSession {
  headers: Record<string, string>;
  /** 精确 URL 白名单：仅允许本次播放的清单及由 rewriteM3u8With 动态注册的子分片 URI */
  allowedUrls: Set<string>;
  expiresAt: number;
  /** 本会话专属的 Keep-Alive 连接池（内建连接级 SSRF 校验），消除跨境每分片冷握手 */
  dispatcher?: Dispatcher;
}

const SESSION_TTL_MS = 3 * 60 * 60 * 1000;
const MAX_SESSIONS = 200;
const MAX_URLS_PER_SESSION = 8_000;

/**
 * 内存级短时会话表（LRU 淘汰）：保存本次网盘播放所需的请求头（Cookie / UA / Referer）
 * 与精确 URL 白名单，避免把敏感 Cookie 暴露给前端，也防止借共享 Cookie 越权访问网盘其他 API。
 */
const sessions = new Map<string, PanStreamSession>();

function normalizeHttpUrl(raw: string): string | null {
  try {
    const u = new URL(raw);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    return u.toString();
  } catch {
    return null;
  }
}

function disposeSession(session: PanStreamSession): void {
  if (session.dispatcher) {
    const d = session.dispatcher;
    session.dispatcher = undefined;
    d.close().catch(() => {});
  }
}

function pruneExpired(now = Date.now()): void {
  for (const [k, v] of sessions) {
    if (v.expiresAt <= now) {
      disposeSession(v);
      sessions.delete(k);
    }
  }
  while (sessions.size > MAX_SESSIONS) {
    const oldest = sessions.keys().next().value;
    if (!oldest) break;
    const entry = sessions.get(oldest);
    if (entry) disposeSession(entry);
    sessions.delete(oldest);
  }
}

export function createPanStreamSession(
  headers: Record<string, string>,
  urls: string[]
): string {
  pruneExpired();
  const allowedUrls = new Set<string>();
  for (const u of urls) {
    const normalized = normalizeHttpUrl(u);
    if (normalized) allowedUrls.add(normalized);
  }
  const token = randomBytes(18).toString('base64url');
  sessions.set(token, {
    headers: { ...headers },
    allowedUrls,
    expiresAt: Date.now() + SESSION_TTL_MS,
  });
  return token;
}

export function getPanStreamSession(token: string): PanStreamSession | null {
  if (!token) return null;
  const entry = sessions.get(token);
  if (!entry) return null;
  if (entry.expiresAt <= Date.now()) {
    disposeSession(entry);
    sessions.delete(token);
    return null;
  }
  // LRU：命中后移到末尾，避免活跃会话被新会话淘汰
  sessions.delete(token);
  sessions.set(token, entry);
  return entry;
}

/** 改写 m3u8 清单时把其中出现的子清单/分片/密钥绝对 URL 注册进当前会话精确白名单 */
export function registerPanStreamUrl(session: PanStreamSession, absUrl: string): void {
  const normalized = normalizeHttpUrl(absUrl);
  if (!normalized) return;
  if (session.allowedUrls.size >= MAX_URLS_PER_SESSION && !session.allowedUrls.has(normalized)) {
    return;
  }
  session.allowedUrls.add(normalized);
}

/** 仅允许访问当前会话明确注册过的媒体清单或分片 URL，严禁整域通配 */
export function isAllowedPanStreamUrl(session: PanStreamSession, targetUrl: string): boolean {
  const normalized = normalizeHttpUrl(targetUrl);
  if (!normalized) return false;
  return session.allowedUrls.has(normalized);
}

/** 获取当前网盘播放会话专属的 Keep-Alive 连接池（首次使用时按需创建） */
export function getPanSessionDispatcher(session: PanStreamSession, targetUrl?: string): Dispatcher {
  if (!session.dispatcher) {
    session.dispatcher = createUpstreamDispatcher({
      allowPrivate: false,
      keepAlive: true,
      url: targetUrl,
    });
  }
  return session.dispatcher;
}
