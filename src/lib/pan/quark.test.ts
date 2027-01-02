import { afterEach, describe, expect, it, vi } from 'vitest';
import { parseQuarkShareUrl, quarkDriver } from './quark';

describe('quarkDriver', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('parses quark share URLs with optional passcode', () => {
    expect(parseQuarkShareUrl('https://pan.quark.cn/s/ab12CD34ef56')).toEqual({
      pwdId: 'ab12CD34ef56',
      passcode: undefined,
    });
    expect(parseQuarkShareUrl('https://pan.quark.cn/s/ab12CD34ef56?pwd=9x8y#/list/share')).toEqual({
      pwdId: 'ab12CD34ef56',
      passcode: '9x8y',
    });
    expect(parseQuarkShareUrl('https://example.com/s/123')).toBeNull();
  });

  it('lists and sorts video files recursively while skipping tiny promo clips', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/share/sharepage/token')) {
        return new Response(JSON.stringify({ code: 0, data: { stoken: 'st_1', title: '流浪地球2 4K' } }));
      }
      if (url.includes('pdir_fid=0')) {
        return new Response(
          JSON.stringify({
            code: 0,
            data: {
              list: [
                { fid: 'dir1', file_name: '正片', dir: true },
                { fid: 'ad1', file_name: '关注公众号.mp4', dir: false, size: 2 * 1024 * 1024, share_fid_token: 'ft_ad' },
              ],
            },
          })
        );
      }
      if (url.includes('pdir_fid=dir1')) {
        return new Response(
          JSON.stringify({
            code: 0,
            data: {
              list: [
                { fid: 'f2', file_name: 'S01E02.2160p.mkv', dir: false, size: 5e9, share_fid_token: 'ft2' },
                { fid: 'f1', file_name: 'S01E01.2160p.mkv', dir: false, size: 4e9, share_fid_token: 'ft1' },
                { fid: 'nfo', file_name: 'info.nfo', dir: false, size: 1024, share_fid_token: 'ftn' },
              ],
            },
          })
        );
      }
      throw new Error(`Unexpected URL: ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);

    const res = await quarkDriver.listShareFiles('https://pan.quark.cn/s/abc123', 'k=v');
    expect(res.title).toBe('流浪地球2 4K');
    expect(res.files.map((f) => f.filename)).toEqual(['S01E01.2160p.mkv', 'S01E02.2160p.mkv']);
  });

  it('reuses existing file in temp dir (idempotent) and triggers FIFO cleanup when over limit', async () => {
    let deletedFids: string[] = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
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
            data: {
              list: [
                { fid: 'saved_1', file_name: 'Movie.4K.mkv', dir: false, size: 6e9, updated_at: 300 },
                { fid: 'old_2', file_name: 'Old2.mkv', dir: false, size: 4e9, updated_at: 200 },
                { fid: 'old_1', file_name: 'Old1.mkv', dir: false, size: 4e9, updated_at: 100 },
              ],
            },
          })
        );
      }
      if (url.includes('/file/download')) {
        return new Response(
          JSON.stringify({ code: 0, data: [{ download_url: 'https://cdn.quark.cn/file/movie.mkv?sig=1' }] })
        );
      }
      if (url.includes('/file/v2/play')) {
        return new Response(
          JSON.stringify({
            code: 0,
            data: {
              video_list: [
                { resolution: 'high', video_info: { height: 1080, url: 'https://cdn.quark.cn/hls/1080.m3u8' } },
                { resolution: '4k', video_info: { height: 2160, url: 'https://cdn.quark.cn/hls/4k.m3u8' } },
              ],
            },
          })
        );
      }
      if (url.includes('/file/delete')) {
        const body = JSON.parse(String(init?.body || '{}')) as { filelist?: string[] };
        deletedFids = body.filelist || [];
        return new Response(JSON.stringify({ code: 0, data: { task_id: 'del1' } }));
      }
      throw new Error(`Unexpected URL: ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);

    const stream = await quarkDriver.resolvePlayStream(
      {
        provider: 'quark',
        pwdId: 'abc123',
        stoken: 'st_1',
        fid: 'share_f1',
        shareFidToken: 'ft1',
        filename: 'Movie.4K.mkv',
        size: 6e9,
      },
      'my_cookie=123',
      { maxTempFiles: 2 }
    );

    expect(stream.directUrl).toBe('https://cdn.quark.cn/file/movie.mkv?sig=1');
    expect(stream.hlsUrl).toBe('https://cdn.quark.cn/hls/4k.m3u8');
    expect(stream.hlsVariants).toEqual([
      {
        resolution: '4k',
        label: '4K',
        width: undefined,
        height: 2160,
        url: 'https://cdn.quark.cn/hls/4k.m3u8',
      },
      {
        resolution: 'high',
        label: '1080P',
        width: undefined,
        height: 1080,
        url: 'https://cdn.quark.cn/hls/1080.m3u8',
      },
    ]);
    expect(stream.headers.Cookie).toBe('my_cookie=123');

    // Wait one microtask tick for async FIFO cleanup
    await new Promise((r) => setTimeout(r, 10));
    expect(deletedFids).toEqual(['old_1']);
  });
});
