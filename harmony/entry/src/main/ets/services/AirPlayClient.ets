import { http } from '@kit.NetworkKit';
import { hilog } from '@kit.PerformanceAnalysisKit';
import { CastPosition } from '../model/CastTypes';

/**
 * AirPlay 1 HTTP 客户端（适配康佳 YunOS、部分海信/小米/乐播等支持 AirPlay 1 的电视）：
 * - GET  /server-info        探测服务与能力
 * - POST /play               推流（原生支持 HLS .m3u8 与 MP4）
 * - POST /rate?value=0|1     暂停 / 继续
 * - POST /scrub?position=sec 跳转进度
 * - GET  /playback-info      读取当前播放位置、总时长与播放状态
 * - POST /stop               停止播放
 */

const AIRPLAY_UA = 'MediaControl/1.0';
const AIRPLAY_PORTS: number[] = [7200, 7000];

function extractHostFromUrl(rawUrl: string): string {
  const schemeIdx = rawUrl.indexOf('://');
  if (schemeIdx < 0) {
    return '';
  }
  const rest = rawUrl.slice(schemeIdx + 3);
  const slashIdx = rest.indexOf('/');
  const hostPort = slashIdx >= 0 ? rest.slice(0, slashIdx) : rest;
  const colonIdx = hostPort.indexOf(':');
  return colonIdx >= 0 ? hostPort.slice(0, colonIdx) : hostPort;
}

function parsePlistNumber(xml: string, key: string): number {
  const needle = '<key>' + key + '</key>';
  const idx = xml.indexOf(needle);
  if (idx < 0) {
    return 0;
  }
  const after = xml.slice(idx + needle.length, idx + needle.length + 120);
  const match = after.match(/<(?:real|integer)>\s*([0-9.+-]+)\s*<\/(?:real|integer)>/i);
  if (!match || match.length < 2) {
    return 0;
  }
  const num = parseFloat(match[1]);
  return isNaN(num) || !isFinite(num) ? 0 : num;
}

function parsePlistBool(xml: string, key: string): boolean {
  const needle = '<key>' + key + '</key>';
  const idx = xml.indexOf(needle);
  if (idx < 0) {
    return false;
  }
  const after = xml.slice(idx + needle.length, idx + needle.length + 80);
  return after.indexOf('<true/>') >= 0 || after.indexOf('<true />') >= 0;
}

async function probeSinglePort(host: string, port: number): Promise<string> {
  const baseUrl = 'http://' + host + ':' + port.toString();
  const req = http.createHttp();
  try {
    const res = await req.request(baseUrl + '/server-info', {
      method: http.RequestMethod.GET,
      header: { 'User-Agent': AIRPLAY_UA },
      expectDataType: http.HttpDataType.STRING,
      connectTimeout: 900,
      readTimeout: 900,
      usingCache: false,
      usingProxy: false,
    });
    const code: number = res.responseCode;
    if (code >= 200 && code < 300 && typeof res.result === 'string') {
      const body = res.result as string;
      if (body.indexOf('<key>features</key>') >= 0 || body.indexOf('<key>protovers</key>') >= 0) {
        return baseUrl;
      }
    }
    return '';
  } catch (e) {
    return '';
  } finally {
    req.destroy();
  }
}

/** 探测同局域网 DLNA 电视是否同时开启了免密 AirPlay 1 服务（常见端口 7200 / 7000） */
export async function probeAirPlayForLocation(locationUrl: string): Promise<string> {
  const host = extractHostFromUrl(locationUrl);
  if (host.length === 0) {
    return '';
  }
  const tasks: Array<Promise<string>> = [];
  for (let i = 0; i < AIRPLAY_PORTS.length; i++) {
    tasks.push(probeSinglePort(host, AIRPLAY_PORTS[i]));
  }
  const results = await Promise.all(tasks);
  for (let i = 0; i < results.length; i++) {
    if (results[i].length > 0) {
      return results[i];
    }
  }
  return '';
}

