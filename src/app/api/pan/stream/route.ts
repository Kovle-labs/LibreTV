import { NextResponse } from 'next/server';
import { guardRequest } from '@/lib/api-guard';
import { rewriteM3u8With } from '@/lib/m3u8';
import { getPanStreamSession, isAllowedPanStreamUrl } from '@/lib/pan/stream-session';

export const runtime = 'nodejs';

/**
 * 网盘 Web 播放代理（仅在用户开启「浏览器内直接播放」时使用）：
 * - 通过内存短时 token 附加网盘所需的 Cookie / User-Agent / Referer，解决夸克 CDN 的 412 与 CORS 限制；
 * - 若返回的是 m3u8 清单，自动把子分片 URI 重写回本代理；
 * - 完整透传 Range 请求头，支持进度条拖动。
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
    const upstream = await fetch(target, {
      headers: upstreamHeaders,
      redirect: 'follow',
      signal: req.signal,
    });

    if (!upstream.ok && upstream.status !== 206) {
      return NextResponse.json(
        { error: `网盘流请求失败 (HTTP ${upstream.status})` },
        { status: upstream.status }
      );
    }

    const contentType = upstream.headers.get('content-type') || '';
    const isM3u8 =
      /mpegurl|m3u8/i.test(contentType) ||
      target.toLowerCase().includes('.m3u8');

    if (isM3u8) {
      const text = await upstream.text();
      const base = upstream.url || target;
      const rewritten = rewriteM3u8With(text, base, (absUrl) => {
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
