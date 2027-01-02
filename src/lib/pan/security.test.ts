import { afterEach, describe, expect, it, vi } from 'vitest';
import { stripSensitiveFromExportSettings } from '../db';
import { quarkDriver } from './quark';

describe('cloud-drive security regressions (H1, H3)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('H3: stripSensitiveFromExportSettings removes panAccounts cookies while preserving other settings', () => {
    const raw = JSON.stringify({
      state: {
        yellowFilter: true,
        panSearchSources: [{ key: 'pan_0', name: 'PanSou', url: 'https://p.example.com/api/search', enabled: true }],
        panAccounts: {
          quark: { provider: 'quark', cookie: '__pus=TOP_SECRET; __puus=ALSO_SECRET', maxTempFiles: 10 },
        },
      },
      version: 10,
    });

    const sanitized = stripSensitiveFromExportSettings(raw);
    expect(sanitized).not.toContain('TOP_SECRET');
    expect(sanitized).not.toContain('ALSO_SECRET');
    const parsed = JSON.parse(sanitized) as {
      state: { yellowFilter: boolean; panAccounts: { quark: { cookie: string; maxTempFiles: number } } };
    };
    expect(parsed.state.yellowFilter).toBe(true);
    expect(parsed.state.panAccounts.quark.cookie).toBe('');
    expect(parsed.state.panAccounts.quark.maxTempFiles).toBe(10);
  });

  it('H1: ignores client tempDirName and NaN maxTempFiles to prevent arbitrary folder deletion', async () => {
    let deleteCalled = false;
    let savedToDir = '';
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes('/file/sort') && url.includes('pdir_fid=0')) {
        return new Response(
          JSON.stringify({
            code: 0,
            data: {
              list: [
                { fid: 'private_dir', file_name: 'MyPrivatePhotos', dir: true },
                { fid: 'temp_dir', file_name: 'LibreTV_Temp', dir: true },
              ],
            },
          })
        );
      }
      if (url.includes('/file/sort') && url.includes('pdir_fid=temp_dir')) {
        return new Response(
          JSON.stringify({
            code: 0,
            data: {
              list: [
                { fid: 'saved_1', file_name: 'Movie.4K.mkv', dir: false, size: 6e9, updated_at: 200 },
                { fid: 'other_1', file_name: 'Other.mkv', dir: false, size: 4e9, updated_at: 100 },
              ],
            },
          })
        );
      }
      if (url.includes('/share/sharepage/save')) {
        const body = JSON.parse(String(init?.body || '{}')) as { to_pdir_fid?: string };
        savedToDir = body.to_pdir_fid || '';
        return new Response(JSON.stringify({ code: 0, data: { finish: true, save_as: { save_as_top_fids: ['saved_1'] } } }));
      }
      if (url.includes('/file/download')) {
        return new Response(JSON.stringify({ code: 0, data: [{ download_url: 'https://cdn.quark.cn/file/movie.mkv' }] }));
      }
      if (url.includes('/file/v2/play')) {
        return new Response(JSON.stringify({ code: 0, data: { video_list: [] } }));
      }
      if (url.includes('/file/delete')) {
        deleteCalled = true;
        return new Response(JSON.stringify({ code: 0, data: {} }));
      }
      throw new Error(`Unexpected URL: ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);

    await quarkDriver.resolvePlayStream(
      {
        provider: 'quark',
        pwdId: 'abc',
        stoken: 'st',
        fid: 'f1',
        shareFidToken: 'ft1',
        filename: 'Movie.4K.mkv',
        size: 6e9,
      },
      'cookie=1',
      {
        tempDirName: 'MyPrivatePhotos',
        maxTempFiles: Number.NaN,
      }
    );

    await new Promise((r) => setTimeout(r, 20));
    expect(savedToDir).not.toBe('private_dir');
    // Only 2 files exist in LibreTV_Temp and NaN fell back to default 10 -> MUST NOT delete!
    expect(deleteCalled).toBe(false);
  });
});
