import { afterEach, describe, expect, it, vi } from 'vitest';
import { mergeSetCookies, pollQuarkQrLogin, startQuarkQrLogin } from './quark-qr';

describe('quark QR login', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('merges and deduplicates Set-Cookie headers cleanly', () => {
    const jar = new Map<string, string>();
    const first = mergeSetCookies(jar, [
      '__pus=abc123; Path=/; Domain=.quark.cn; HttpOnly',
      'b-user-id=u1; Path=/',
    ]);
    expect(first).toBe('__pus=abc123; b-user-id=u1');
    const second = mergeSetCookies(jar, [
      '__puus=xyz789; Path=/; HttpOnly',
      '__pus=abc456; Path=/',
    ]);
    expect(second).toBe('__pus=abc456; b-user-id=u1; __puus=xyz789');
  });

  it('starts QR login and produces a local data URL', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        new Response(
          JSON.stringify({ status: 2000000, message: 'ok', data: { members: { token: 'tok_demo_1' } } })
        )
      )
    );
    const res = await startQuarkQrLogin();
    expect(res.token).toBe('tok_demo_1');
    expect(res.qrUrl).toContain('token=tok_demo_1');
    expect(res.qrDataUrl.startsWith('data:image/png;base64,')).toBe(true);
  });

  it('maps waiting/scanned/expired states and exchanges ticket for cookies on confirmation', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('token=wait_tok')) {
        return new Response(JSON.stringify({ status: 50004001 }));
      }
      if (url.includes('token=scan_tok')) {
        return new Response(JSON.stringify({ status: 50004003 }));
      }
      if (url.includes('token=exp_tok')) {
        return new Response(JSON.stringify({ status: 50004002 }));
      }
      if (url.includes('token=ok_tok')) {
        return new Response(
          JSON.stringify({ status: 2000000, data: { members: { service_ticket: 'st_999' } } })
        );
      }
      if (url.includes('pan.quark.cn/account/info')) {
        const headers = new Headers({ 'Content-Type': 'application/json' });
        headers.append('Set-Cookie', '__pus=pus_val; Path=/; HttpOnly');
        return new Response(JSON.stringify({ data: { nickname: '测试用户' } }), { headers });
      }
      if (url.includes('drive-pc.quark.cn/1/clouddrive/config')) {
        const headers = new Headers({ 'Content-Type': 'application/json' });
        headers.append('Set-Cookie', '__puus=puus_val; Path=/; HttpOnly');
        return new Response(JSON.stringify({ code: 0, data: {} }), { headers });
      }
      throw new Error(`Unexpected URL: ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);

    expect(await pollQuarkQrLogin('wait_tok')).toEqual({ status: 'waiting' });
    expect(await pollQuarkQrLogin('scan_tok')).toEqual({ status: 'scanned' });
    expect(await pollQuarkQrLogin('exp_tok')).toEqual({ status: 'expired' });
    expect(await pollQuarkQrLogin('ok_tok')).toEqual({
      status: 'confirmed',
      cookie: '__pus=pus_val; __puus=puus_val',
      nickname: '测试用户',
    });
  });
});
