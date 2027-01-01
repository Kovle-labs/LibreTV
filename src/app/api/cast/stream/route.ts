import { NextResponse } from 'next/server';
import { jsonError } from '@/lib/api-guard';
import { isValidProxyUrl } from '@/lib/ssrf';
import { isPasswordConfigured } from '@/lib/auth';
import { signCastToken, verifyCastToken, type CastTokenPayload } from '@/lib/cast-token';
import {
  buildCastM3u8Response,
  buildCastPassThroughResponse,
  buildCastStreamUrl,
  buildCastTsResponse,
  castInternalOrigin,
  fetchCastUpstream,
  isCastSSRFRejection,
  isM3u8Response,
  originFromRequest,
  readCastM3u8Text,
  rewriteCastM3u8,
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

/**
 * GET /api/cast/stream?token=...
 *
 * 免 Cookie 的投屏流入口，只认 HMAC 签名 token：
 * - f=proxy：上游透传；若目标是 m3u8，则把清单内所有 URI 重新签名并改写为本站地址；
 * - f=mp4：上游直链透传（Range 透传）；
 * - f=ts：用 ffmpeg 把 HLS/未知源转封装为 MPEG-TS 输出（电视 DLNA 兼容）。
 */
export async function GET(req: Request) {
  if (!isPasswordConfigured()) {
    return jsonError('服务器未设置 PASSWORD 环境变量', 503);
  }
  const token = new URL(req.url).searchParams.get('token') || '';
  const payload = verifyCastToken(token);
  if (!payload) return jsonError('投屏链接无效或已过期', 401);
  if (!isValidProxyUrl(payload.u)) return jsonError('无效的 URL', 400);

  if (payload.f === 'ts') return handleRemux(req, payload);
  return handleProxy(req, payload);
}

async function handleProxy(req: Request, payload: CastTokenPayload): Promise<Response> {
  let result: Awaited<ReturnType<typeof fetchCastUpstream>>;
  try {
    result = await fetchCastUpstream(payload.u, req);
  } catch (err) {
    return upstreamErrorResponse(err);
  }
  const { res, finalUrl } = result;
  if (!res.ok) {
    return buildCastPassThroughResponse(res);
  }

  const contentType = res.headers.get('content-type') || '';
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
    // 使用请求自身的 origin：外部电视请求时是公网地址，ffmpeg 内部回环请求时是 127.0.0.1
    const origin = originFromRequest(req);
    return buildCastM3u8Response(rewriteCastM3u8(text, finalUrl, origin, payload.e));
  }

  return buildCastPassThroughResponse(res);
}

async function handleRemux(req: Request, payload: CastTokenPayload): Promise<Response> {
  // ffmpeg 通过站内回环读取签名清单，分片请求仍走本站代理与 SSRF 校验
  const proxyToken = signCastToken({ u: payload.u, e: payload.e, f: 'proxy' });
  const inputUrl = buildCastStreamUrl(castInternalOrigin(), proxyToken);
  const opened = await openFfmpegRemux(inputUrl, { signal: req.signal });
  if (!opened.ok) {
    return jsonError(opened.message, opened.status);
  }
  return buildCastTsResponse(opened.stream);
}
