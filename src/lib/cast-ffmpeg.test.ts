import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { describe, expect, it, vi } from 'vitest';
import {
  buildFfmpegRemuxArgs,
  openFfmpegRemux,
  parseHlsExtraFlags,
  type FfmpegRemuxProcess,
} from './cast-ffmpeg';

class FakeChild extends EventEmitter {
  stdout = new PassThrough();
  stderr = new PassThrough();
  kill = vi.fn(() => true);
}

function fakeSpawn(child: FakeChild): (inputUrl: string) => FfmpegRemuxProcess {
  return () => child as unknown as FfmpegRemuxProcess;
}

describe('buildFfmpegRemuxArgs', () => {
  it('只转封装不转码，输出 MPEG-TS 到 stdout，并限速/限制协议', () => {
    const args = buildFfmpegRemuxArgs('http://127.0.0.1:8080/api/cast/stream?token=abc');
    expect(args).toContain('-i');
    expect(args[args.indexOf('-i') + 1]).toBe('http://127.0.0.1:8080/api/cast/stream?token=abc');
    expect(args.join(' ')).toContain('-c copy');
    expect(args.join(' ')).toContain('-f mpegts pipe:1');
    expect(args.join(' ')).toContain('-readrate 2.5 -readrate_initial_burst 25');
    expect(args.join(' ')).toContain('-protocol_whitelist http,tcp,crypto');
    expect(args.join(' ')).toContain('-allowed_extensions ALL');
    expect(args.join(' ')).toContain('-rw_timeout 15000000');
    expect(args).not.toContain('-ss');
  });

  it('传入起始秒数时在 -i 前添加 -ss', () => {
    const args = buildFfmpegRemuxArgs('http://127.0.0.1:8080/api/cast/stream?token=abc', [], 325.7);
    const ssIdx = args.indexOf('-ss');
    const iIdx = args.indexOf('-i');
    expect(ssIdx).toBeGreaterThan(-1);
    expect(ssIdx).toBeLessThan(iIdx);
    expect(args[ssIdx + 1]).toBe('325');
  });

  it('直播模式不加 -readrate/-readrate_initial_burst 且忽略 startSeconds', () => {
    const args = buildFfmpegRemuxArgs(
      'http://127.0.0.1:8080/api/cast/stream?token=live',
      [],
      120,
      { live: true }
    );
    expect(args).not.toContain('-readrate');
    expect(args).not.toContain('-readrate_initial_burst');
    expect(args).not.toContain('-ss');
    expect(args.join(' ')).toContain('-c copy -f mpegts pipe:1');
  });

  it('按 ffmpeg 帮助输出按需追加 allowed_segment_extensions 与 extension_picky', () => {
    const flags = parseHlsExtraFlags(
      '  -allowed_extensions <string>\n  -allowed_segment_extensions <string>\n  -extension_picky <boolean>\n'
    );
    expect(flags).toEqual(['-allowed_segment_extensions', 'ALL', '-extension_picky', '0']);
    const args = buildFfmpegRemuxArgs('http://127.0.0.1:8080/api/cast/stream?token=abc', flags);
    expect(args.join(' ')).toContain('-allowed_segment_extensions ALL -extension_picky 0');
  });
});

describe('openFfmpegRemux', () => {
  it('首块输出后返回可读流', async () => {
    const child = new FakeChild();
    const promise = openFfmpegRemux('http://127.0.0.1/manifest.m3u8', {
      spawnFn: fakeSpawn(child),
      timeoutMs: 1000,
    });
    process.nextTick(() => child.stdout.write(Buffer.from([0x47, 0x40, 0x00, 0x10])));
    const opened = await promise;
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;
    const reader = opened.stream.getReader();
    const first = await reader.read();
    expect(first.value?.[0]).toBe(0x47);
    child.stdout.end();
    const rest = await reader.read();
    expect(rest.done).toBe(true);
  });

  it('ffmpeg 不存在返回 503', async () => {
    const child = new FakeChild();
    const promise = openFfmpegRemux('http://127.0.0.1/manifest.m3u8', {
      spawnFn: fakeSpawn(child),
      timeoutMs: 1000,
    });
    process.nextTick(() => {
      const err = Object.assign(new Error('spawn ffmpeg ENOENT'), { code: 'ENOENT' });
      child.emit('error', err);
    });
    const opened = await promise;
    expect(opened.ok).toBe(false);
    if (opened.ok) return;
    expect(opened.status).toBe(503);
    expect(opened.message).toContain('ffmpeg');
  });

  it('首块前异常退出返回 502 并带上 stderr', async () => {
    const child = new FakeChild();
    const promise = openFfmpegRemux('http://127.0.0.1/manifest.m3u8', {
      spawnFn: fakeSpawn(child),
      timeoutMs: 1000,
    });
    process.nextTick(() => {
      child.stderr.write('Invalid data found when processing input');
      setTimeout(() => child.emit('exit', 1, null), 0);
    });
    const opened = await promise;
    expect(opened.ok).toBe(false);
    if (opened.ok) return;
    expect(opened.status).toBe(502);
    expect(opened.message).toContain('Invalid data found');
  });

  it('等待首块超时返回 504 并 kill 进程', async () => {
    const child = new FakeChild();
    const opened = await openFfmpegRemux('http://127.0.0.1/manifest.m3u8', {
      spawnFn: fakeSpawn(child),
      timeoutMs: 20,
    });
    expect(opened.ok).toBe(false);
    if (opened.ok) return;
    expect(opened.status).toBe(504);
    expect(child.kill).toHaveBeenCalled();
  });

  it('请求中断返回 499 并 kill 进程', async () => {
    const child = new FakeChild();
    const controller = new AbortController();
    const promise = openFfmpegRemux('http://127.0.0.1/manifest.m3u8', {
      spawnFn: fakeSpawn(child),
      timeoutMs: 1000,
      signal: controller.signal,
    });
    controller.abort();
    const opened = await promise;
    expect(opened.ok).toBe(false);
    if (opened.ok) return;
    expect(opened.status).toBe(499);
    expect(child.kill).toHaveBeenCalled();
  });

  it('消费方取消流时 kill 进程', async () => {
    const child = new FakeChild();
    const promise = openFfmpegRemux('http://127.0.0.1/manifest.m3u8', {
      spawnFn: fakeSpawn(child),
      timeoutMs: 1000,
    });
    process.nextTick(() => child.stdout.write(Buffer.from([0x47])));
    const opened = await promise;
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;
    const reader = opened.stream.getReader();
    await reader.read();
    await reader.cancel();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(child.kill).toHaveBeenCalled();
  });
});
