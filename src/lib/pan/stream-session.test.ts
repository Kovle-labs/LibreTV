import { describe, expect, it } from 'vitest';
import {
  createPanStreamSession,
  getPanSessionDispatcher,
  getPanStreamSession,
  isAllowedPanStreamUrl,
  registerPanStreamUrl,
} from './stream-session';

describe('pan stream-session security (H2)', () => {
  it('only allows explicitly registered URLs and blocks arbitrary *.quark.cn API endpoints', () => {
    const manifestUrl = 'https://video-h.drive.quark.cn/qv/abc/media.m3u8?auth_key=1';
    const token = createPanStreamSession({ Cookie: '__puus=secret' }, [manifestUrl]);
    const session = getPanStreamSession(token);
    expect(session).not.toBeNull();

    // Manifest itself is allowed
    expect(isAllowedPanStreamUrl(session!, manifestUrl)).toBe(true);

    // Private Quark Drive API on *.quark.cn MUST be blocked
    expect(
      isAllowedPanStreamUrl(
        session!,
        'https://drive-pc.quark.cn/1/clouddrive/file/sort?pr=ucpro&fr=pc&pdir_fid=0'
      )
    ).toBe(false);
    expect(isAllowedPanStreamUrl(session!, 'https://pan.quark.cn/account/info')).toBe(false);
    expect(isAllowedPanStreamUrl(session!, 'http://169.254.169.254/latest/meta-data/')).toBe(false);

    // Segment registered during m3u8 rewrite becomes allowed
    const segUrl = 'https://video-h.drive.quark.cn/qv/abc/seg001.ts?auth_key=1';
    expect(isAllowedPanStreamUrl(session!, segUrl)).toBe(false);
    registerPanStreamUrl(session!, segUrl);
    expect(isAllowedPanStreamUrl(session!, segUrl)).toBe(true);
  });

  it('同一会话复用同一个 Keep-Alive dispatcher 实例', () => {
    const token = createPanStreamSession({ Cookie: '__puus=secret' }, [
      'https://video-h.drive.quark.cn/qv/abc/media.m3u8',
    ]);
    const session = getPanStreamSession(token)!;
    const d1 = getPanSessionDispatcher(session, 'https://video-h.drive.quark.cn/qv/abc/seg1.ts');
    const d2 = getPanSessionDispatcher(session, 'https://video-h.drive.quark.cn/qv/abc/seg2.ts');
    expect(d1).toBe(d2);
    void d1.close();
  });
});
