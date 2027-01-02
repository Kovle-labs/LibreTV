import { NextResponse } from 'next/server';
import { guardRequest } from '@/lib/api-guard';
import { fetchWithSafeRedirects } from '@/lib/fetch-utils';
import { rewriteM3u8With } from '@/lib/m3u8';
import {
  getPanSessionDispatcher,
  getPanStreamSession,
  isAllowedPanStreamUrl,
  registerPanStreamUrl,
} from '@/lib/pan/stream-session';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const DIRECT_VIDEO_MIME: Record<string, string> = {
  mp4: 'video/mp4',
  m4v: 'video/mp4',
  mov: 'video/quicktime',
  webm: 'video/webm',
};

function inferDirectVideoContentType(extParam: string | null, urlHint: string): string | null {
  const normalizedExt = (extParam || '').trim().toLowerCase();
  if (normalizedExt && DIRECT_VIDEO_MIME[normalizedExt]) {
    return DIRECT_VIDEO_MIME[normalizedExt];
  }
  const pathPart = urlHint.split(/[?#]/, 1)[0];
  const match = pathPart.match(/\.([a-z0-9]+)$/i);
  if (match) {
    const mime = DIRECT_VIDEO_MIME[match[1].toLowerCase()];
    if (mime) return mime;
  }
  return null;
}

/**
 * 网盘 Web 播放代理（仅在用户开启「浏览器内直接播放」时使用）：
 * - 通过内存短时 token 附加网盘所需的 Cookie / User-Agent / Referer，解决夸克 CDN 的 412 与 CORS 限制；
 * - 严格按会话精确 URL 白名单校验（绝不通配 *.quark.cn），防止借共享 Cookie 越权读取网盘私密 API；
 * - 走 fetchWithSafeRedirects 逐跳 SSRF 校验；
 * - 改写 m3u8 清单时自动将子分片/密钥 URL 注册进当前会话白名单并透传 Range。
 */
export async function GET(req: Request) {
  const guarded = guardRequest(req);
  if (guarded) return guarded;

  const reqUrl = new URL(req.url);
  const token = (reqUrl.searchParams.get('t') || '').trim();
  const target = (reqUrl.searchParams.get('u') || '').trim();

  const session = getPanStreamSession(token);
  if (!session) {
    return NextResponse.json({ error: '网盘播放会话已过期，请刷新页面重试' }, { status: 401 });
  }
  if (!target || !isAllowedPanStreamUrl(session, target)) {
    return NextResponse.json({ error: '不允许的网盘流地址' }, { status: 403 });
  }

  const upstreamHeaders: Record<string, string> = { ...session.headers };
  const range = req.headers.get('range');
  if (range) upstreamHeaders.Range = range;

  try {
    const { res: upstream, finalUrl } = await fetchWithSafeRedirects(
      target,
      {
        headers: upstreamHeaders,
        signal: req.signal,
      },
      {
        dispatcher: getPanSessionDispatcher(session, target),
      }
    );

    if (!upstream.ok && upstream.status !== 206) {
      return NextResponse.json(
        { error: `网盘流请求失败 (HTTP ${upstream.status})` },
        { status: upstream.status }
      );
    }

    const isNativeDirect = reqUrl.searchParams.get('native') === '1';
    const contentType = upstream.headers.get('content-type') || '';
    const isM3u8 =
      !isNativeDirect &&
      (/mpegurl|m3u8/i.test(contentType) ||
        finalUrl.toLowerCase().includes('.m3u8') ||
        target.toLowerCase().includes('.m3u8'));

    if (isM3u8) {
      const text = await upstream.text();
      const base = finalUrl || target;
      const rewritten = rewriteM3u8With(text, base, (absUrl) => {
        registerPanStreamUrl(session, absUrl);
        return `/api/pan/stream?t=${encodeURIComponent(token)}&u=${encodeURIComponent(absUrl)}`;
      });
      return new Response(rewritten, {
        status: 200,
        headers: {
          'Content-Type': 'application/vnd.apple.mpegurl; charset=utf-8',
          'Cache-Control': 'no-store',
        },
      });
    }

    // 视频分片 / 直链流式透传（不缓冲整片到内存）
    const outHeaders = new Headers();
    for (const h of ['content-type', 'content-length', 'content-range', 'accept-ranges', 'etag']) {
      const val = upstream.headers.get(h);
      if (val) outHeaders.set(h, val);
    }
    const existingType = (outHeaders.get('content-type') || '').toLowerCase();
    if (!existingType || existingType.startsWith('application/octet-stream')) {
      const inferred = inferDirectVideoContentType(reqUrl.searchParams.get('ext'), finalUrl || target);
      if (inferred) outHeaders.set('content-type', inferred);
    }
    if (upstream.status === 206 && !outHeaders.has('accept-ranges')) {
      outHeaders.set('accept-ranges', 'bytes');
    }
    outHeaders.set('Cache-Control', 'no-store');

    return new Response(upstream.body, {
      status: upstream.status,
      headers: outHeaders,
    });
  } catch (err) {
    if (err instanceof DOMException && err.name === 'AbortError') {
      return new Response(null, { status: 499 });
    }
    return NextResponse.json(
      { error: err instanceof Error ? err.message : '网盘流代理失败' },
      { status: 502 }
    );
  }
}
