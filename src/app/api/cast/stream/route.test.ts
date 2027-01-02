import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { GET, HEAD } from './route';
import { signCastToken, verifyCastToken } from '@/lib/cast-token';
import { createPanStreamSession, getPanStreamSession, isAllowedPanStreamUrl } from '@/lib/pan/stream-session';

const state = vi.hoisted(() => ({
  upstream: null as null | (() => Promise<{ res: Response; finalUrl: string }>),
  upstreamCalls: [] as Array<{ url: string; init: RequestInit | undefined }>,
  remuxResult: null as null | { ok: true; stream: ReadableStream<Uint8Array>; kill: () => void } | { ok: false; status: number; message: string },
  remuxCalls: [] as Array<{ inputUrl: string; live?: boolean; startSeconds?: number }>,
}));

vi.mock('@/lib/fetch-utils', () => ({
  fetchWithSafeRedirects: vi.fn(async (url: string, init?: RequestInit) => {
    state.upstreamCalls.push({ url, init });
    if (!state.upstream) throw new Error('no upstream mock');
    return state.upstream();
  }),
}));

vi.mock('@/lib/cast-ffmpeg', () => ({
  openFfmpegRemux: vi.fn(async (inputUrl: string, options?: { live?: boolean; startSeconds?: number }) => {
    state.remuxCalls.push({ inputUrl, live: options?.live, startSeconds: options?.startSeconds });
    if (!state.remuxResult) throw new Error('no remux mock');
    return state.remuxResult;
  }),
}));

beforeAll(() => {
  process.env.PASSWORD = 'cast-test-password';
  delete process.env.PROXY_SECRET;
  delete process.env.CAST_PUBLIC_ORIGIN;
  delete process.env.CAST_INTERNAL_ORIGIN;
});

beforeEach(() => {
  state.upstream = null;
  state.upstreamCalls = [];
  state.remuxResult = null;
  state.remuxCalls = [];
});

afterEach(() => {
  vi.clearAllMocks();
});

function makeRequest(token: string, headers: Record<string, string> = {}): Request {
  return new Request(`https://tv.example.com/api/cast/stream?token=${encodeURIComponent(token)}`, {
    headers: { 'x-forwarded-host': 'tv.example.com', 'x-forwarded-proto': 'https', ...headers },
  });
}

