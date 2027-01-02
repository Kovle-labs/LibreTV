import { describe, expect, it } from 'vitest';
import { buildDirectCastTarget, isPrivateLanUrl } from './cast-bridge';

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