async function airplayRequest(
  baseUrl: string,
  path: string,
  method: http.RequestMethod,
  sessionId: string,
  body?: string,
  contentType?: string,
  timeoutMs: number = 8000
): Promise<string> {
  const headers: Record<string, string> = {
    'User-Agent': AIRPLAY_UA,
    'X-Apple-Session-ID': sessionId,
  };
  if (contentType !== undefined && contentType.length > 0) {
    headers['Content-Type'] = contentType;
  }
  const isPost = method === http.RequestMethod.POST;
  const hasBody = body !== undefined && body.length > 0;
  if (isPost && !hasBody) {
    // 康佳 YunOS 等嵌入式 AirPlay 1 服务要求空体 POST 显式带 Content-Length: 0；
    // 不能传 extraData: ''（鸿蒙 NetStack 会对空字符串报 401 parameter error），应省略 extraData
    headers['Content-Length'] = '0';
  }
  const options: http.HttpRequestOptions = {
    method: method,
    header: headers,
    expectDataType: http.HttpDataType.STRING,
    connectTimeout: 5000,
    readTimeout: timeoutMs,
    usingCache: false,
    usingProxy: false,
  };
  if (hasBody) {
    options.extraData = body;
  }
  const req = http.createHttp();
  try {
    const res = await req.request(baseUrl + path, options);
    const code: number = res.responseCode;
    if (code < 200 || code >= 300) {
      throw new Error(`电视 AirPlay 返回错误（HTTP ${code}）`);
    }
    return typeof res.result === 'string' ? (res.result as string) : '';
  } finally {
    req.destroy();
  }
}

export async function airplayPlay(
  baseUrl: string,
  mediaUrl: string,
  sessionId: string,
  startPosition: number = 0
): Promise<void> {
  const pos = startPosition > 0 && startPosition < 1 ? startPosition : 0;
  const payload = 'Content-Location: ' + mediaUrl + '\nStart-Position: ' + pos.toFixed(6) + '\n';
  hilog.info(0x0000, 'LibreTV', 'cast_airplay_play sid=%{public}s pos=%{public}d', sessionId, Math.floor(pos));
  await airplayRequest(baseUrl, '/play', http.RequestMethod.POST, sessionId, payload, 'text/parameters', 12000);
}

export async function airplayPause(baseUrl: string, sessionId: string): Promise<void> {
  await airplayRequest(baseUrl, '/rate?value=0.000000', http.RequestMethod.POST, sessionId);
}

export async function airplayResume(baseUrl: string, sessionId: string): Promise<void> {
  await airplayRequest(baseUrl, '/rate?value=1.000000', http.RequestMethod.POST, sessionId);
}

export async function airplaySeek(baseUrl: string, sessionId: string, seconds: number): Promise<void> {
  const safe = Math.max(0, Math.floor(seconds));
  await airplayRequest(baseUrl, '/scrub?position=' + safe.toString() + '.000000', http.RequestMethod.POST, sessionId);
}

export async function airplayStop(baseUrl: string, sessionId: string): Promise<void> {
  await airplayRequest(baseUrl, '/stop', http.RequestMethod.POST, sessionId);
}

export async function airplayGetPosition(baseUrl: string, sessionId: string): Promise<CastPosition> {
  const xml = await airplayRequest(baseUrl, '/playback-info', http.RequestMethod.GET, sessionId, undefined, undefined, 5000);
  const ready = parsePlistBool(xml, 'readyToPlay');
  const duration = Math.floor(parsePlistNumber(xml, 'duration'));
  const position = Math.floor(parsePlistNumber(xml, 'position'));
  const rate = parsePlistNumber(xml, 'rate');
  let state = 'TRANSITIONING';
  if (ready) {
    state = rate > 0 ? 'PLAYING' : 'PAUSED_PLAYBACK';
  }
  return {
    position: position > 0 ? position : 0,
    duration: duration > 0 ? duration : 0,
    state: state,
  };
}
