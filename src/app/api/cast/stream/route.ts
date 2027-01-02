import { NextResponse } from 'next/server';
import { jsonError } from '@/lib/api-guard';
import { isPasswordConfigured } from '@/lib/auth';
import { allowLivePrivate, isValidProxyUrl } from '@/lib/ssrf';
import { signCastToken, verifyCastToken, type CastTokenPayload } from '@/lib/cast-token';
import {
  getPanSessionDispatcher,
  getPanStreamSession,
  isAllowedPanStreamUrl,
  registerPanStreamUrl,
  type PanStreamSession,
} from '@/lib/pan/stream-session';
import {
  buildCastM3u8Response,
  buildCastPassThroughHeaders,
  buildCastPassThroughResponse,
  buildCastStreamUrl,
  buildCastTsHeaders,
  buildCastTsResponse,
  castInternalOrigin,
  fetchCastUpstream,
  isCastSSRFRejection,
  isM3u8Response,
  originFromRequest,
  readCastM3u8Text,
  rewriteCastM3u8,
  sniffM3u8Response,
} from '@/lib/cast-stream';
import { openFfmpegRemux } from '@/lib/cast-ffmpeg';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

function upstreamErrorResponse(err: unknown): NextResponse {
  if (isCastSSRFRejection(err)) {
    return jsonError(err instanceof Error ? err.message : '不允许访问私有/保留网络地址', 403);
  }
  return jsonError(
    `投屏流上游请求失败: ${err instanceof Error ? err.message : '未知错误'}`,
    502
  );
}

function isValidHttpUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

function authorize(req: Request): {
  payload: CastTokenPayload | null;
  panSession: PanStreamSession | null;
  error: NextResponse | null;
} {
  if (!isPasswordConfigured()) {
    return { payload: null, panSession: null, error: jsonError('服务器未设置 PASSWORD 环境变量', 503) };
  }
  const token = new URL(req.url).searchParams.get('token') || '';
  const payload = verifyCastToken(token);
  if (!payload) {
    return { payload: null, panSession: null, error: jsonError('投屏链接无效或已过期', 401) };
  }
  const urlAllowed =
    payload.l === 1 && allowLivePrivate()
      ? isValidHttpUrl(payload.u)
      : isValidProxyUrl(payload.u);
  if (!urlAllowed) {
    return { payload: null, panSession: null, error: jsonError('无效的 URL', 400) };
  }
  if (payload.ps) {
    const session = getPanStreamSession(payload.ps);
    if (!session) {
      return { payload: null, panSession: null, error: jsonError('网盘投屏会话已过期，请重新发起投屏', 401) };
    }
    if (!isAllowedPanStreamUrl(session, payload.u)) {
      return { payload: null, panSession: null, error: jsonError('不允许的网盘投屏地址', 403) };
    }
    return { payload, panSession: session, error: null };
  }
  return { payload, panSession: null, error: null };
}

/**
 * GET /api/cast/stream?token=...
 *
 * 免 Cookie 的投屏流入口，只认 HMAC 签名 token：
 * - f=proxy：上游透传；若目标是 m3u8（含无后缀/错误 Content-Type 的清单，嗅探 #EXTM3U），
 *   则把清单内所有 URI 重新签名并改写为本站地址；
 * - f=mp4：上游直链透传（Range 透传）；
 * - f=ts：用 ffmpeg 把 HLS/未知源转封装为 MPEG-TS 输出（电视 DLNA 兼容）。
 */
export async function GET(req: Request) {
  const auth = authorize(req);
  if (auth.error || !auth.payload) {
    return auth.error ?? jsonError('未授权', 401);
  }
  if (auth.payload.f === 'ts') return handleRemux(req, auth.payload);
  return handleProxy(req, auth.payload, auth.panSession);
}

/**
 * HEAD /api/cast/stream?token=...
 *
 * DLNA 电视在直连模式下常先发 HEAD 探测媒体类型；显式处理避免 Next 用 GET
 * 兜底时误启动 ffmpeg。TS 流直接返回媒体头，MP4 透传上游 HEAD 响应头。
 */
