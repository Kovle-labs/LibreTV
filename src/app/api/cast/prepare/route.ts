import { NextResponse } from 'next/server';
import { guardRequest, jsonError } from '@/lib/api-guard';
import { allowLivePrivate, isValidProxyUrl } from '@/lib/ssrf';
import { signCastToken } from '@/lib/cast-token';
import { buildCastStreamUrl, publicCastOrigin } from '@/lib/cast-stream';
import { parseProxyEnvInt } from '@/lib/proxy-handlers';
import { getPanStreamSession, isAllowedPanStreamUrl } from '@/lib/pan/stream-session';

export const runtime = 'nodejs';

const DIRECT_MEDIA_RE = /\.(mp4|m4v|mov|webm)$/i;
const DEFAULT_TTL_SECONDS = 12 * 60 * 60;

type CastPrepareFormat = 'ts' | 'mp4';

interface CastFormatInfo {
  format: CastPrepareFormat;
  contentType: string;
  protocolInfo: string;
}

/**
 * 判定投屏输出格式：
 * - mp4/webm 等直链 → 原样透传（电视直接拉取，Range 支持由流接口透传）；
 * - m3u8 及未知后缀 → 交给 ffmpeg 转封装为 MPEG-TS（未知后缀的 mp4 也能被 ffmpeg 兼容）。
 */
function resolveCastFormat(url: string): CastFormatInfo {
  let pathname = '';
  try {
    pathname = new URL(url).pathname;
  } catch {
    /* 交由上游校验兜底 */
  }
  if (DIRECT_MEDIA_RE.test(pathname)) {
    const isWebm = /\.webm$/i.test(pathname);
    return {
      format: 'mp4',
      contentType: isWebm ? 'video/webm' : 'video/mp4',
      protocolInfo: `http-get:*:${isWebm ? 'video/webm' : 'video/mp4'}:*`,
    };
  }
  return {
    format: 'ts',
    contentType: 'video/mpeg',
    protocolInfo: 'http-get:*:video/mpeg:*',
  };
}

function isValidHttpUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

/** POST /api/cast/prepare：登录态，生成电视可访问的签名投屏流地址 */
export async function POST(req: Request) {
  const guarded = guardRequest(req);
  if (guarded) return guarded;

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return jsonError('请求格式错误', 400);
  }
  const bodyRecord =
    body && typeof body === 'object'
      ? (body as { url?: unknown; origin?: unknown; live?: unknown; panSession?: unknown })
      : null;
  const url = bodyRecord && typeof bodyRecord.url === 'string' ? bodyRecord.url.trim() : '';
  const live = bodyRecord?.live === true;
  const panSession =
    bodyRecord && typeof bodyRecord.panSession === 'string' ? bodyRecord.panSession.trim() : '';
  const urlAllowed = live && allowLivePrivate() ? isValidHttpUrl(url) : isValidProxyUrl(url);
  if (!url || !urlAllowed) {
    return jsonError('无效的 URL', 400);
  }

  // 网盘投屏会话校验：仅允许投送当前会话精确白名单内的直链或 HLS 清单，杜绝借共享 Cookie 越权
  if (panSession) {
    const session = getPanStreamSession(panSession);
    if (!session) {
      return jsonError('网盘播放会话已过期，请刷新页面重试', 401);
    }
    if (!isAllowedPanStreamUrl(session, url)) {
      return jsonError('不允许的网盘投屏地址', 403);
    }
  }

  const origin = publicCastOrigin(req, bodyRecord?.origin);
  if (!origin) {
    return jsonError('无法确定投屏地址的 origin，请配置 CAST_PUBLIC_ORIGIN', 500);
  }

  const ttlSeconds = parseProxyEnvInt(
    process.env.CAST_TOKEN_TTL_SECONDS,
    DEFAULT_TTL_SECONDS,
    60,
    7 * 24 * 60 * 60
  );
  const expiresAt = Date.now() + ttlSeconds * 1000;
  const info = resolveCastFormat(url);
  const token = signCastToken({
    u: url,
    e: expiresAt,
    f: info.format,
    ...(live ? { l: 1 as const } : {}),
    ...(panSession ? { ps: panSession } : {}),
  });

  return NextResponse.json({
    castUrl: buildCastStreamUrl(origin, token),
    format: info.format,
    contentType: info.contentType,
    protocolInfo: info.protocolInfo,
    expiresAt,
  });
}
