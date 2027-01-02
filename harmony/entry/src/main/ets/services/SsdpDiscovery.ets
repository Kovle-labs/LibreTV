import { socket } from '@kit.NetworkKit';
import { util } from '@kit.ArkTS';
import { hilog } from '@kit.PerformanceAnalysisKit';
import { CastDevice } from '../model/CastTypes';
import { extractXmlTag, getWifiNetworkInfo, httpGetText, sleep, WifiNetworkInfo } from './NetUtils';
import { probeAirPlayForLocation } from './AirPlayClient';

/**
 * SSDP 发现局域网内的 DLNA MediaRenderer：
 * 1. 绑定到 Wi-Fi 网卡（避免 VPN / 蜂窝双网把组播发错网卡），增大 UDP 收发缓冲防止突发丢包；
 * 2. 并发直连校验历史已发现电视的 LOCATION，并向其 IP:1900 发单播 M-SEARCH（彻底绕过 Wi-Fi 组播丢包）；
 * 3. 多轮组播查询 MediaRenderer:1 + AVTransport:1 + upnp:rootdevice（MX: 1 避免响应晚于关口）；
 * 4. 若组播未收到任何渲染器响应，自动对当前 Wi-Fi /24 网段做单播 M-SEARCH 补扫，兼容 IGMP 过滤路由；
 * 5. 按 LOCATION 去重后并行拉取描述 XML 与探测 AirPlay 1，并按 UDN 去重排序。
 */

interface SsdpResponse {
  location: string;
  usn: string;
  st: string;
}

const SSDP_MULTICAST_IP = '239.255.255.250';
const SSDP_PORT = 1900;
const PRIMARY_TARGETS: string[] = [
  'urn:schemas-upnp-org:device:MediaRenderer:1',
  'urn:schemas-upnp-org:service:AVTransport:1',
];
const FALLBACK_TARGET = 'upnp:rootdevice';

function buildSearchPacket(st: string, mx: number = 1): string {
  return [
    'M-SEARCH * HTTP/1.1',
    'HOST: 239.255.255.250:1900',
    'MAN: "ssdp:discover"',
    'MX: ' + mx.toString(),
    'ST: ' + st,
    '',
    '',
  ].join('\r\n');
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
  if (!location.startsWith('http://') && !location.startsWith('https://')) {
    return null;
  }
  return { location: location, usn: usn, st: st };
}

function isRendererAnnouncement(parsed: SsdpResponse): boolean {
  const combined = (parsed.st + ' ' + parsed.usn).toLowerCase();
  return combined.indexOf('mediarenderer') >= 0 || combined.indexOf('avtransport') >= 0;
}

function extractIpv4Host(rawUrl: string): string {
  const schemeIdx = rawUrl.indexOf('://');
  if (schemeIdx < 0) {
    return '';
  }
  const rest = rawUrl.slice(schemeIdx + 3);
  const slashIdx = rest.indexOf('/');
  const hostPort = slashIdx >= 0 ? rest.slice(0, slashIdx) : rest;
  const colonIdx = hostPort.indexOf(':');
  const host = colonIdx >= 0 ? hostPort.slice(0, colonIdx) : hostPort;
  if (/^\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host)) {
    return host;
  }
  return '';
}

