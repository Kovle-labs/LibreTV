import { describe, expect, it } from 'vitest';
import { buildFfmpegRemuxArgs } from './cast-ffmpeg';

describe('buildFfmpegRemuxArgs', () => {
  it('只转封装不转码，输出 MPEG-TS 到 stdout', () => {
    const args = buildFfmpegRemuxArgs('http://127.0.0.1:8080/api/cast/stream?token=abc');
    expect(args).toContain('-i');
    expect(args[args.indexOf('-i') + 1]).toBe('http://127.0.0.1:8080/api/cast/stream?token=abc');
    expect(args.join(' ')).toContain('-c copy');
    expect(args.join(' ')).toContain('-f mpegts pipe:1');
  });
});