export async function HEAD(req: Request) {
  const auth = authorize(req);
  if (auth.error || !auth.payload) {
    return auth.error ?? jsonError('未授权', 401);
  }
  if (auth.payload.f === 'ts') {
    return new NextResponse(null, { status: 200, headers: buildCastTsHeaders() });
  }
  try {
    const { res } = await fetchCastUpstream(auth.payload.u, req, {
      method: 'HEAD',
      allowPrivate: auth.payload.l === 1,
      extraHeaders: auth.panSession?.headers,
      dispatcher: auth.panSession ? getPanSessionDispatcher(auth.panSession, auth.payload.u) : undefined,
    });
    return new NextResponse(null, {
      status: res.status,
      headers: buildCastPassThroughHeaders(res),
    });
  } catch (err) {
    return upstreamErrorResponse(err);
  }
}

async function handleProxy(
  req: Request,
  payload: CastTokenPayload,
  panSession: PanStreamSession | null
): Promise<Response> {
  const isLive = payload.l === 1;
  let result: Awaited<ReturnType<typeof fetchCastUpstream>>;
  try {
    result = await fetchCastUpstream(payload.u, req, {
      allowPrivate: isLive,
      extraHeaders: panSession?.headers,
      dispatcher: panSession ? getPanSessionDispatcher(panSession, payload.u) : undefined,
    });
  } catch (err) {
    return upstreamErrorResponse(err);
  }
  const { res, finalUrl } = result;
  if (!res.ok) {
    return buildCastPassThroughResponse(res);
  }

  const contentType = res.headers.get('content-type') || '';
  // 使用请求自身的 origin：外部电视请求时是公网地址，ffmpeg 内部回环请求时是 127.0.0.1
  const origin = originFromRequest(req);
  const rewriteOpts = {
    live: isLive,
    panSession: payload.ps,
    onRegisterUrl: panSession
      ? (absUrl: string) => registerPanStreamUrl(panSession, absUrl)
      : undefined,
  };

  if (isM3u8Response(finalUrl, contentType)) {
    let text: string;
    try {
      text = await readCastM3u8Text(res);
    } catch (err) {
      return jsonError(
        `读取上游播放列表失败: ${err instanceof Error ? err.message : '未知错误'}`,
        502
      );
    }
    return buildCastM3u8Response(rewriteCastM3u8(text, finalUrl, origin, payload.e, rewriteOpts));
  }

  // 嗅探 #EXTM3U：覆盖无 .m3u8 后缀、Content-Type 为 text/plain/octet-stream 的 HLS 源，
  // 避免未重写的原始分片地址被直接交给 ffmpeg（绕过 SSRF 校验）
  let sniffed: Awaited<ReturnType<typeof sniffM3u8Response>>;
  try {
    sniffed = await sniffM3u8Response(res);
  } catch (err) {
    return jsonError(
      `读取上游响应失败: ${err instanceof Error ? err.message : '未知错误'}`,
      502
    );
  }
  if (sniffed.m3u8 !== null) {
    return buildCastM3u8Response(
      rewriteCastM3u8(sniffed.m3u8, finalUrl, origin, payload.e, rewriteOpts)
    );
  }
  return buildCastPassThroughResponse(sniffed.response ?? res);
}

async function handleRemux(req: Request, payload: CastTokenPayload): Promise<Response> {
  const isLive = payload.l === 1;
  const rawStart = new URL(req.url).searchParams.get('start');
  const parsedStart = rawStart ? Number(rawStart) : 0;
  const startSeconds =
    !isLive && Number.isFinite(parsedStart) && parsedStart > 0
      ? Math.min(Math.floor(parsedStart), 86_400)
      : 0;

  // ffmpeg 通过站内回环读取签名清单，分片请求仍走本站代理与 SSRF 校验
  const proxyToken = signCastToken({
    u: payload.u,
    e: payload.e,
    f: 'proxy',
    ...(isLive ? { l: 1 as const } : {}),
    ...(payload.ps ? { ps: payload.ps } : {}),
  });
  const inputUrl = buildCastStreamUrl(castInternalOrigin(), proxyToken);
  const opened = await openFfmpegRemux(inputUrl, {
    signal: req.signal,
    startSeconds,
    live: isLive,
  });
  if (!opened.ok) {
    return jsonError(opened.message, opened.status);
  }
  return buildCastTsResponse(opened.stream);
}
