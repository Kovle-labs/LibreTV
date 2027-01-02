import { beforeAll, describe, expect, it } from 'vitest';
import { signCastToken, verifyCastToken } from './cast-token';

beforeAll(() => {
  process.env.PASSWORD = 'cast-test-password';
  delete process.env.PROXY_SECRET;
});

describe('cast token', () => {
  it('签发后能校验并还原 payload', () => {
    const payload = {
      u: 'https://cdn.example.com/video/index.m3u8',
      e: Date.now() + 60_000,
      f: 'ts' as const,
    };
    const token = signCastToken(payload);
    expect(verifyCastToken(token)).toEqual(payload);
  });

  it('篡改 payload 后校验失败', () => {
    const token = signCastToken({
      u: 'https://cdn.example.com/a.mp4',
      e: Date.now() + 60_000,
      f: 'mp4',
    });
    const [body, sig] = token.split('.');
    const forged = Buffer.from(
      JSON.stringify({
        u: 'https://cdn.example.com/evil.mp4',
        e: Date.now() + 60_000,
        f: 'mp4',
      })
    ).toString('base64url');
    expect(verifyCastToken(`${forged}.${sig}`)).toBeNull();
    expect(body).not.toBe(forged);
  });

  it('篡改签名后校验失败', () => {
    const token = signCastToken({
      u: 'https://cdn.example.com/a.m3u8',
      e: Date.now() + 60_000,
      f: 'proxy',
    });
    const tampered = token.slice(0, -1) + (token.endsWith('A') ? 'B' : 'A');
    expect(verifyCastToken(tampered)).toBeNull();
  });

  it('过期 token 校验失败', () => {
    const token = signCastToken({
      u: 'https://cdn.example.com/a.m3u8',
      e: Date.now() - 1,
      f: 'ts',
    });
    expect(verifyCastToken(token)).toBeNull();
  });

  it('直播标记 l=1 能正确签发与还原，非直播不含 l 字段', () => {
    const livePayload = {
      u: 'https://cdn.example.com/live/cctv1.m3u8',
      e: Date.now() + 60_000,
      f: 'ts' as const,
      l: 1 as const,
    };
    const liveToken = signCastToken(livePayload);
    expect(verifyCastToken(liveToken)).toEqual(livePayload);

    const vodToken = signCastToken({
      u: 'https://cdn.example.com/vod/index.m3u8',
      e: Date.now() + 60_000,
      f: 'ts',
    });
    const decoded = verifyCastToken(vodToken);
    expect(decoded).not.toBeNull();
    expect('l' in (decoded as object)).toBe(false);
  });

  it('网盘会话标记 ps 能正确签发与还原', () => {
    const panPayload = {
      u: 'https://cdn.quark.cn/hls/4k.m3u8',
      e: Date.now() + 60_000,
      f: 'ts' as const,
      ps: 'pan-session-token-123',
    };
    expect(verifyCastToken(signCastToken(panPayload))).toEqual(panPayload);
  });

  it('非法格式或畸形 token 校验失败', () => {
    expect(verifyCastToken('')).toBeNull();
    expect(verifyCastToken('not-a-token')).toBeNull();
    expect(verifyCastToken('abc.def')).toBeNull();
    // 用合法签名签一个非法 format
    const token = signCastToken({
      u: 'https://cdn.example.com/a.m3u8',
      e: Date.now() + 60_000,
      // @ts-expect-error 故意传非法格式
      f: 'exe',
    });
    expect(verifyCastToken(token)).toBeNull();
  });
});
