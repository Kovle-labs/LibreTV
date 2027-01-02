import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  buildDirectCastTarget,
  getCastBackgroundNotice,
  getCastHealth,
  isPrivateLanUrl,
  isPublicHlsUrl,
  playCast,
  stopCast,
  type CastHealth,
} from './cast-bridge';

describe('isPrivateLanUrl', () => {
  it('识别常见局域网私网与本地域名地址', () => {
    expect(isPrivateLanUrl('http://192.168.1.1:4022/rtp/239.0.0.1:1234')).toBe(true);
    expect(isPrivateLanUrl('http://10.0.0.5:8080/live/cctv1.m3u8')).toBe(true);
    expect(isPrivateLanUrl('http://172.16.10.2/live.ts')).toBe(true);
    expect(isPrivateLanUrl('http://172.31.255.1/stream')).toBe(true);
    expect(isPrivateLanUrl('http://nas.local:8080/iptv.m3u8')).toBe(true);
  });

  it('排除公网地址、回环地址与非 http(s) 协议', () => {
    expect(isPrivateLanUrl('https://cdn.example.com/live/index.m3u8')).toBe(false);
    expect(isPrivateLanUrl('http://172.15.0.1/live.ts')).toBe(false);
    expect(isPrivateLanUrl('http://172.32.0.1/live.ts')).toBe(false);
    expect(isPrivateLanUrl('http://127.0.0.1:8080/live.ts')).toBe(false);
    expect(isPrivateLanUrl('http://localhost:8080/live.ts')).toBe(false);
    expect(isPrivateLanUrl('rtsp://192.168.1.1/stream')).toBe(false);
  });
});

describe('isPublicHlsUrl', () => {
  it('允许公网 http/https 的 .m3u8 地址', () => {
    expect(isPublicHlsUrl('https://cdn.example.com/vod/2026/index.m3u8?token=abc')).toBe(true);
    expect(isPublicHlsUrl('http://v.example.org/play/master.M3U8')).toBe(true);
  });

  it('拒绝非 m3u8、私网、回环及保留地址', () => {
    expect(isPublicHlsUrl('https://cdn.example.com/video.mp4')).toBe(false);
    expect(isPublicHlsUrl('http://192.168.0.10/live/index.m3u8')).toBe(false);
    expect(isPublicHlsUrl('http://127.0.0.1:8080/index.m3u8')).toBe(false);
    expect(isPublicHlsUrl('http://localhost/index.m3u8')).toBe(false);
    expect(isPublicHlsUrl('http://169.254.169.254/latest.m3u8')).toBe(false);
    expect(isPublicHlsUrl('http://100.64.0.1/index.m3u8')).toBe(false);
    expect(isPublicHlsUrl('http://nas.local/index.m3u8')).toBe(false);
    expect(isPublicHlsUrl('file:///tmp/index.m3u8')).toBe(false);
  });
});

describe('buildDirectCastTarget', () => {
  it('按扩展名推导直投 MIME 与 DLNA protocolInfo', () => {
    expect(buildDirectCastTarget('http://192.168.1.1:4022/rtp/239.1.1.1:5000')).toMatchObject({
      castUrl: 'http://192.168.1.1:4022/rtp/239.1.1.1:5000',
      format: 'ts',
      contentType: 'video/mpeg',
      protocolInfo: 'http-get:*:video/mpeg:*',
    });
    expect(buildDirectCastTarget('http://192.168.1.2/live/index.m3u8')).toMatchObject({
      format: 'ts',
      contentType: 'application/vnd.apple.mpegurl',
      protocolInfo: 'http-get:*:application/vnd.apple.mpegurl:*',
    });
    expect(buildDirectCastTarget('http://192.168.1.2/live/channel.flv')).toMatchObject({
      format: 'ts',
      contentType: 'video/x-flv',
      protocolInfo: 'http-get:*:video/x-flv:*',
    });
    expect(buildDirectCastTarget('http://192.168.1.2/video.mp4')).toMatchObject({
      format: 'mp4',
      contentType: 'video/mp4',
      protocolInfo: 'http-get:*:video/mp4:*',
    });
  });
});

interface FakeBridgeRequest {
  id: string;
  method: string;
  params: Record<string, unknown>;
}

