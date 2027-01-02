import { socket } from '@kit.NetworkKit';
import { util } from '@kit.ArkTS';
import { CastDevice } from '../model/CastTypes';
import { extractXmlTag, httpGetText, sleep } from './NetUtils';
import { probeAirPlayForLocation } from './AirPlayClient';

/**
 * SSDP 发现局域网内的 DLNA MediaRenderer：
 * 1. UDP 向 239.255.255.250:1900 发送 M-SEARCH（发送两次降低组播丢包影响）；
 * 2. 收集单播响应里的 LOCATION；
 * 3. 并行拉取 device description XML，解析 friendlyName 与 AVTransport 的 controlURL。
 */

interface SsdpResponse {
  location: string;
  usn: string;
  st: string;
}

function parseSsdpResponse(text: string): SsdpResponse | null {
  const lines = text.split(/\r?\n/);
  let location = '';
  let usn = '';
  let st = '';
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const idx = line.indexOf(':');
    if (idx <= 0) {
      continue;
    }
    const key = line.slice(0, idx).trim().toLowerCase();
    const value = line.slice(idx + 1).trim();
    if (key === 'location') {
      location = value;
    } else if (key === 'usn') {
      usn = value;
    } else if (key === 'st') {
      st = value;
    }
  }
  if (location.length === 0) {
    return null;
  }
  return { location: location, usn: usn, st: st };
}

function resolveUrl(base: string, rel: string): string {
  if (rel.startsWith('http://') || rel.startsWith('https://')) {
    return rel;
  }
  const schemeIdx = base.indexOf('://');
  const hostStart = schemeIdx >= 0 ? schemeIdx + 3 : 0;
  const pathIdx = base.indexOf('/', hostStart);
  const origin = pathIdx >= 0 ? base.slice(0, pathIdx) : base;
  if (rel.startsWith('/')) {
    return origin + rel;
  }
  const slash = base.lastIndexOf('/');
  const dir = slash >= hostStart ? base.slice(0, slash + 1) : origin + '/';
  return dir + rel;
}

function extractServiceControlUrl(xml: string, serviceUrn: string, base: string): string {
  const idx = xml.indexOf(serviceUrn);
  if (idx < 0) {
    return '';
  }
  const serviceStart = xml.lastIndexOf('<service', idx);
  const serviceEnd = xml.indexOf('</service>', idx);
  const blockStart = serviceStart >= 0 ? serviceStart : idx;
  const blockEnd = serviceEnd >= 0 ? serviceEnd + 10 : xml.length;
  const block = xml.slice(blockStart, blockEnd);
  const controlUrl = extractXmlTag(block, 'controlURL');
  if (controlUrl.length === 0) {
    return '';
  }
  return resolveUrl(base, controlUrl);
}

async function resolveDevice(entry: SsdpResponse): Promise<CastDevice | null> {
  const xml = await httpGetText(entry.location, 4000);
  const urlBase = extractXmlTag(xml, 'URLBase');
  const base = urlBase.length > 0 ? urlBase : entry.location;
  const controlUrl = extractServiceControlUrl(xml, 'urn:schemas-upnp-org:service:AVTransport', base);
  if (controlUrl.length === 0) {
    return null;
  }
  const renderingControlUrl = extractServiceControlUrl(
    xml,
    'urn:schemas-upnp-org:service:RenderingControl',
    base
  );
  const friendlyName = extractXmlTag(xml, 'friendlyName');
  const udn = extractXmlTag(xml, 'UDN');
  const id = udn.length > 0 ? udn : (entry.usn.length > 0 ? entry.usn : entry.location);
  const name = friendlyName.length > 0 ? friendlyName : 'DLNA 电视';
  const airplayUrl = await probeAirPlayForLocation(entry.location);
  return {
    id: id,
    name: name,
    controlUrl: controlUrl,
    renderingControlUrl: renderingControlUrl,
    location: entry.location,
    airplayUrl: airplayUrl,
  };
}

export async function discoverDevices(timeoutMs: number = 2500): Promise<CastDevice[]> {
  const udp = socket.constructUDPSocketInstance();
  const responses: Map<string, SsdpResponse> = new Map<string, SsdpResponse>();
  const decoder = util.TextDecoder.create('utf-8');

  try {
    await udp.bind({ address: '0.0.0.0', port: 0, family: 1 });

    udp.on('message', (info: socket.SocketMessageInfo) => {
      const text = decoder.decodeToString(new Uint8Array(info.message));
      const parsed = parseSsdpResponse(text);
      if (parsed === null) {
        return;
      }
      const key = parsed.usn.length > 0 ? parsed.usn : parsed.location;
      if (!responses.has(key)) {
        responses.set(key, parsed);
      }
    });

    const message = [
      'M-SEARCH * HTTP/1.1',
      'HOST: 239.255.255.250:1900',
      'MAN: "ssdp:discover"',
      'MX: 2',
      'ST: urn:schemas-upnp-org:device:MediaRenderer:1',
      '',
      '',
    ].join('\r\n');

    await udp.send({
      data: message,
      address: { address: '239.255.255.250', port: 1900, family: 1 },
    });

    // Wi-Fi 组播容易丢包：间隔 600ms 再发一次
    const firstWait = Math.min(600, timeoutMs);
    await sleep(firstWait);
    try {
      await udp.send({
        data: message,
        address: { address: '239.255.255.250', port: 1900, family: 1 },
      });
    } catch (e) {
      // 第二次发送失败不影响已收到响应的设备
    }
    await sleep(Math.max(0, timeoutMs - firstWait));
  } finally {
    try {
      await udp.close();
    } catch (e) {
      // 关闭失败忽略
    }
  }

  const entries: SsdpResponse[] = Array.from(responses.values());
  const tasks: Array<Promise<CastDevice | null>> = [];
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    tasks.push(resolveDevice(entry).catch((): CastDevice | null => null));
  }
  const resolved = await Promise.all(tasks);
  const devices: CastDevice[] = [];
  for (let i = 0; i < resolved.length; i++) {
    const device = resolved[i];
    if (device !== null) {
      devices.push(device);
    }
  }
  return devices;
}
