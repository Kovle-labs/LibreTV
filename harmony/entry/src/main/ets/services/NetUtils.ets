import { http, connection } from '@kit.NetworkKit';

/** 通用小工具：延时、XML 转义、HTTP GET 文本、获取手机局域网 IPv4 */

export function sleep(ms: number): Promise<void> {
  return new Promise<void>((resolve: () => void) => {
    setTimeout(() => {
      resolve();
    }, ms);
  });
}

export function escapeXml(input: string): string {
  return input
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

export function decodeXmlEntities(input: string): string {
  return input
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

export function errorMessage(err: Object): string {
  const e = err as Error;
  if (e && typeof e.message === 'string' && e.message.length > 0) {
    return e.message;
  }
  return '未知错误';
}

export async function httpGetText(url: string, timeoutMs: number = 5000): Promise<string> {
  const request = http.createHttp();
  try {
    const response = await request.request(url, {
      method: http.RequestMethod.GET,
      expectDataType: http.HttpDataType.STRING,
      connectTimeout: timeoutMs,
      readTimeout: timeoutMs,
      usingCache: false,
    });
    const code: number = response.responseCode;
    if (code < 200 || code >= 300) {
      throw new Error(`HTTP ${code}`);
    }
    if (typeof response.result === 'string') {
      return response.result as string;
    }
    return '';
  } finally {
    request.destroy();
  }
}

/** 获取当前默认网络的局域网 IPv4（跳过回环与链路本地地址） */
export async function getLocalIpv4(): Promise<string> {
  const net = await connection.getDefaultNet();
  if (!net || net.netId === 0) {
    return '';
  }
  const props = await connection.getConnectionProperties(net);
  for (let i = 0; i < props.linkAddresses.length; i++) {
    const addr = props.linkAddresses[i].address;
    const family = addr.family;
    const isV4 = family === undefined || family === 1;
    if (!isV4) {
      continue;
    }
    if (addr.address !== '127.0.0.1' && !addr.address.startsWith('169.254.')) {
      return addr.address;
    }
  }
  return '';
}