function installFakeCastWindow(
  handler: (req: FakeBridgeRequest) => { ok: boolean; payload: unknown }
): FakeBridgeRequest[] {
  const calls: FakeBridgeRequest[] = [];
  const win = {
    libretvCast: {
      request(raw: string) {
        const req = JSON.parse(raw) as FakeBridgeRequest;
        calls.push(req);
        const res = handler(req);
        queueMicrotask(() => {
          win.__libretvCastResponse?.(req.id, res.ok, JSON.stringify(res.payload));
        });
      },
    },
    __libretvCastResponse: undefined as
      | ((id: string, ok: boolean, payload: string) => void)
      | undefined,
  };
  vi.stubGlobal('window', win);
  return calls;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('playCast / getCastHealth / stopCast 新旧壳兼容与快照校验', () => {
  it('旧壳 play 仅返回 mode 时不含 sessionId，且不会触发 getCastHealth', async () => {
    const calls = installFakeCastWindow((req) => {
      if (req.method === 'play') {
        return { ok: true, payload: { mode: 'relay' } };
      }
      return { ok: false, payload: { error: `unsupported ${req.method}` } };
    });

    const played = await playCast({
      deviceId: 'tv-1',
      url: 'https://media.test/api/cast/stream?token=a',
      title: 'Demo',
      contentType: 'video/mpeg',
      protocolInfo: 'http-get:*:video/mpeg:*',
      mode: 'relay',
    });

    expect(played).toEqual({ mode: 'relay' });
    expect(played.sessionId).toBeUndefined();
    expect(calls.map((c) => c.method)).toEqual(['play']);
    expect(calls.some((c) => c.method === 'getCastHealth')).toBe(false);
  });

  it('新壳返回 sessionId 时可读取合法 CastHealth 快照并保留任务 3/4 可选字段', async () => {
    const calls = installFakeCastWindow((req) => {
      if (req.method === 'play') {
        return { ok: true, payload: { mode: 'relay', sessionId: 'sess-1' } };
      }
      if (req.method === 'getCastHealth') {
        return {
          ok: true,
          payload: {
            sessionId: 'sess-1',
            background: 'active',
            transport: 'ts',
            lastWriteAt: 1700000000000,
            pendingBytes: 65536,
            position: 120,
            sampledAt: 1700000001000,
          },
        };
      }
      return { ok: true, payload: {} };
    });

    const played = await playCast({
      deviceId: 'tv-1',
      url: 'https://media.test/api/cast/stream?token=a',
      title: 'Demo',
      contentType: 'video/mpeg',
      protocolInfo: 'http-get:*:video/mpeg:*',
      mode: 'relay',
    });
    expect(played).toEqual({ mode: 'relay', sessionId: 'sess-1' });

    const health = await getCastHealth(played.sessionId!);
    expect(health).toEqual({
      sessionId: 'sess-1',
      background: 'active',
      transport: 'ts',
      lastWriteAt: 1700000000000,
      pendingBytes: 65536,
      position: 120,
      sampledAt: 1700000001000,
    });
    expect(calls[1]).toMatchObject({ method: 'getCastHealth', params: { sessionId: 'sess-1' } });
  });

  it('getCastHealth 拒绝空 sessionId、不匹配的 ID、未知状态与未知传输类型', async () => {
    let nextPayload: unknown = {};
    const calls = installFakeCastWindow(() => ({ ok: true, payload: nextPayload }));

    await expect(getCastHealth('')).rejects.toThrow();
    expect(calls.length).toBe(0);

    nextPayload = { sessionId: 'other-id', background: 'active', transport: 'ts' };
    await expect(getCastHealth('sess-1')).rejects.toThrow();

    nextPayload = { sessionId: 'sess-1', background: 'mystery', transport: 'ts' };
    await expect(getCastHealth('sess-1')).rejects.toThrow();

    nextPayload = { sessionId: 'sess-1', background: 'active', transport: 'rtsp' };
    await expect(getCastHealth('sess-1')).rejects.toThrow();

    nextPayload = { sessionId: 'sess-1', background: 'active', transport: 'ts', fault: 'unknown' };
    await expect(getCastHealth('sess-1')).rejects.toThrow();
  });

  it('stopCast 支持可选 sessionId 且无参时兼容旧壳', async () => {
    const calls = installFakeCastWindow(() => ({ ok: true, payload: {} }));

    await stopCast();
    await stopCast('sess-1');

    expect(calls[0]).toMatchObject({ method: 'stop', params: {} });
    expect(calls[1]).toMatchObject({ method: 'stop', params: { sessionId: 'sess-1' } });
  });
});

describe('getCastBackgroundNotice', () => {
  const makeHealth = (background: CastHealth['background']): CastHealth => ({
    sessionId: 'sess-1',
    background,
    transport: 'ts',
  });

  it('按后台保活状态返回面板提示文案', () => {
    expect(getCastBackgroundNotice(makeHealth('pending'))).toEqual({
      tone: 'info',
      text: '后台保护申请中',
    });
    expect(getCastBackgroundNotice(makeHealth('failed'))).toEqual({
      tone: 'warning',
      text: '后台保护不可用，锁屏可能中断',
    });
    expect(getCastBackgroundNotice(makeHealth('cancelled'))).toEqual({
      tone: 'warning',
      text: '后台保护不可用，锁屏可能中断',
    });
    expect(getCastBackgroundNotice(makeHealth('suspended'))).toEqual({
      tone: 'warning',
      text: '后台保护不可用，锁屏可能中断',
    });
    expect(getCastBackgroundNotice(makeHealth('active'))).toBeNull();
    expect(getCastBackgroundNotice(makeHealth('unused'))).toBeNull();
    expect(getCastBackgroundNotice(null)).toBeNull();
  });
});
