import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { POST } from './route';
import { getPanStreamSession, isAllowedPanStreamUrl } from '@/lib/pan/stream-session';

vi.mock('@/lib/api-guard', () => ({
  guardRequest: () => null,
}));

const origQuarkCookie = process.env.QUARK_COOKIE;

beforeEach(() => {
  process.env.QUARK_COOKIE = '__pus=SHARED_SECRET_COOKIE; __puus=SHARED_PUUS';
});

afterEach(() => {
  if (origQuarkCookie === undefined) delete process.env.QUARK_COOKIE;
  else process.env.QUARK_COOKIE = origQuarkCookie;
  vi.restoreAllMocks();
});

const SAMPLE_FILE = {
  provider: 'quark' as const,
  pwdId: 'abc',
  stoken: 'st',
  fid: 'f1',
  shareFidToken: 'ft1',
  filename: 'Demo.4K.mkv',
  size: 5e9,
};

describe('POST /api/pan/play (personal-only & multi-quality)', () => {
  it('拒绝无个人 X-Pan-Cookie 的请求，即使服务端配置了 QUARK_COOKIE 环境变量也不回退全局共享', async () => {
    const req = new Request('http://localhost/api/pan/play', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ panFile: SAMPLE_FILE, withWebProxy: true }),
    });
    const res = await POST(req);
    expect(res.status).toBe(400);
    const json = (await res.json()) as { error?: string };
    expect(json.error).toContain('夸克网盘账号');
  });

  it('携带个人 Cookie 时返回全部清晰度 proxyUrl 并全部登记进同一会话白名单', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes('/file/sort') && url.includes('pdir_fid=0')) {
          return new Response(
            JSON.stringify({ code: 0, data: { list: [{ fid: 'temp_dir', file_name: 'LibreTV_Temp', dir: true }] } })
          );
        }
        if (url.includes('/file/sort') && url.includes('pdir_fid=temp_dir')) {
          return new Response(
            JSON.stringify({
              code: 0,
              data: { list: [{ fid: 'saved_1', file_name: 'Demo.4K.mkv', dir: false, size: 5e9 }] },
            })
          );
        }
        if (url.includes('/file/download')) {
          return new Response(
            JSON.stringify({ code: 0, data: [{ download_url: 'https://cdn.quark.cn/file/demo.mkv' }] })
          );
        }
        if (url.includes('/file/v2/play')) {
          return new Response(
            JSON.stringify({
              code: 0,
              data: {
                video_list: [
                  { resolution: 'high', video_info: { height: 720, url: 'https://video.drive.quark.cn/a/720.m3u8' } },
                  { resolution: 'super', video_info: { height: 1080, url: 'https://video.drive.quark.cn/a/1080.m3u8' } },
                  { resolution: '4k', video_info: { height: 2160, url: 'https://video.drive.quark.cn/a/4k.m3u8' } },
                ],
              },
            })
          );
        }
        throw new Error(`Unexpected URL: ${url}`);
      })
    );

    const req = new Request('http://localhost/api/pan/play', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Pan-Cookie': '__pus=PERSONAL_COOKIE',
      },
      body: JSON.stringify({ panFile: SAMPLE_FILE, withWebProxy: true }),
    });

    const res = await POST(req);
    expect(res.status).toBe(200);
    const json = (await res.json()) as {
      cookieSource?: string;
      castSessionToken?: string;
      headers?: Record<string, string>;
      proxyHlsUrl?: string;
      hlsVariants?: Array<{ label: string; url: string; proxyUrl?: string }>;
    };
    expect(json.cookieSource).toBe('personal');
    expect(json.headers?.Cookie).toBe('__pus=PERSONAL_COOKIE');
    expect(json.proxyHlsUrl).toContain('/api/pan/stream?t=');
    expect(json.hlsVariants?.map((v) => v.label)).toEqual(['4K', '1080P', '720P']);
    expect(json.hlsVariants?.every((v) => v.proxyUrl?.startsWith('/api/pan/stream?t='))).toBe(true);

    const session = getPanStreamSession(json.castSessionToken || '');
    expect(session).not.toBeNull();
    expect(isAllowedPanStreamUrl(session!, 'https://video.drive.quark.cn/a/4k.m3u8')).toBe(true);
    expect(isAllowedPanStreamUrl(session!, 'https://video.drive.quark.cn/a/1080.m3u8')).toBe(true);
    expect(isAllowedPanStreamUrl(session!, 'https://video.drive.quark.cn/a/720.m3u8')).toBe(true);
    expect(isAllowedPanStreamUrl(session!, 'https://cdn.quark.cn/file/demo.mkv')).toBe(true);
    // mkv 不生成浏览器直链代理兜底
    expect((json as { proxyDirectUrl?: string }).proxyDirectUrl).toBeUndefined();
  });

  it('无 HLS 转码流时为 .mov / .mp4 等浏览器可播容器返回 proxyDirectUrl 兜底', async () => {
    const movFile = { ...SAMPLE_FILE, filename: 'E01.mov', size: 2.77e9 };
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes('/file/sort') && url.includes('pdir_fid=0')) {
          return new Response(
            JSON.stringify({ code: 0, data: { list: [{ fid: 'temp_dir', file_name: 'LibreTV_Temp', dir: true }] } })
          );
        }
        if (url.includes('/file/sort') && url.includes('pdir_fid=temp_dir')) {
          return new Response(
            JSON.stringify({
              code: 0,
              data: { list: [{ fid: 'saved_mov', file_name: 'E01.mov', dir: false, size: 2.77e9 }] },
            })
          );
        }
        if (url.includes('/file/download')) {
          return new Response(
            JSON.stringify({ code: 0, data: [{ download_url: 'https://cdn.quark.cn/file/e01_blob' }] })
          );
        }
        if (url.includes('/file/v2/play')) {
          return new Response(JSON.stringify({ code: 0, data: { video_list: [] } }));
        }
        throw new Error(`Unexpected URL: ${url}`);
      })
    );

    const req = new Request('http://localhost/api/pan/play', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Pan-Cookie': '__pus=PERSONAL_COOKIE',
      },
      body: JSON.stringify({ panFile: movFile, withWebProxy: true }),
    });

    const res = await POST(req);
    expect(res.status).toBe(200);
    const json = (await res.json()) as {
      proxyHlsUrl?: string;
      proxyDirectUrl?: string;
      castSessionToken?: string;
    };
    expect(json.proxyHlsUrl).toBeUndefined();
    expect(json.proxyDirectUrl).toContain('/api/pan/stream?t=');
    expect(json.proxyDirectUrl).toContain('&native=1&ext=mov');

    const session = getPanStreamSession(json.castSessionToken || '');
    expect(session).not.toBeNull();
    expect(isAllowedPanStreamUrl(session!, 'https://cdn.quark.cn/file/e01_blob')).toBe(true);
  });
});
