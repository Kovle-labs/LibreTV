import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { POST } from './route';
import { SESSION_COOKIE, signSession } from '@/lib/auth';
import { verifyCastToken } from '@/lib/cast-token';
import { createPanStreamSession } from '@/lib/pan/stream-session';

beforeAll(() => {
  process.env.PASSWORD = 'cast-test-password';
  delete process.env.PROXY_SECRET;
  delete process.env.CAST_PUBLIC_ORIGIN;
});

afterEach(() => {
  delete process.env.CAST_PUBLIC_ORIGIN;
});

function makeRequest(body: unknown, withCookie = true, headers: Record<string, string> = {}): Request {
  const { token } = signSession();
  return new Request('https://local.test/api/cast/prepare', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(withCookie ? { cookie: `${SESSION_COOKIE}=${token}` } : {}),
      ...headers,
    },
    body: JSON.stringify(body),
  });
}

function tokenOf(castUrl: string): string {
  return new URL(castUrl).searchParams.get('token') || '';
}

describe('POST /api/cast/prepare', () => {
  it('未登录返回 401', async () => {
    const res = await POST(makeRequest({ url: 'https://cdn.example.com/a.m3u8' }, false));
    expect(res.status).toBe(401);
  });

  it('非法 URL 或私网字面量地址返回 400', async () => {
    const bad = await POST(makeRequest({ url: 'not-a-url' }));
    expect(bad.status).toBe(400);
    const priv = await POST(makeRequest({ url: 'http://192.168.1.20/a.m3u8' }));
    expect(priv.status).toBe(400);
  });

  it('m3u8 返回 ts 格式与 MPEG-TS 元信息，castUrl 带可校验 token', async () => {
    const res = await POST(
      makeRequest(
        { url: 'https://cdn.example.com/video/index.m3u8', title: '测试' },
        true,
        { 'x-forwarded-host': 'tv.example.com', 'x-forwarded-proto': 'https' }
      )
    );
    expect(res.status).toBe(200);
    const data = (await res.json()) as {
      castUrl: string;
      format: string;
      contentType: string;
      protocolInfo: string;
      expiresAt: number;
    };
    expect(data.format).toBe('ts');
    expect(data.contentType).toBe('video/mpeg');
    expect(data.protocolInfo).toBe('http-get:*:video/mpeg:*');
    expect(data.castUrl.startsWith('https://tv.example.com/api/cast/stream?token=')).toBe(true);
    const payload = verifyCastToken(tokenOf(data.castUrl));
    expect(payload?.u).toBe('https://cdn.example.com/video/index.m3u8');
    expect(payload?.f).toBe('ts');
    expect(payload?.e).toBe(data.expiresAt);
    expect(payload?.l).toBeUndefined();
  });

  it('mp4 直链返回 mp4 透传格式', async () => {
    const res = await POST(
      makeRequest(
        { url: 'https://cdn.example.com/video/movie.mp4?token=abc' },
        true,
        { 'x-forwarded-host': 'tv.example.com', 'x-forwarded-proto': 'https' }
      )
    );
    expect(res.status).toBe(200);
    const data = (await res.json()) as { format: string; contentType: string; castUrl: string };
    expect(data.format).toBe('mp4');
    expect(data.contentType).toBe('video/mp4');
    expect(verifyCastToken(tokenOf(data.castUrl))?.f).toBe('mp4');
  });

  it('前端上报的 origin 与 Host 一致时优先采用（兼容 HTTP 公网 IP 部署）', async () => {
    const res = await POST(
      makeRequest(
        { url: 'https://cdn.example.com/a.m3u8', origin: 'http://203.0.113.10:8080' },
        true,
        { host: '203.0.113.10:8080' }
      )
    );
    expect(res.status).toBe(200);
    const data = (await res.json()) as { castUrl: string };
    expect(data.castUrl.startsWith('http://203.0.113.10:8080/api/cast/stream?token=')).toBe(true);
  });

  it('前端上报的 origin 与 Host 不一致时忽略，回退到请求头推导', async () => {
    const res = await POST(
      makeRequest(
        { url: 'https://cdn.example.com/a.m3u8', origin: 'https://evil.example.com' },
        true,
        { 'x-forwarded-host': 'tv.example.com', 'x-forwarded-proto': 'https' }
      )
    );
    expect(res.status).toBe(200);
    const data = (await res.json()) as { castUrl: string };
    expect(data.castUrl.startsWith('https://tv.example.com/api/cast/stream?token=')).toBe(true);
  });

  it('CAST_PUBLIC_ORIGIN 优先于请求头', async () => {
    process.env.CAST_PUBLIC_ORIGIN = 'https://cast.example.com/';
    const res = await POST(
      makeRequest(
        { url: 'https://cdn.example.com/a.m3u8' },
        true,
        { 'x-forwarded-host': 'tv.example.com', 'x-forwarded-proto': 'https' }
      )
    );
    const data = (await res.json()) as { castUrl: string };
    expect(data.castUrl.startsWith('https://cast.example.com/api/cast/stream?token=')).toBe(true);
  });

  it('直播请求（live=true）签发带 l=1 标记的投屏 token', async () => {
    const res = await POST(
      makeRequest(
        { url: 'https://cdn.example.com/live/cctv1.flv', live: true },
        true,
        { 'x-forwarded-host': 'tv.example.com', 'x-forwarded-proto': 'https' }
      )
    );
    expect(res.status).toBe(200);
    const data = (await res.json()) as { castUrl: string; format: string };
    expect(data.format).toBe('ts');
    const payload = verifyCastToken(tokenOf(data.castUrl));
    expect(payload?.u).toBe('https://cdn.example.com/live/cctv1.flv');
    expect(payload?.l).toBe(1);
  });

  it('内网直播源仅在 LIVE_ALLOW_PRIVATE=1 时允许签发', async () => {
    const prev = process.env.LIVE_ALLOW_PRIVATE;
    try {
      delete process.env.LIVE_ALLOW_PRIVATE;
      const blocked = await POST(
        makeRequest(
          { url: 'http://192.168.1.1:4022/rtp/239.0.0.1:1234', live: true },
          true,
          { 'x-forwarded-host': 'tv.example.com', 'x-forwarded-proto': 'https' }
        )
      );
      expect(blocked.status).toBe(400);

      process.env.LIVE_ALLOW_PRIVATE = '1';
      const allowed = await POST(
        makeRequest(
          { url: 'http://192.168.1.1:4022/rtp/239.0.0.1:1234', live: true },
          true,
          { 'x-forwarded-host': 'tv.example.com', 'x-forwarded-proto': 'https' }
        )
      );
      expect(allowed.status).toBe(200);
      const data = (await allowed.json()) as { castUrl: string };
      const payload = verifyCastToken(tokenOf(data.castUrl));
      expect(payload?.u).toBe('http://192.168.1.1:4022/rtp/239.0.0.1:1234');
      expect(payload?.l).toBe(1);
    } finally {
      if (prev === undefined) delete process.env.LIVE_ALLOW_PRIVATE;
      else process.env.LIVE_ALLOW_PRIVATE = prev;
    }
  });

  it('网盘 panSession 仅允许签发当前会话精确白名单内的 URL', async () => {
    const ps = createPanStreamSession(
      { Cookie: '__pus=secret', Referer: 'https://pan.quark.cn/' },
      ['https://cdn.quark.cn/hls/4k.m3u8']
    );
    const forbidden = await POST(
      makeRequest(
        { url: 'https://drive-pc.quark.cn/1/clouddrive/file/sort', panSession: ps },
        true,
        { 'x-forwarded-host': 'tv.example.com', 'x-forwarded-proto': 'https' }
      )
    );
    expect(forbidden.status).toBe(403);

    const expired = await POST(
      makeRequest(
        { url: 'https://cdn.quark.cn/hls/4k.m3u8', panSession: 'non-existent-session' },
        true,
        { 'x-forwarded-host': 'tv.example.com', 'x-forwarded-proto': 'https' }
      )
    );
    expect(expired.status).toBe(401);

    const ok = await POST(
      makeRequest(
        { url: 'https://cdn.quark.cn/hls/4k.m3u8', panSession: ps },
        true,
        { 'x-forwarded-host': 'tv.example.com', 'x-forwarded-proto': 'https' }
      )
    );
    expect(ok.status).toBe(200);
    const data = (await ok.json()) as { castUrl: string };
    const payload = verifyCastToken(tokenOf(data.castUrl));
    expect(payload?.u).toBe('https://cdn.quark.cn/hls/4k.m3u8');
    expect(payload?.ps).toBe(ps);
  });
});
