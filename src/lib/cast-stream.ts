import { NextResponse } from 'next/server';
import type { Dispatcher } from 'undici';
import { fetchWithSafeRedirects } from './fetch-utils';
import { rewriteM3u8With } from './m3u8';
import { signCastToken } from './cast-token';

/**
 * 投屏流工具：上游抓取、m3u8 签名重写、响应构造、origin 解析。
 *
 * 与 /api/proxy 的差异：
 * - 不依赖登录 Cookie，鉴权由 cast-token 完成；
 * - 媒体流可能持续很久（整部电影/电视拉流），因此只用 headerTimeoutMs
 *   限制「等待响应头」的时间，拿到响应头后不再对 body 设总超时；
 * - m3u8 的每个子 URI 都要重新签名，且输出绝对地址。
 */

export const CAST_HEADER_TIMEOUT_MS = 15_000;
export const CAST_M3U8_READ_TIMEOUT_MS = 15_000;

const CAST_UA =
  process.env.USER_AGENT ||
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36';

function isLocalHost(host: string): boolean {
  const h = host.toLowerCase();
  return (
    h.startsWith('localhost') ||
    h.startsWith('127.') ||
    h.startsWith('[::1]') ||
    h.startsWith('10.') ||
    h.startsWith('192.168.') ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(h)
  );
}

/** 校验请求头里的 Host 是否像合法主机名（含端口），防止异常反代头拼出非法 origin */
function isSafeHost(host: string): boolean {
  return /^[A-Za-z0-9.\-:\[\]]+$/.test(host) && !host.startsWith('.') && !host.includes('..');
}

/** 从请求头推导外部可访问的 origin（x-forwarded-* 优先，用于反向代理场景） */
export function originFromRequest(req: Request): string {
  const host =
    req.headers.get('x-forwarded-host')?.split(',')[0]?.trim() ||
    req.headers.get('host')?.trim() ||
    '';
  if (!host || !isSafeHost(host)) return '';
  const forwardedProto = req.headers.get('x-forwarded-proto')?.split(',')[0]?.trim().toLowerCase();
  const proto = forwardedProto === 'http' || forwardedProto === 'https'
    ? forwardedProto
    : (isLocalHost(host) ? 'http' : 'https');
  return `${proto}://${host}`;
}

/**
 * 给电视使用的公网 origin：CAST_PUBLIC_ORIGIN 优先；
 * 其次采用前端上报的 window.location.origin（需与请求 Host 一致，
 * 解决 HTTP 公网 IP 部署时按 Host 猜成 https 的问题）；最后才按请求头推导。
 */
export function publicCastOrigin(req: Request, clientOrigin?: unknown): string {
  const configured = process.env.CAST_PUBLIC_ORIGIN?.trim().replace(/\/+$/, '');
  if (configured) return configured;
  if (typeof clientOrigin === 'string' && clientOrigin.length > 0) {
    try {
      const parsed = new URL(clientOrigin);
      const host =
        req.headers.get('x-forwarded-host')?.split(',')[0]?.trim() ||
        req.headers.get('host')?.trim() ||
        '';
      if (
        (parsed.protocol === 'http:' || parsed.protocol === 'https:') &&
        host.length > 0 &&
        parsed.host.toLowerCase() === host.toLowerCase()
      ) {
        return parsed.origin;
      }
    } catch {
      /* 非法 origin 忽略，走请求头推导 */
    }
  }
  return originFromRequest(req);
}

/** ffmpeg 内部回环 origin：用于读取本站签名清单，避免绕行公网与 TLS */
export function castInternalOrigin(): string {
  const configured = process.env.CAST_INTERNAL_ORIGIN?.trim().replace(/\/+$/, '');
  if (configured) return configured;
  const port = process.env.PORT?.trim() || '8080';
  return `http://127.0.0.1:${port}`;
}