function extractSubnetPrefix(ip: string): string {
  const parts = ip.split('.');
  if (parts.length !== 4) {
    return '';
  }
  return parts[0] + '.' + parts[1] + '.' + parts[2] + '.';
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

async function resolveLocation(location: string, usnHint: string, timeoutMs: number): Promise<CastDevice | null> {
  const xml = await httpGetText(location, timeoutMs);
  const urlBase = extractXmlTag(xml, 'URLBase');
  const base = urlBase.length > 0 ? urlBase : location;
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
  const id = udn.length > 0 ? udn : (usnHint.length > 0 ? usnHint : location);
  const name = friendlyName.length > 0 ? friendlyName : 'DLNA 电视';
  const airplayUrl = await probeAirPlayForLocation(location);
  return {
    id: id,
    name: name,
    controlUrl: controlUrl,
    renderingControlUrl: renderingControlUrl,
    location: location,
    airplayUrl: airplayUrl,
  };
}

async function sendUdpSafe(udp: socket.UDPSocket, data: string, address: string): Promise<void> {
  try {
    await udp.send({
      data: data,
      address: { address: address, port: SSDP_PORT, family: 1 },
    });
  } catch (e) {
    // 单个目标发送失败不影响其他探测
  }
}

async function sendTargetsToHosts(
  udp: socket.UDPSocket,
  packets: string[],
  hosts: string[],
  batchSize: number = 32
): Promise<void> {
  let batch: Array<Promise<void>> = [];
  for (let p = 0; p < packets.length; p++) {
    const packet = packets[p];
    for (let i = 0; i < hosts.length; i++) {
      batch.push(sendUdpSafe(udp, packet, hosts[i]));
      if (batch.length >= batchSize) {
        await Promise.all(batch);
        batch = [];
        await sleep(5);
      }
    }
  }
  if (batch.length > 0) {
    await Promise.all(batch);
  }
}

export async function discoverDevices(
  timeoutMs: number = 2800,
  cachedLocations: string[] = []
): Promise<CastDevice[]> {
  const wifiInfo: WifiNetworkInfo = await getWifiNetworkInfo();
  const localIp = wifiInfo.ip;
  const subnetPrefix = extractSubnetPrefix(localIp);

  // 立即并行校验历史缓存的电视 LOCATION（即使路由器丢弃全部组播也能毫秒级找回）
  const uniqueCachedLocations: string[] = [];
  const cachedHostSet: Set<string> = new Set<string>();
  const cachedLocSet: Set<string> = new Set<string>();
  for (let i = 0; i < cachedLocations.length; i++) {
    const loc = cachedLocations[i];
    if ((loc.startsWith('http://') || loc.startsWith('https://')) && !cachedLocSet.has(loc)) {
      cachedLocSet.add(loc);
      uniqueCachedLocations.push(loc);
      const host = extractIpv4Host(loc);
      if (host.length > 0 && host !== localIp) {
        cachedHostSet.add(host);
      }
    }
  }
  const cachedTasks: Array<Promise<CastDevice | null>> = [];
  for (let i = 0; i < uniqueCachedLocations.length; i++) {
    const loc = uniqueCachedLocations[i];
    cachedTasks.push(resolveLocation(loc, '', 2500).catch((): CastDevice | null => null));
  }

  const udp = socket.constructUDPSocketInstance();
  const responses: Map<string, SsdpResponse> = new Map<string, SsdpResponse>();
  const decoder = util.TextDecoder.create('utf-8');
  let rendererHitCount = 0;
  let wifiBound = false;
  let usedUnicastSweep = false;

  try {
    // 优先绑定到 Wi-Fi IPv4，保证源地址和出接口走局域网；失败回退 0.0.0.0
    if (localIp.length > 0) {
      try {
        await udp.bind({ address: localIp, port: 0, family: 1 });
      } catch (e) {
        await udp.bind({ address: '0.0.0.0', port: 0, family: 1 });
      }
    } else {
      await udp.bind({ address: '0.0.0.0', port: 0, family: 1 });
    }

    // 显式将 UDP Socket 绑定到 Wi-Fi NetHandle，防止开启 VPN 或 5G 双网时组播发往错误网卡
    if (wifiInfo.net !== null) {
      try {
        await wifiInfo.net.bindSocket(udp);
        wifiBound = true;
      } catch (e) {
        // 部分系统版本不支持或无需显式绑定，忽略
      }
    }

    // 增大收发缓冲区（默认仅 8KB，多设备同时响应易丢包），并开启广播允许
    try {
      await udp.setExtraOptions({
        reuseAddress: true,
        broadcast: true,
        receiveBufferSize: 131072,
        sendBufferSize: 131072,
      });
    } catch (e) {
      // 忽略额外选项失败
    }

    udp.on('message', (info: socket.SocketMessageInfo) => {
      const text = decoder.decodeToString(new Uint8Array(info.message));
      const parsed = parseSsdpResponse(text);
      if (parsed === null) {
        return;
      }
      if (isRendererAnnouncement(parsed)) {
        rendererHitCount += 1;
      }
      if (!responses.has(parsed.location)) {
        responses.set(parsed.location, parsed);
      }
    });

    const primaryPackets: string[] = [];
    for (let i = 0; i < PRIMARY_TARGETS.length; i++) {
      primaryPackets.push(buildSearchPacket(PRIMARY_TARGETS[i], 1));
    }
    const fallbackPacket = buildSearchPacket(FALLBACK_TARGET, 1);

    // 第 1 轮：组播 + 历史电视 IP 单播（电视重启换端口时单播仍能秒回新 LOCATION）
    const wave1Hosts: string[] = [SSDP_MULTICAST_IP];
    const cachedHosts: string[] = Array.from(cachedHostSet.values());
    for (let i = 0; i < cachedHosts.length; i++) {
      wave1Hosts.push(cachedHosts[i]);
    }
    await sendTargetsToHosts(udp, primaryPackets, wave1Hosts, 16);

    const firstWait = Math.min(450, Math.floor(timeoutMs / 4));
    await sleep(firstWait);

    // 第 2 轮：组播（含 rootdevice）+ 子网定向广播（兼容部分禁用 IGMP 组播的路由）
    const wave2Packets: string[] = [primaryPackets[0], primaryPackets[1], fallbackPacket];
    await sendTargetsToHosts(udp, wave2Packets, [SSDP_MULTICAST_IP], 8);
    if (subnetPrefix.length > 0) {
      await sendUdpSafe(udp, primaryPackets[0], subnetPrefix + '255');
    }

    const secondWait = Math.min(450, Math.floor(timeoutMs / 4));
    await sleep(secondWait);

    // 若前两轮组播未收到任何 MediaRenderer/AVTransport 响应，自动对同网段做单播补扫
    if (rendererHitCount === 0 && subnetPrefix.length > 0) {
      usedUnicastSweep = true;
      const lanHosts: string[] = [];
      for (let host = 1; host <= 254; host++) {
        const ip = subnetPrefix + host.toString();
        if (ip !== localIp) {
          lanHosts.push(ip);
        }
      }
      await sendTargetsToHosts(udp, primaryPackets, lanHosts, 32);
      await sendTargetsToHosts(udp, primaryPackets, [SSDP_MULTICAST_IP], 8);
      const remaining = Math.max(1200, timeoutMs - firstWait - secondWait);
      await sleep(remaining);
    } else {
      // 已收到渲染器响应：再稍等 600ms 兼容第二台响应较慢的电视
      const shortRemaining = Math.min(600, Math.max(0, timeoutMs - firstWait - secondWait));
      await sleep(shortRemaining);
    }
  } finally {
    try {
      await udp.close();
    } catch (e) {
      // 关闭失败忽略
    }
  }

  const entries: SsdpResponse[] = Array.from(responses.values());
  const resolveTasks: Array<Promise<CastDevice | null>> = [];
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    // 已经在 cachedTasks 里并行拉取过的 LOCATION 不重复请求，减轻老旧电视单线程 HTTP 压力
    if (cachedLocSet.has(entry.location)) {
      continue;
    }
    resolveTasks.push(resolveLocation(entry.location, entry.usn, 3000).catch((): CastDevice | null => null));
  }

  const freshResolved = await Promise.all(resolveTasks);
  const cachedResolved = await Promise.all(cachedTasks);

  const uniqueById: Map<string, CastDevice> = new Map<string, CastDevice>();
  for (let i = 0; i < freshResolved.length; i++) {
    const device = freshResolved[i];
    if (device !== null && !uniqueById.has(device.id)) {
      uniqueById.set(device.id, device);
    }
  }
  let cachedHitCount = 0;
  for (let i = 0; i < cachedResolved.length; i++) {
    const device = cachedResolved[i];
    if (device !== null) {
      cachedHitCount += 1;
      if (!uniqueById.has(device.id)) {
        uniqueById.set(device.id, device);
      }
    }
  }

  const devices: CastDevice[] = Array.from(uniqueById.values());
  devices.sort((a: CastDevice, b: CastDevice): number => {
    return a.name.toLowerCase().localeCompare(b.name.toLowerCase());
  });

  hilog.info(
    0x0000,
    'LibreTV',
    'SSDP discover done ip=%{public}s wifiBound=%{public}s udpLocs=%{public}d rendererHits=%{public}d sweep=%{public}s cachedHits=%{public}d found=%{public}d',
    localIp,
    wifiBound ? 'true' : 'false',
    entries.length,
    rendererHitCount,
    usedUnicastSweep ? 'true' : 'false',
    cachedHitCount,
    devices.length
  );
  return devices;
}
