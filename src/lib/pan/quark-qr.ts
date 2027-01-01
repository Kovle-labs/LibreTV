import { randomUUID } from 'node:crypto';
import QRCode from 'qrcode';
import { QUARK_USER_AGENT } from './quark';

const QUARK_CAS_BASE = 'https://uop.quark.cn/cas/ajax';
const QUARK_CLIENT_ID = '532';
const QUARK_CAS_VERSION = '1.2';
const QUARK_QR_URL_PREFIX = 'https://su.quark.cn/4_eMHBJ';

export interface QuarkQrStartResult {
  token: string;
  qrUrl: string;
  /** 本地服务端生成的 data:image/svg+xml 或 PNG data URL，绝不把登录 token 发给第三方二维码接口 */
  qrDataUrl: string;
}

export type QuarkQrPollResult =
  | { status: 'waiting' }
  | { status: 'scanned' }
  | { status: 'expired' }
  | { status: 'confirmed'; cookie: string; nickname?: string };

/** 从多个 Set-Cookie 头合并去重为标准 Cookie 请求头字符串 */
export function mergeSetCookies(existing: Map<string, string>, setCookies: string[]): string {
  for (const raw of setCookies) {
    const firstPart = raw.split(';', 1)[0]?.trim();
    if (!firstPart) continue;
    const eq = firstPart.indexOf('=');
    if (eq <= 0) continue;
    const name = firstPart.slice(0, eq).trim();
    const val = firstPart.slice(eq + 1).trim();
    if (name && val !== undefined) {
      existing.set(name, val);
    }
  }
  return Array.from(existing.entries())
    .map(([k, v]) => `${k}=${v}`)
    .join('; ');
}

function getSetCookiesFromHeaders(headers: Headers): string[] {
  if (typeof headers.getSetCookie === 'function') {
    return headers.getSetCookie();
  }
  const single = headers.get('set-cookie');
  return single ? [single] : [];
}

/** 步骤 1：申请夸克扫码登录 token，并在本地生成二维码 DataURL */
export async function startQuarkQrLogin(): Promise<QuarkQrStartResult> {
  const reqId = randomUUID();
  const url = `${QUARK_CAS_BASE}/getTokenForQrcodeLogin?client_id=${QUARK_CLIENT_ID}&v=${QUARK_CAS_VERSION}&request_id=${encodeURIComponent(reqId)}`;
  const res = await fetch(url, {
    headers: { 'User-Agent': QUARK_USER_AGENT, Accept: 'application/json' },
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) {
    throw new Error(`获取夸克二维码失败 (HTTP ${res.status})`);
  }
  const json = (await res.json()) as {
    status?: number;
    message?: string;
    data?: { members?: { token?: string } };
  };
  const token = json.data?.members?.token;
  if (json.status !== 2000000 || !token) {
    throw new Error(json.message || '获取夸克二维码凭证失败');
  }

  const qrUrl = `${QUARK_QR_URL_PREFIX}?token=${encodeURIComponent(token)}&client_id=${QUARK_CLIENT_ID}&ssb=weblogin&uc_param_str=&uc_biz_str=S%3Acustom%7COPT%3ASAREA%400%7COPT%3AIMMERSIVE%401%7COPT%3ABACK_BTN_STYLE%400`;
  const qrDataUrl = await QRCode.toDataURL(qrUrl, {
    width: 240,
    margin: 2,
    color: { dark: '#000000', light: '#ffffff' },
  });

  return { token, qrUrl, qrDataUrl };
}

/** 步骤 2 & 3：轮询扫码状态；确认后用 service_ticket 换取完整网盘 Cookie（含 __pus / __puus） */
export async function pollQuarkQrLogin(token: string): Promise<QuarkQrPollResult> {
  const cleaned = (token || '').trim();
  if (!cleaned) throw new Error('缺少二维码 token');

  const reqId = randomUUID();
  const pollUrl = `${QUARK_CAS_BASE}/getServiceTicketByQrcodeToken?client_id=${QUARK_CLIENT_ID}&v=${QUARK_CAS_VERSION}&token=${encodeURIComponent(cleaned)}&request_id=${encodeURIComponent(reqId)}`;
  const pollRes = await fetch(pollUrl, {
    headers: { 'User-Agent': QUARK_USER_AGENT, Accept: 'application/json' },
    signal: AbortSignal.timeout(10_000),
  });
  if (!pollRes.ok) {
    throw new Error(`轮询扫码状态失败 (HTTP ${pollRes.status})`);
  }
  const pollJson = (await pollRes.json()) as {
    status?: number;
    message?: string;
    data?: { members?: { service_ticket?: string } };
  };

  if (pollJson.status === 50004001) return { status: 'waiting' };
  if (pollJson.status === 50004003) return { status: 'scanned' };
  if (pollJson.status === 50004002) return { status: 'expired' };

  const ticket = pollJson.data?.members?.service_ticket;
  if (pollJson.status !== 2000000 || !ticket) {
    throw new Error(pollJson.message || `未知扫码状态 (${pollJson.status})`);
  }

  // 用 service_ticket 换取 pan.quark.cn 会话 Cookie
  const jar = new Map<string, string>();
  const infoRes = await fetch(
    `https://pan.quark.cn/account/info?st=${encodeURIComponent(ticket)}&lw=scan`,
    {
      headers: {
        'User-Agent': QUARK_USER_AGENT,
        Referer: 'https://pan.quark.cn/',
        Accept: 'application/json',
      },
      redirect: 'manual',
      signal: AbortSignal.timeout(10_000),
    }
  );
  let cookieStr = mergeSetCookies(jar, getSetCookiesFromHeaders(infoRes.headers));

  let nickname: string | undefined;
  try {
    const infoJson = (await infoRes.json()) as { data?: { nickname?: string } };
    nickname = infoJson.data?.nickname;
  } catch {
    // 忽略非 JSON 响应
  }

  // 补一次 drive-pc.quark.cn 请求以获取 __puus（部分账号的网盘下载凭证在此下发）
  if (cookieStr) {
    try {
      const cfgRes = await fetch(
        'https://drive-pc.quark.cn/1/clouddrive/config?pr=ucpro&fr=pc&uc_param_str=',
        {
          headers: {
            'User-Agent': QUARK_USER_AGENT,
            Referer: 'https://pan.quark.cn/',
            Cookie: cookieStr,
            Accept: 'application/json',
          },
          signal: AbortSignal.timeout(8_000),
        }
      );
      cookieStr = mergeSetCookies(jar, getSetCookiesFromHeaders(cfgRes.headers));
    } catch {
      // 忽略补票失败，保留已有 Cookie
    }
  }

  if (!cookieStr) {
    throw new Error('扫码已确认但未获取到有效 Cookie，请重试');
  }

  return { status: 'confirmed', cookie: cookieStr, nickname };
}