/** m3u8 判定：Content-Type 或（剥离 query/hash 后的）URL 后缀 */
export function isM3u8Response(targetUrl: string, contentType: string): boolean {
  const ct = contentType.toLowerCase();
  if (ct.includes('mpegurl') || ct.includes('x-mpegurl')) return true;
  return targetUrl.toLowerCase().split(/[?#]/, 1)[0].endsWith('.m3u8');
}

export function buildCastStreamUrl(origin: string, token: string): string {
  const base = origin ? `${origin}/api/cast/stream` : '/api/cast/stream';
  return `${base}?token=${encodeURIComponent(token)}`;
}

/**
 * 把上游 m3u8 内所有 URI 改写为本站投屏流地址（逐条签名、绝对地址）。
 * baseUrl 必须是跟随重定向后的最终 URL，否则相对路径会解析错。
 */
export function rewriteCastM3u8(
  content: string,
  baseUrl: string,
  origin: string,
  expiresAt: number,
  options: { live?: boolean; panSession?: string; onRegisterUrl?: (absUrl: string) => void } = {}
): string {
  return rewriteM3u8With(content, baseUrl, (absoluteUri) => {
    options.onRegisterUrl?.(absoluteUri);
    const token = signCastToken({
      u: absoluteUri,
      e: expiresAt,
      f: 'proxy',
      ...(options.live ? { l: 1 as const } : {}),
      ...(options.panSession ? { ps: options.panSession } : {}),
    });
    return buildCastStreamUrl(origin, token);
  });
}

export interface CastUpstreamResult {
  res: Response;
  finalUrl: string;
}

/** 投屏上游抓取：逐跳 SSRF 校验，只限制响应头等待时间，body 可长时间流式传输 */
export async function fetchCastUpstream(
  targetUrl: string,
  req: Request,
  options: {
    totalTimeoutMs?: number;
    method?: 'GET' | 'HEAD';
    allowPrivate?: boolean;
    extraHeaders?: Record<string, string>;
    dispatcher?: Dispatcher;
  } = {}
): Promise<CastUpstreamResult> {
  const headers: Record<string, string> = {
    'User-Agent': CAST_UA,
    Accept: '*/*',
    ...(options.extraHeaders || {}),
  };
  const range = req.headers.get('range');
  if (range && options.method !== 'HEAD') headers.Range = range;

  const signal = options.totalTimeoutMs
    ? AbortSignal.any([req.signal, AbortSignal.timeout(options.totalTimeoutMs)])
    : req.signal;

  return fetchWithSafeRedirects(
    targetUrl,
    { headers, signal, method: options.method || 'GET' },
    {
      headerTimeoutMs: CAST_HEADER_TIMEOUT_MS,
      allowPrivate: Boolean(options.allowPrivate),
      dispatcher: options.dispatcher,
    }
  );
}

export interface SniffM3u8Result {
  /** 命中 HLS 时返回完整清单文本 */
  m3u8: string | null;
  /** 未命中时返回已把嗅探字节接回 body 的响应 */
  response: Response | null;
}

function concatUint8(chunks: Uint8Array[], total: number): Uint8Array {
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.length;
  }
  return merged;
}

/**
 * 嗅探上游响应体是否为 HLS 清单（#EXTM3U）。
 * 不能只依赖 Content-Type/URL 后缀：采集站常见无后缀地址返回 text/plain 或
 * application/octet-stream，如果原样透传给 ffmpeg，ffmpeg 会按 HLS 解析并直接请求
 * 清单里的原始 URL，绕过逐跳 SSRF 校验。
 * 非 HLS 时把已读取的字节重新拼回流，调用方按原样透传。
 */
export async function sniffM3u8Response(
  res: Response,
  timeoutMs: number = CAST_M3U8_READ_TIMEOUT_MS
): Promise<SniffM3u8Result> {
  if (!res.body) return { m3u8: null, response: res };
  const reader = res.body.getReader();
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    const sniff = async (): Promise<SniffM3u8Result> => {
      const chunks: Uint8Array[] = [];
      let total = 0;
      let done = false;
      while (total < 1024 && !done) {
        const step = await reader.read();
        if (step.done) {
          done = true;
          break;
        }
        if (step.value && step.value.length > 0) {
          chunks.push(step.value);
          total += step.value.length;
        }
      }
      const head = concatUint8(chunks, total);
      const text = new TextDecoder('utf-8')
        .decode(head.slice(0, Math.min(head.length, 1024)))
        .replace(/^\uFEFF/, '')
        .trimStart();
      if (text.startsWith('#EXTM3U')) {
        const rest: Uint8Array[] = [head];
        let restTotal = head.length;
        while (!done) {
          const step = await reader.read();
          if (step.done) break;
          if (step.value && step.value.length > 0) {
            rest.push(step.value);
            restTotal += step.value.length;
          }
        }
        return { m3u8: new TextDecoder('utf-8').decode(concatUint8(rest, restTotal)), response: null };
      }
      let headPushed = false;
      const stream = new ReadableStream<Uint8Array>({
        async pull(controller) {
          if (!headPushed) {
            headPushed = true;
            if (head.length > 0) {
              controller.enqueue(head);
              if (done) controller.close();
              return;
            }
            if (done) {
              controller.close();
              return;
            }
          }
          for (;;) {
            const step = await reader.read();
            if (step.done) {
              controller.close();
              return;
            }
            if (step.value && step.value.length > 0) {
              controller.enqueue(step.value);
              return;
            }
          }
        },
        cancel(reason) {
          return reader.cancel(reason);
        },
      });
      const rebuilt = new Response(stream, {
        status: res.status,
        statusText: res.statusText,
        headers: res.headers,
      });
      return { m3u8: null, response: rebuilt };
    };
    return await Promise.race([
      sniff(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          void reader.cancel().catch(() => {});
          reject(new Error('读取上游响应超时'));
        }, timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** 读取 m3u8 文本（带总超时，避免上游卡住响应体） */
export async function readCastM3u8Text(res: Response): Promise<string> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    return await Promise.race([
      res.text(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          void res.body?.cancel().catch(() => {});
          reject(new Error('读取上游播放列表超时'));
        }, CAST_M3U8_READ_TIMEOUT_MS);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export function buildCastM3u8Response(text: string, status = 200): NextResponse {
  return new NextResponse(text, {
    status,
    headers: {
      'Content-Type': 'application/vnd.apple.mpegurl',
      'Cache-Control': 'no-store',
      'Access-Control-Allow-Origin': '*',
    },
  });
}

/** 透传上游流的响应头（分片/key/map/mp4） */
export function buildCastPassThroughHeaders(
  upstream: Response,
  options: { fallbackContentType?: string } = {}
): Headers {
  const outHeaders = new Headers();
  for (const name of [
    'content-type',
    'accept-ranges',
    'content-range',
    'etag',
    'last-modified',
  ]) {
    const v = upstream.headers.get(name);
    if (v) outHeaders.set(name, v);
  }
  if (!outHeaders.has('content-type') && options.fallbackContentType) {
    outHeaders.set('content-type', options.fallbackContentType);
  }
  // 上游未压缩时透传长度，便于 DLNA 电视做 MP4 Range/进度处理
  if (!upstream.headers.get('content-encoding')) {
    const contentLength = upstream.headers.get('content-length');
    if (contentLength) outHeaders.set('content-length', contentLength);
  }
  outHeaders.set('Cache-Control', 'no-store');
  outHeaders.set('Access-Control-Allow-Origin', '*');
  return outHeaders;
}

/** 透传上游流（分片/key/map/mp4）：保留 Range 相关头，不做缓存 */
export function buildCastPassThroughResponse(
  upstream: Response,
  options: { fallbackContentType?: string } = {}
): NextResponse {
  return new NextResponse(upstream.body, {
    status: upstream.status,
    headers: buildCastPassThroughHeaders(upstream, options),
  });
}

/** 投屏 TS 响应头 */
export function buildCastTsHeaders(): Headers {
  return new Headers({
    'Content-Type': 'video/mpeg',
    'Cache-Control': 'no-store',
    'Access-Control-Allow-Origin': '*',
    'X-Accel-Buffering': 'no',
    'transferMode.dlna.org': 'Streaming',
  });
}

/** 投屏 TS 响应 */
export function buildCastTsResponse(stream: ReadableStream<Uint8Array>): NextResponse {
  return new NextResponse(stream, {
    status: 200,
    headers: buildCastTsHeaders(),
  });
}

/** 上游请求异常是否为 SSRF 拒绝（沿用 proxy-handlers 的判定口径） */
export function isCastSSRFRejection(err: unknown): boolean {
  return err instanceof Error && /被拒绝/.test(err.message);
}
