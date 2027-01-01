import { socket } from '@kit.NetworkKit';
import { util } from '@kit.ArkTS';
import { CastDevice } from '../model/CastTypes';
import { decodeXmlEntities, httpGetText, sleep } from './NetUtils';

/**
 * SSDP 发现局域网内的 DLNA MediaRenderer：
 * 1. UDP 向 239.255.255.250:1900 发送 M-SEARCH；
 * 2. 收集单播响应里的 LOCATION；
 * 3. 拉取 device description XML，解析 friendlyName 与 AVTransport 的 controlURL。
 */

interface SsdpResponse {
  location: string;
  usn: string;
  st: string;
}

function parseSsdpResponse(text: string): SsdpResponse | null {
  const lines = text.split('\r\n');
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

function extractTag(xml: string, tag: string): string {
  const open = '<' + tag + '>';
  const close = '</' + tag + '>';
  const start = xml.indexOf(open);
  if (start < 0) {
    return '';
  }
  const end = xml.indexOf(close, start + open.length);
  if (end < 0) {
    return '';
  }
  return decodeXmlEntities(xml.slice(start + open.length, end).trim());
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
  const dir = slash >= 0 ? base.slice(0, slash + 1) : base + '/';
  return dir + rel;
}

async function resolveDevice(entry: SsdpResponse): Promise<CastDevice | null> {
  const xml = await httpGetText(entry.location, 4000);
  const avIndex = xml.indexOf('urn:schemas-upnp-org:service:AVTransport');
  if (avIndex < 0) {
    return null;
  }
  const serviceStart = xml.lastIndexOf('<service>', avIndex);
  const serviceEnd = xml.indexOf('</service>', avIndex);
  const blockStart = serviceStart >= 0 ? serviceStart : avIndex;
  const blockEnd = serviceEnd >= 0 ? serviceEnd + 10 : xml.length;
  const block = xml.slice(blockStart, blockEnd);
  const controlUrl = extractTag(block, 'controlURL');
  if (controlUrl.length === 0) {
    return null;
  }
  const friendlyName = extractTag(xml, 'friendlyName');
  const udn = extractTag(xml, 'UDN');
  const id = udn.length > 0 ? udn : (entry.usn.length > 0 ? entry.usn : entry.location);
  const name = friendlyName.length > 0 ? friendlyName : 'DLNA 电视';
  return {
    id: id,
    name: name,
    controlUrl: resolveUrl(entry.location, controlUrl),
    location: entry.location,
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

    await sleep(timeoutMs);
  } finally {
    try {
      await udp.close();
    } catch (e) {
      // 关闭失败忽略
    }
  }

  const devices: CastDevice[] = [];
  const entries: SsdpResponse[] = Array.from(responses.values());
  for (let i = 0; i < entries.length; i++) {
    try {
      const device = await resolveDevice(entries[i]);
      if (device !== null) {
        devices.push(device);
      }
    } catch (e) {
      // 单台电视描述拉取失败不影响其他设备
    }
  }
  return devices;
}
