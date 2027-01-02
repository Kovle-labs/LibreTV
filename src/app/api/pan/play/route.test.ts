import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { POST } from './route';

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

describe('POST /api/pan/play (C1 cookie isolation)', () => {
  it('never leaks shared Cookie in JSON response body when falling back to shared account', async () => {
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
              data: { video_list: [{ video_info: { height: 2160, url: 'https://video.drive.quark.cn/a/media.m3u8' } }] },
            })
          );
        }
        throw new Error(`Unexpected URL: ${url}`);
      })
    );

    const req = new Request('http://localhost/api/pan/play', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        panFile: {
          provider: 'quark',
          pwdId: 'abc',
          stoken: 'st',
          fid: 'f1',
          shareFidToken: 'ft1',
          filename: 'Demo.4K.mkv',
          size: 5e9,
        },
        withWebProxy: true,
      }),
    });

    const res = await POST(req);
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).not.toContain('SHARED_SECRET_COOKIE');
    expect(text).not.toContain('SHARED_PUUS');

    const json = JSON.parse(text) as { cookieSource?: string; headers?: Record<string, string>; proxyHlsUrl?: string };
    expect(json.cookieSource).toBe('shared');
    expect(json.headers?.Cookie).toBeUndefined();
    expect(json.proxyHlsUrl).toContain('/api/pan/stream?t=');
  });
});
