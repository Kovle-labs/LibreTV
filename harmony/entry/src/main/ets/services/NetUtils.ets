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

/** 提取 XML 标签文本：兼容带属性（<tag xml:lang="zh">）和带命名空间前缀（<u:tag>）的写法 */
export function extractXmlTag(xml: string, tag: string): string {
  const re = new RegExp(
    '<(?:[A-Za-z0-9_]+:)?' + tag + '(?:\\s[^>]*)?>([\\s\\S]*?)</(?:[A-Za-z0-9_]+:)?' + tag + '>',
    'i'
  );
  const match = xml.match(re);
  if (match === null || match.length < 2) {
    return '';
  }
  return decodeXmlEntities(match[1].trim());
}

export function errorMessage(err: Object): string {
  const e = err as Error;
  if (e && typeof e.message === 'string' && e.message.length > 0) {
    return e.message;
  }
  return '未知错误';
}

export interface WifiNetworkInfo {
  net: connection.NetHandle | null;
  ip: string;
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
      usingProxy: false,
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

async function getIpv4FromNet(net: connection.NetHandle): Promise<string> {
  try {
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
  } catch (e) {
    // 单网络读取失败忽略
  }
  return '';
}

/**
 * 获取手机 Wi-Fi 网络句柄与局域网 IPv4：
 * 优先筛选 Wi-Fi 网络（避免 VPN tun 网卡或移动数据网卡），没有 Wi-Fi 时再回退默认网络。
 */
export async function getWifiNetworkInfo(): Promise<WifiNetworkInfo> {
  try {
    const nets = await connection.getAllNets();
    for (let i = 0; i < nets.length; i++) {
      const net = nets[i];
      const caps = await connection.getNetCapabilities(net);
      let isWifi = false;
      for (let j = 0; j < caps.bearerTypes.length; j++) {
        if (caps.bearerTypes[j] === connection.NetBearType.BEARER_WIFI) {
          isWifi = true;
          break;
        }
      }
      if (!isWifi) {
        continue;
      }
      const ip = await getIpv4FromNet(net);
      if (ip.length > 0) {
        return { net: net, ip: ip };
      }
    }
  } catch (e) {
    // 枚举网络失败时回退默认网络
  }
  try {
    const net = await connection.getDefaultNet();
    if (net && net.netId !== 0) {
      const ip = await getIpv4FromNet(net);
      return { net: net, ip: ip };
    }
  } catch (e) {
    // 忽略
  }
  return { net: null, ip: '' };
}

/**
 * 获取手机局域网 IPv4：优先筛选 Wi-Fi 网络（避免 VPN tun 网卡或移动数据网卡），
 * 没有 Wi-Fi 时再回退默认网络。
 */
export async function getLocalIpv4(): Promise<string> {
  const info = await getWifiNetworkInfo();
  return info.ip;
}
