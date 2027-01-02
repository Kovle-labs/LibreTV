import crypto from 'node:crypto';
import { getSecret } from './auth';

/**
 * 投屏流签名 token。
 *
 * 电视（DLNA 渲染器）没有浏览器的登录 Cookie，无法访问 /api/proxy，
 * 因此投屏流地址使用「免 Cookie + HMAC 签名 + 过期时间」的鉴权方式：
 * 只有持有有效 token 的请求才能通过 /api/cast/stream 代理取流。
 *
 * 密钥从服务端 secret 经独立域分离派生，与会话签名互不通用。
 */

export type CastFormat = 'ts' | 'mp4' | 'proxy';

export interface CastTokenPayload {
  /** 上游目标地址 */
  u: string;
  /** 过期时间（Unix 毫秒） */
  e: number;
  /** 输出格式：ts=ffmpeg 转封装 MPEG-TS；mp4=直通；proxy=原始透传（分片/清单） */
  f: CastFormat;
  /** 直播流标记（仅直播模式写入 1）：不限速转封装，且在 LIVE_ALLOW_PRIVATE=1 时放行内网源 */
  l?: 1;
  /** 网盘短时流会话 token（仅网盘受控投屏写入，供服务端附加 Cookie/UA/Referer 与精确白名单校验） */
  ps?: string;
}

const FORMATS: ReadonlySet<string> = new Set(['ts', 'mp4', 'proxy']);

function deriveCastKey(): Buffer {
  return crypto.createHmac('sha256', getSecret()).update('libretv::cast-token:v1').digest();
}

function signBody(body: string): string {
  return crypto.createHmac('sha256', deriveCastKey()).update(body).digest('base64url');
}

/** 签发投屏 token：`base64url(payload).base64url(hmac)` */
export function signCastToken(payload: CastTokenPayload): string {
  const data: CastTokenPayload = { u: payload.u, e: payload.e, f: payload.f };
  if (payload.l === 1) data.l = 1;
  if (typeof payload.ps === 'string' && payload.ps.length > 0) data.ps = payload.ps;
  const body = Buffer.from(JSON.stringify(data), 'utf8').toString('base64url');
  return `${body}.${signBody(body)}`;
}

/** 校验投屏 token；签名错误、格式非法或已过期均返回 null */
export function verifyCastToken(token: string, now = Date.now()): CastTokenPayload | null {
  if (!token) return null;
  const dot = token.lastIndexOf('.');
  if (dot <= 0 || dot >= token.length - 1) return null;
  const body = token.slice(0, dot);
  const sig = token.slice(dot + 1);
  const expected = signBody(body);
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;

  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object') return null;
  const p = parsed as Record<string, unknown>;
  if (typeof p.u !== 'string' || p.u.length === 0) return null;
  if (typeof p.e !== 'number' || !Number.isFinite(p.e) || p.e <= now) return null;
  if (typeof p.f !== 'string' || !FORMATS.has(p.f)) return null;
  if (p.l !== undefined && p.l !== 1) return null;
  if (p.ps !== undefined && (typeof p.ps !== 'string' || p.ps.length === 0)) return null;
  const result: CastTokenPayload = { u: p.u, e: p.e, f: p.f as CastFormat };
  if (p.l === 1) result.l = 1;
  if (typeof p.ps === 'string') result.ps = p.ps;
  return result;
}