describe('GET /api/cast/stream', () => {
  it('未配置 PASSWORD 时返回 503（避免用空密钥伪造 token）', async () => {
    const prev = process.env.PASSWORD;
    delete process.env.PASSWORD;
    try {
      const token = signCastToken({ u: 'https://cdn.example.com/a.mp4', e: Date.now() + 60_000, f: 'mp4' });
      const res = await GET(makeRequest(token));
      expect(res.status).toBe(503);
    } finally {
      process.env.PASSWORD = prev;
    }
  });

  it('缺少或非法 token 返回 401', async () => {
    const res = await GET(makeRequest('invalid'));
    expect(res.status).toBe(401);
  });

  it('过期 token 返回 401', async () => {
    const token = signCastToken({ u: 'https://cdn.example.com/a.mp4', e: Date.now() - 1, f: 'mp4' });
    const res = await GET(makeRequest(token));
    expect(res.status).toBe(401);
  });

  it('私网目标地址被拒绝（400）', async () => {
    const token = signCastToken({ u: 'http://192.168.1.5/a.mp4', e: Date.now() + 60_000, f: 'mp4' });
    const res = await GET(makeRequest(token));
    expect(res.status).toBe(400);
  });

  it('mp4 透传上游字节与 Range 头', async () => {
    state.upstream = async () => ({
      res: new Response('video-bytes', {
        status: 206,
        headers: {
          'content-type': 'video/mp4',
          'content-range': 'bytes 0-10/100',
          'accept-ranges': 'bytes',
        },
      }),
      finalUrl: 'https://cdn.example.com/a.mp4',
    });
    const token = signCastToken({ u: 'https://cdn.example.com/a.mp4', e: Date.now() + 60_000, f: 'mp4' });
    const res = await GET(makeRequest(token, { range: 'bytes=0-10' }));
    expect(res.status).toBe(206);
    expect(res.headers.get('content-range')).toBe('bytes 0-10/100');
    expect(res.headers.get('access-control-allow-origin')).toBe('*');
    expect(await res.text()).toBe('video-bytes');
    expect(state.upstreamCalls[0]?.init?.headers).toMatchObject({ Range: 'bytes=0-10' });
  });

  it('m3u8 清单的子地址被重写为带签名的绝对地址', async () => {
    const playlist = [
      '#EXTM3U',
      '#EXT-X-KEY:METHOD=AES-128,URI="key.bin"',
      '#EXTINF:4.0,',
      'seg-1.ts',
    ].join('\n');
    state.upstream = async () => ({
      res: new Response(playlist, {
        status: 200,
        headers: { 'content-type': 'application/vnd.apple.mpegurl' },
      }),
      finalUrl: 'https://cdn.example.com/hls/index.m3u8',
    });
    const token = signCastToken({ u: 'https://cdn.example.com/hls/index.m3u8', e: Date.now() + 60_000, f: 'proxy' });
    const res = await GET(makeRequest(token));
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('mpegurl');
    const text = await res.text();
    const segLine = text.split('\n').find((line) => line.includes('/api/cast/stream?token=') && !line.startsWith('#'));
    expect(segLine).toBeTruthy();
    expect(segLine!.startsWith('https://tv.example.com/api/cast/stream?token=')).toBe(true);
    const childToken = new URL(segLine!).searchParams.get('token') || '';
    const payload = verifyCastToken(childToken);
    expect(payload?.u).toBe('https://cdn.example.com/hls/seg-1.ts');
    expect(payload?.f).toBe('proxy');
    const keyLine = text.match(/#EXT-X-KEY:.*URI="([^"]+)"/);
    expect(keyLine?.[1].startsWith('https://tv.example.com/api/cast/stream?token=')).toBe(true);
  });

  it('无 .m3u8 后缀且 Content-Type 为 text/plain 的 #EXTM3U 清单会被嗅探并重写', async () => {
    const playlist = [
      '#EXTM3U',
      '#EXTINF:4.0,',
      'seg-1.ts',
    ].join('\n');
    state.upstream = async () => ({
      res: new Response(playlist, {
        status: 200,
        headers: { 'content-type': 'text/plain' },
      }),
      finalUrl: 'https://cdn.example.com/play?id=123',
    });
    const token = signCastToken({ u: 'https://cdn.example.com/play?id=123', e: Date.now() + 60_000, f: 'proxy' });
    const res = await GET(makeRequest(token));
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('mpegurl');
    const text = await res.text();
    const segLine = text.split('\n').find((line) => line.includes('/api/cast/stream?token='));
    expect(segLine).toBeTruthy();
    expect(segLine!.startsWith('https://tv.example.com/api/cast/stream?token=')).toBe(true);
    const payload = verifyCastToken(new URL(segLine!).searchParams.get('token') || '');
    expect(payload?.u).toBe('https://cdn.example.com/seg-1.ts');
  });

  it('非清单二进制流经嗅探后仍完整透传', async () => {
    state.upstream = async () => ({
      res: new Response(new Uint8Array([0x00, 0x01, 0x02, 0x03]), {
        status: 200,
        headers: { 'content-type': 'video/mp2t' },
      }),
      finalUrl: 'https://cdn.example.com/seg.ts',
    });
    const token = signCastToken({ u: 'https://cdn.example.com/seg.ts', e: Date.now() + 60_000, f: 'proxy' });
    const res = await GET(makeRequest(token));
    expect(res.status).toBe(200);
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(new Uint8Array([0x00, 0x01, 0x02, 0x03]));
  });

  it('HEAD：ts 模式直接返回媒体头，不启动 ffmpeg', async () => {
    const token = signCastToken({ u: 'https://cdn.example.com/a.m3u8', e: Date.now() + 60_000, f: 'ts' });
    const res = await HEAD(makeRequest(token));
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('video/mpeg');
    expect(state.remuxCalls).toHaveLength(0);
  });

  it('HEAD：mp4 向上游发 HEAD 并透传长度/Range 头', async () => {
    state.upstream = async () => ({
      res: new Response(null, {
        status: 200,
        headers: {
          'content-type': 'video/mp4',
          'content-length': '12345',
          'accept-ranges': 'bytes',
        },
      }),
      finalUrl: 'https://cdn.example.com/a.mp4',
    });
    const token = signCastToken({ u: 'https://cdn.example.com/a.mp4', e: Date.now() + 60_000, f: 'mp4' });
    const res = await HEAD(makeRequest(token));
    expect(res.status).toBe(200);
    expect(res.headers.get('content-length')).toBe('12345');
    expect(res.headers.get('accept-ranges')).toBe('bytes');
    expect(state.upstreamCalls[0]?.init?.method).toBe('HEAD');
  });

  it('上游 SSRF 拒绝映射为 403', async () => {
    state.upstream = async () => {
      throw new Error('跳转目标被拒绝: 目标地址解析到私有/保留网络');
    };
    const token = signCastToken({ u: 'https://cdn.example.com/a.m3u8', e: Date.now() + 60_000, f: 'proxy' });
    const res = await GET(makeRequest(token));
    expect(res.status).toBe(403);
  });

  it('ts 模式调用 ffmpeg 并返回 video/mpeg 流', async () => {
    state.remuxResult = {
      ok: true,
      stream: new ReadableStream({
        start(controller) {
          controller.enqueue(new Uint8Array([0x47, 0x40, 0x00, 0x10]));
          controller.close();
        },
      }),
      kill: vi.fn(),
    };
    const expiresAt = Date.now() + 60_000;
    const token = signCastToken({ u: 'https://cdn.example.com/live/index.m3u8', e: expiresAt, f: 'ts' });
    const res = await GET(makeRequest(token));
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('video/mpeg');
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(new Uint8Array([0x47, 0x40, 0x00, 0x10]));
    const inputUrl = state.remuxCalls[0]?.inputUrl || '';
    expect(inputUrl.startsWith('http://127.0.0.1:8080/api/cast/stream?token=')).toBe(true);
    const inputToken = new URL(inputUrl).searchParams.get('token') || '';
    expect(verifyCastToken(inputToken)).toEqual({
      u: 'https://cdn.example.com/live/index.m3u8',
      e: expiresAt,
      f: 'proxy',
    });
    expect(state.remuxCalls[0]?.live).toBe(false);
  });

  it('直播 token（l=1）在 ts 模式下透传 live=true 且忽略 start 参数', async () => {
    state.remuxResult = {
      ok: true,
      stream: new ReadableStream({
        start(controller) {
          controller.enqueue(new Uint8Array([0x47, 0x40, 0x00, 0x10]));
          controller.close();
        },
      }),
      kill: vi.fn(),
    };
    const expiresAt = Date.now() + 60_000;
    const token = signCastToken({ u: 'https://cdn.example.com/live/cctv1.m3u8', e: expiresAt, f: 'ts', l: 1 });
    const req = new Request(
      `https://tv.example.com/api/cast/stream?token=${encodeURIComponent(token)}&start=30`,
      { headers: { 'x-forwarded-host': 'tv.example.com', 'x-forwarded-proto': 'https' } }
    );
    const res = await GET(req);
    expect(res.status).toBe(200);
    expect(state.remuxCalls[0]?.live).toBe(true);
    expect(state.remuxCalls[0]?.startSeconds).toBe(0);
    const inputToken = new URL(state.remuxCalls[0]!.inputUrl).searchParams.get('token') || '';
    expect(verifyCastToken(inputToken)).toEqual({
      u: 'https://cdn.example.com/live/cctv1.m3u8',
      e: expiresAt,
      f: 'proxy',
      l: 1,
    });
  });

  it('直播私网地址在 LIVE_ALLOW_PRIVATE=1 时放行并向下游分片传递 l=1，未开启时拒绝', async () => {
    const prev = process.env.LIVE_ALLOW_PRIVATE;
    const expiresAt = Date.now() + 60_000;
    const token = signCastToken({ u: 'http://192.168.1.10:8080/live/index.m3u8', e: expiresAt, f: 'proxy', l: 1 });
    try {
      delete process.env.LIVE_ALLOW_PRIVATE;
      const blocked = await GET(makeRequest(token));
      expect(blocked.status).toBe(400);

      process.env.LIVE_ALLOW_PRIVATE = '1';
      state.upstream = async () => ({
        res: new Response('#EXTM3U\n#EXTINF:4.0,\nseg1.ts\n', {
          status: 200,
          headers: { 'content-type': 'application/vnd.apple.mpegurl' },
        }),
        finalUrl: 'http://192.168.1.10:8080/live/index.m3u8',
      });
      const allowed = await GET(makeRequest(token));
      expect(allowed.status).toBe(200);
      const text = await allowed.text();
      const segLine = text.split('\n').find((line) => line.includes('/api/cast/stream?token='));
      expect(segLine).toBeTruthy();
      const childPayload = verifyCastToken(new URL(segLine!).searchParams.get('token') || '');
      expect(childPayload).toEqual({
        u: 'http://192.168.1.10:8080/live/seg1.ts',
        e: expiresAt,
        f: 'proxy',
        l: 1,
      });
    } finally {
      if (prev === undefined) delete process.env.LIVE_ALLOW_PRIVATE;
      else process.env.LIVE_ALLOW_PRIVATE = prev;
    }
  });

  it('ts 模式 ffmpeg 启动失败返回对应状态码与错误信息', async () => {
    state.remuxResult = { ok: false, status: 503, message: '服务器未安装 ffmpeg，无法投屏 HLS 源' };
    const token = signCastToken({ u: 'https://cdn.example.com/a.m3u8', e: Date.now() + 60_000, f: 'ts' });
    const res = await GET(makeRequest(token));
    expect(res.status).toBe(503);
    const data = (await res.json()) as { error: string };
    expect(data.error).toContain('ffmpeg');
  });

  it('带 panSession（ps）的 token 附加服务端网盘 Cookie 且仅放行白名单，m3u8 子分片自动登记', async () => {
    const ps = createPanStreamSession(
      { Cookie: '__pus=shared-secret', Referer: 'https://pan.quark.cn/' },
      ['https://cdn.quark.cn/hls/4k.m3u8']
    );
    const expiresAt = Date.now() + 60_000;

    // 越权地址被拒（403）
    const evilToken = signCastToken({
      u: 'https://drive-pc.quark.cn/1/clouddrive/member',
      e: expiresAt,
      f: 'proxy',
      ps,
    });
    expect((await GET(makeRequest(evilToken))).status).toBe(403);

    // 合法清单附带会话 Cookie，子分片写入白名单并携带 ps
    state.upstream = async () => ({
      res: new Response('#EXTM3U\n#EXTINF:4.0,\nseg01.ts\n', {
        status: 200,
        headers: { 'content-type': 'application/vnd.apple.mpegurl' },
      }),
      finalUrl: 'https://cdn.quark.cn/hls/4k.m3u8',
    });
    const okToken = signCastToken({
      u: 'https://cdn.quark.cn/hls/4k.m3u8',
      e: expiresAt,
      f: 'proxy',
      ps,
    });
    const res = await GET(makeRequest(okToken));
    expect(res.status).toBe(200);
    expect(state.upstreamCalls[0]?.init?.headers).toMatchObject({
      Cookie: '__pus=shared-secret',
      Referer: 'https://pan.quark.cn/',
    });
    const text = await res.text();
    const segLine = text.split('\n').find((line) => line.includes('/api/cast/stream?token='));
    expect(segLine).toBeTruthy();
    const childPayload = verifyCastToken(new URL(segLine!).searchParams.get('token') || '');
    expect(childPayload).toEqual({
      u: 'https://cdn.quark.cn/hls/seg01.ts',
      e: expiresAt,
      f: 'proxy',
      ps,
    });
    const session = getPanStreamSession(ps);
    expect(session && isAllowedPanStreamUrl(session, 'https://cdn.quark.cn/hls/seg01.ts')).toBe(true);
  });
});
