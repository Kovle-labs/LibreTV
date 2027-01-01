import { beforeAll, describe, expect, it } from 'vitest';
import { rewriteCastM3u8 } from './cast-stream';
import { verifyCastToken } from './cast-token';
import { rewriteM3u8With } from './m3u8';

beforeAll(() => {
  process.env.PASSWORD = 'cast-test-password';
  delete process.env.PROXY_SECRET;
});

function extractToken(url: string): string {
  const parsed = new URL(url, 'https://tv.example.com');
  return parsed.searchParams.get('token') || '';
}

describe('rewriteM3u8With', () => {
  it('用回调逐条映射绝对地址，并保留注释行', () => {
    const content = [
      '#EXTM3U',
      '#EXT-X-KEY:METHOD=AES-128,URI="key.bin"',
      '#EXT-X-MAP:URI="init.mp4"',
      '#EXTINF:4.0,',
      'seg-1.ts',
      'https://cdn.example.com/seg-2.ts',
    ].join('\n');
    const out = rewriteM3u8With(content, 'https://origin.example.com/path/index.m3u8', (uri) => `[${uri}]`);
    expect(out).toContain('URI="[https://origin.example.com/path/key.bin]"');
    expect(out).toContain('URI="[https://origin.example.com/path/init.mp4]"');
    expect(out).toContain('\n[https://origin.example.com/path/seg-1.ts]');
    expect(out).toContain('\n[https://cdn.example.com/seg-2.ts]');
  });
});

describe('rewriteCastM3u8', () => {
  const base = 'https://origin.example.com/hls/index.m3u8';
  const expiresAt = Date.now() + 3_600_000;
  const content = [
    '#EXTM3U',
    '#EXT-X-KEY:METHOD=AES-128,URI="key.bin"',
    '#EXT-X-MAP:URI="init.mp4"',
    '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",URI="audio/zh.m3u8"',
    '#EXT-X-PART:DURATION=1.0,URI="parts/part1.m4s"',
    '#EXT-X-PRELOAD-HINT:TYPE=PART,URI="parts/part2.m4s"',
    '#EXT-X-RENDITION-REPORT:URI="reports/low.m3u8"',
    '#EXT-X-CONTENT-STEERING:SERVER-URI="steering.json"',
    '#EXTINF:4.0,',
    'seg-1.ts',
    '#EXTINF:4.0,',
    'https://cdn.example.com/abs/seg-2.ts',
  ].join('\n');

  it('所有子 URI（含 LL-HLS 标签）都改写为带签名的投屏流地址', () => {
    const out = rewriteCastM3u8(content, base, 'https://tv.example.com', expiresAt);
    const urls = out
      .split('\n')
      .filter((line) => !line.startsWith('#') && line.trim())
      .concat(
        Array.from(out.matchAll(/(?:[A-Za-z0-9-]*URI)="([^"]+)"/g)).map((m) => m[1])
      );
    // key + map + media + part + preload-hint + rendition-report + content-steering + 2 个分片
    expect(urls.length).toBe(9);
    for (const url of urls) {
      expect(url.startsWith('https://tv.example.com/api/cast/stream?token=')).toBe(true);
      const payload = verifyCastToken(extractToken(url));
      expect(payload).not.toBeNull();
      expect(payload?.f).toBe('proxy');
      expect(payload?.e).toBe(expiresAt);
    }
  });

  it('每个 URI 的 token 还原出正确的绝对地址', () => {
    const out = rewriteCastM3u8(content, base, 'https://tv.example.com', expiresAt);
    const mediaLines = out.split('\n').filter((line) => line.trim() && !line.startsWith('#'));
    expect(mediaLines).toHaveLength(2);
    expect(verifyCastToken(extractToken(mediaLines[0]))?.u).toBe('https://origin.example.com/hls/seg-1.ts');
    expect(verifyCastToken(extractToken(mediaLines[1]))?.u).toBe('https://cdn.example.com/abs/seg-2.ts');
    const keyMatch = out.match(/#EXT-X-KEY:.*URI="([^"]+)"/);
    expect(verifyCastToken(extractToken(keyMatch![1]))?.u).toBe('https://origin.example.com/hls/key.bin');
    const mapMatch = out.match(/#EXT-X-MAP:.*URI="([^"]+)"/);
    expect(verifyCastToken(extractToken(mapMatch![1]))?.u).toBe('https://origin.example.com/hls/init.mp4');
    const mediaMatch = out.match(/#EXT-X-MEDIA:.*URI="([^"]+)"/);
    expect(verifyCastToken(extractToken(mediaMatch![1]))?.u).toBe('https://origin.example.com/hls/audio/zh.m3u8');
    const partMatch = out.match(/#EXT-X-PART:.*URI="([^"]+)"/);
    expect(verifyCastToken(extractToken(partMatch![1]))?.u).toBe('https://origin.example.com/hls/parts/part1.m4s');
    const hintMatch = out.match(/#EXT-X-PRELOAD-HINT:.*URI="([^"]+)"/);
    expect(verifyCastToken(extractToken(hintMatch![1]))?.u).toBe('https://origin.example.com/hls/parts/part2.m4s');
    const steeringMatch = out.match(/#EXT-X-CONTENT-STEERING:.*SERVER-URI="([^"]+)"/);
    expect(verifyCastToken(extractToken(steeringMatch![1]))?.u).toBe('https://origin.example.com/hls/steering.json');
  });
});
