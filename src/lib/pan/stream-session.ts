import { randomBytes } from 'node:crypto';

interface PanStreamSession {
  headers: Record<string, string>;
  allowedHosts: Set<string>;
  expiresAt: number;
}

const SESSION_TTL_MS = 3 * 60 * 60 * 1000;
const MAX_SESSIONS = 200;

/**
 * 内存级短时会话表：保存本次网盘播放所需的请求头（Cookie / UA / Referer），
 * 避免把敏感 Cookie 暴露在 URL query 参数或前端播放器请求中。
 */
const sessions = new Map<string, PanStreamSession>();

function pruneExpired(now = Date.now()): void {
  for (const [k, v] of sessions) {
    if (v.expiresAt <= now) sessions.delete(k);
  }
  while (sessions.size > MAX_SESSIONS) {
    const oldest = sessions.keys().next().value;
    if (!oldest) break;
    sessions.delete(oldest);
  }
}

export function createPanStreamSession(
  headers: Record<string, string>,
  urls: string[]
): string {
  pruneExpired();
  const allowedHosts = new Set<string>();
  for (const u of urls) {
    try {
      allowedHosts.add(new URL(u).hostname.toLowerCase());
    } catch {
      // 忽略无效 URL
    }
  }
  const token = randomBytes(18).toString('base64url');
  sessions.set(token, {
    headers: { ...headers },
    allowedHosts,
    expiresAt: Date.now() + SESSION_TTL_MS,
  });
  return token;
}

export function getPanStreamSession(token: string): PanStreamSession | null {
  if (!token) return null;
  const entry = sessions.get(token);
  if (!entry) return null;
  if (entry.expiresAt <= Date.now()) {
    sessions.delete(token);
    return null;
  }
  return entry;
}

/** 校验目标 URL 是否属于本次网盘会话允许的域名（防止被滥用为开放带 Cookie 代理） */
export function isAllowedPanStreamUrl(session: PanStreamSession, targetUrl: string): boolean {
  try {
    const u = new URL(targetUrl);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
    const host = u.hostname.toLowerCase();
    if (session.allowedHosts.has(host)) return true;
    // 夸克 HLS 分片可能跳转至同级 *.quark.cn CDN 节点
    return host.endsWith('.quark.cn') || host === 'quark.cn';
  } catch {
    return false;
  }
}
