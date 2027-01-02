import { http, socket } from '@kit.NetworkKit';
import { cryptoFramework } from '@kit.CryptoArchitectureKit';
import { url as arkUrl, util } from '@kit.ArkTS';
import { hilog } from '@kit.PerformanceAnalysisKit';
import { sleep } from './NetUtils';

/**
 * 手机本地 HTTP 中转：
 * 电视只接受 http:// 时，由手机在局域网起一个临时 HTTP 服务，
 * 把云端签名投屏流（HTTPS 或 HTTP 均可）边拉边转发给电视。
 *
 * 仅实现 DLNA 拉流所需的 GET/HEAD：读取请求头 → 校验随机路径 → 请求云端签名流 →
 * 确认状态码后再把响应头与数据块写回 TCP 连接。随机路径在每次投屏时重新生成。
 *
 * 内存保护：云端 ffmpeg 已用 -re 按实时码率输出，这里仍限制待发送队列上限
 * （电视暂停/断流时最多缓存 MAX_PENDING_BYTES），超过即终止上游与连接，避免 OOM。
 */

interface RelayHttpRequest {
  method: string;
  path: string;
  query: string;
  host: string;
  range: string;
}

interface RelayUpstreamHeaders {
  contentType: string;
  contentRange: string;
  contentLength: string;
  acceptRanges: string;
}

interface ParsedByteRange {
  start: number;
  end: number;
  hasRange: boolean;
}

interface ProbedRangeMedia {
  totalLength: number;
  contentType: string;
}

interface HlsSegment {
  url: string;
  duration: number;
  seq: number;
  keyUri: string;
  keyIvHex: string;
}

interface HlsVariant {
  bandwidth: number;
  url: string;
}

interface ParsedMediaPlaylist {
  isMaster: boolean;
  variants: HlsVariant[];
  segments: HlsSegment[];
}

const MAX_PENDING_BYTES = 32 * 1024 * 1024;
const MAX_PRE_RESPONSE_BYTES = 2 * 1024 * 1024;
/** 网盘原画大文件分块 Range 拉取大小（2MB）：按电视消费速率逐块送出，实现真实背压防 32MB 溢出掐断 */
const RANGE_CHUNK_BYTES = 2 * 1024 * 1024;
/** 单次 TCP send 分片大小（256KB）：避免单次写入几 MB 触发鸿蒙 NetStack/IPC 发送上限导致断流 */
const TCP_SEND_SLICE_BYTES = 256 * 1024;
/** HLS 分片最大允许体积（50MB）：突破鸿蒙 http.request 默认 5MB maxLimit，防止 4K/2K 大分片 502 断连 */
const HLS_MAX_LIMIT_BYTES = 50 * 1024 * 1024;
/** Range 单块最大允许体积（8MB） */
const RANGE_MAX_LIMIT_BYTES = 8 * 1024 * 1024;

function parseTotalLengthFromContentRange(cr: string): number {
  const slash = cr.lastIndexOf('/');
  if (slash < 0) {
    return 0;
  }
  const tail = cr.slice(slash + 1).trim();
  if (tail === '*' || tail.length === 0) {
    return 0;
  }
  const total = parseInt(tail, 10);
  return isNaN(total) || total <= 0 ? 0 : total;
}

function parseClientByteRange(rangeHeader: string, totalLength: number): ParsedByteRange {
  const trimmed = rangeHeader.trim();
  if (!trimmed.toLowerCase().startsWith('bytes=')) {
    return { start: 0, end: totalLength - 1, hasRange: false };
  }
  const spec = trimmed.slice(6).split(',')[0].trim();
  const dash = spec.indexOf('-');
  if (dash < 0) {
    return { start: 0, end: totalLength - 1, hasRange: false };
  }
  const left = spec.slice(0, dash).trim();
  const right = spec.slice(dash + 1).trim();
  if (left.length === 0 && right.length > 0) {
    const suffix = parseInt(right, 10);
    if (isNaN(suffix) || suffix <= 0) {
      return { start: 0, end: totalLength - 1, hasRange: false };
    }
    const start = Math.max(0, totalLength - suffix);
    return { start: start, end: totalLength - 1, hasRange: true };
  }
  const start = parseInt(left, 10);
  if (isNaN(start) || start < 0 || start >= totalLength) {
    return { start: 0, end: totalLength - 1, hasRange: false };
  }
  let end = totalLength - 1;
  if (right.length > 0) {
    const parsedEnd = parseInt(right, 10);
    if (!isNaN(parsedEnd) && parsedEnd >= start) {
      end = Math.min(totalLength - 1, parsedEnd);
    }
  }
  return { start: start, end: end, hasRange: true };
}

function parseRelayRequest(text: string): RelayHttpRequest {
  const lines = text.split('\r\n');
  const first = lines.length > 0 ? lines[0] : '';
  const parts = first.split(' ');
  const method = parts.length > 0 ? parts[0].toUpperCase() : 'GET';
  let rawUrl = parts.length > 1 ? parts[1] : '';
  let path = rawUrl;
  let query = '';
  const q = rawUrl.indexOf('?');
  if (q >= 0) {
    path = rawUrl.slice(0, q);
    query = rawUrl.slice(q + 1);
  }
  let range = '';
  let host = '';
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i];
    const idx = line.indexOf(':');
    if (idx <= 0) {
      continue;
    }
    const key = line.slice(0, idx).trim().toLowerCase();
    const val = line.slice(idx + 1).trim();
    if (key === 'range') {
      range = val;
    } else if (key === 'host') {
      host = val;
    }
  }
  return { method: method, path: path, query: query, host: host, range: range };
}

function getQueryParam(query: string, name: string): string {
  if (query.length === 0) {
    return '';
  }
  const pairs = query.split('&');
  for (let i = 0; i < pairs.length; i++) {
    const eq = pairs[i].indexOf('=');
    const k = eq >= 0 ? pairs[i].slice(0, eq) : pairs[i];
    if (k === name) {
      const rawVal = eq >= 0 ? pairs[i].slice(eq + 1) : '';
      try {
        return decodeURIComponent(rawVal);
      } catch (e) {
        return rawVal;
      }
    }
  }
  return '';
}

function resolveHlsRelativeUrl(baseUrl: string, rel: string): string {
  const trimmed = rel.trim();
  if (trimmed.startsWith('http://') || trimmed.startsWith('https://')) {
    return trimmed;
  }
  const schemeIdx = baseUrl.indexOf('://');
  if (schemeIdx < 0) {
    return trimmed;
  }
  const scheme = baseUrl.slice(0, schemeIdx + 3);
  if (trimmed.startsWith('//')) {
    return baseUrl.slice(0, schemeIdx + 1) + trimmed;
  }
  const hostStart = schemeIdx + 3;
  const pathStart = baseUrl.indexOf('/', hostStart);
  const origin = pathStart >= 0 ? baseUrl.slice(0, pathStart) : baseUrl;
  if (trimmed.startsWith('/')) {
    return origin + trimmed;
  }
  let cleanBase = baseUrl;
  const qIdx = cleanBase.indexOf('?');
  if (qIdx >= 0) {
    cleanBase = cleanBase.slice(0, qIdx);
  }
  const hIdx = cleanBase.indexOf('#');
  if (hIdx >= 0) {
    cleanBase = cleanBase.slice(0, hIdx);
  }
  const lastSlash = cleanBase.lastIndexOf('/');
  const dir = lastSlash >= hostStart ? cleanBase.slice(0, lastSlash + 1) : origin + '/';
  return dir + trimmed;
}

const DEFAULT_UPSTREAM_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36';

function isSafeUpstreamSegmentUrl(rawUrl: string): boolean {
  try {
    const parsed = arkUrl.URL.parseURL(rawUrl);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return false;
    }
    let host = parsed.hostname.toLowerCase();
    if (host.startsWith('[') && host.endsWith(']')) {
      host = host.slice(1, host.length - 1);
    }
    if (
      host.length === 0 ||
      host === 'localhost' ||
      host === '::1' ||
      host === '0.0.0.0' ||
      host.endsWith('.local') ||
      host.endsWith('.lan') ||
      host.endsWith('.localhost') ||
      host.endsWith('.internal')
    ) {
      return false;
    }
    if (host.indexOf(':') >= 0) {
      return !(
        host === '::' ||
        host.startsWith('fc') ||
        host.startsWith('fd') ||
        host.startsWith('fe8') ||
        host.startsWith('fe9') ||
        host.startsWith('fea') ||
        host.startsWith('feb')
      );
    }
    const v4 = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
    if (v4 !== null) {
      const a = parseInt(v4[1], 10);
      const b = parseInt(v4[2], 10);
      if (a === 0 || a === 10 || a === 127 || a >= 224) {
        return false;
      }
      if (a === 169 && b === 254) {
        return false;
      }
      if (a === 172 && b >= 16 && b <= 31) {
        return false;
      }
      if (a === 192 && b === 168) {
        return false;
      }
      if (a === 100 && b >= 64 && b <= 127) {
        return false;
      }
    }
    return true;
  } catch (e) {
    return false;
  }
}

function rewriteHlsPlaylist(
  playlist: string,
  baseUrl: string,
  segBaseUrl: string,
  allowedUrls: Set<string>
): string {
  const register = (absUrl: string): string => {
    if (!isSafeUpstreamSegmentUrl(absUrl)) {
      return absUrl;
    }
    if (allowedUrls.size < 8000) {
      allowedUrls.add(absUrl);
    }
    return segBaseUrl + '?u=' + encodeURIComponent(absUrl);
  };
  const lines = playlist.split(/\r?\n/);
  const out: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trim();
    if (trimmed.length === 0) {
      out.push(line);
      continue;
    }
    if (trimmed.startsWith('#')) {
      const rewrittenTag = line.replace(/URI="([^"]+)"/g, (_m: string, uri: string): string => {
        const abs = resolveHlsRelativeUrl(baseUrl, uri);
        return 'URI="' + register(abs) + '"';
      });
      out.push(rewrittenTag);
      continue;
    }
    const abs = resolveHlsRelativeUrl(baseUrl, trimmed);
    out.push(register(abs));
  }
  return out.join('\n');
}

function parseHlsAttr(line: string, name: string): string {
  const reQuoted = new RegExp(name + '="([^"]*)"', 'i');
  const mq = line.match(reQuoted);
  if (mq !== null && mq.length >= 2) {
    return mq[1].trim();
  }
  const reBare = new RegExp(name + '=([^,\\s]+)', 'i');
  const mb = line.match(reBare);
  if (mb !== null && mb.length >= 2) {
    return mb[1].trim();
  }
  return '';
}

function parseHlsPlaylist(text: string, baseUrl: string): ParsedMediaPlaylist {
  const lines = text.split(/\r?\n/);
  const variants: HlsVariant[] = [];
  const segments: HlsSegment[] = [];
  let isMaster = false;
  let pendingBandwidth = 0;
  let hasStreamInf = false;
  let mediaSequence = 0;
  let segOffset = 0;
  let pendingDuration = 0;
  let curKeyUri = '';
  let curKeyIvHex = '';

  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (trimmed.length === 0) {
      continue;
    }
    if (trimmed.startsWith('#EXT-X-STREAM-INF')) {
      isMaster = true;
      hasStreamInf = true;
      const bwStr = parseHlsAttr(trimmed, 'BANDWIDTH');
      const bw = parseInt(bwStr, 10);
      pendingBandwidth = isNaN(bw) ? 0 : bw;
      continue;
    }
    if (trimmed.startsWith('#EXT-X-MEDIA-SEQUENCE:')) {
      const val = parseInt(trimmed.slice('#EXT-X-MEDIA-SEQUENCE:'.length).trim(), 10);
      if (!isNaN(val) && val >= 0) {
        mediaSequence = val;
      }
      continue;
    }
    if (trimmed.startsWith('#EXT-X-KEY:')) {
      const method = parseHlsAttr(trimmed, 'METHOD').toUpperCase();
      if (method === 'NONE' || method.length === 0) {
        curKeyUri = '';
        curKeyIvHex = '';
      } else if (method === 'AES-128') {
        const uri = parseHlsAttr(trimmed, 'URI');
        curKeyUri = uri.length > 0 ? resolveHlsRelativeUrl(baseUrl, uri) : '';
        curKeyIvHex = parseHlsAttr(trimmed, 'IV');
      }
      continue;
    }
    if (trimmed.startsWith('#EXTINF:')) {
      const rawDur = trimmed.slice('#EXTINF:'.length).split(',')[0].trim();
      const dur = parseFloat(rawDur);
      pendingDuration = !isNaN(dur) && isFinite(dur) && dur > 0 ? dur : 4;
      continue;
    }
    if (trimmed.startsWith('#')) {
      continue;
    }
    const absUrl = resolveHlsRelativeUrl(baseUrl, trimmed);
    if (hasStreamInf) {
      hasStreamInf = false;
      if (isSafeUpstreamSegmentUrl(absUrl)) {
        variants.push({ bandwidth: pendingBandwidth, url: absUrl });
      }
      pendingBandwidth = 0;
      continue;
    }
    if (isSafeUpstreamSegmentUrl(absUrl)) {
      segments.push({
        url: absUrl,
        duration: pendingDuration > 0 ? pendingDuration : 4,
        seq: mediaSequence + segOffset,
        keyUri: curKeyUri,
        keyIvHex: curKeyIvHex,
      });
    }
    segOffset += 1;
    pendingDuration = 0;
  }

  return { isMaster: isMaster, variants: variants, segments: segments };
}

function buildHlsIvBytes(ivHex: string, seq: number): Uint8Array {
  const iv = new Uint8Array(16);
  const cleaned = ivHex.trim().toLowerCase().replace(/^0x/, '');
  if (cleaned.length > 0) {
    const padded = cleaned.length < 32 ? '0'.repeat(32 - cleaned.length) + cleaned : cleaned.slice(cleaned.length - 32);
    for (let i = 0; i < 16; i++) {
      const byteVal = parseInt(padded.slice(i * 2, i * 2 + 2), 16);
      iv[i] = isNaN(byteVal) ? 0 : byteVal;
    }
    return iv;
  }
  // RFC 8216: 未显式指定 IV 时，使用 128 位大端序 Media Sequence Number
  let n = seq >= 0 ? Math.floor(seq) : 0;
  for (let i = 15; i >= 8 && n > 0; i--) {
    iv[i] = n % 256;
    n = Math.floor(n / 256);
  }
  return iv;
}

async function decryptAes128Cbc(
  cipherBytes: Uint8Array,
  keyBytes: Uint8Array,
  ivBytes: Uint8Array
): Promise<Uint8Array> {
  const symKeyGen = cryptoFramework.createSymKeyGenerator('AES128');
  const symKey = await symKeyGen.convertKey({ data: keyBytes });
  const cipher = cryptoFramework.createCipher('AES128|CBC|PKCS7');
  const ivParams: cryptoFramework.IvParamsSpec = {
    algName: 'IvParamsSpec',
    iv: { data: ivBytes },
  };
  await cipher.init(cryptoFramework.CryptoMode.DECRYPT_MODE, symKey, ivParams);
  const result = await cipher.doFinal({ data: cipherBytes });
  return result.data;
}

/**
 * 剥离采集站伪装图片头（PNG/GIF/BMP）并按 188 字节对齐 MPEG-TS 包：
 * 扫描前 8KB 找到首个连续 0x47 同步字节位置，并裁齐尾部不足 188 字节的残片，防止拼流错位花屏。
 */
function extractAlignedTsBuffer(raw: Uint8Array): ArrayBuffer | null {
  const len = raw.byteLength;
  if (len < 188) {
    return null;
  }
  const scanLimit = Math.min(len - 188, 8192);
  let startOffset = -1;
  for (let i = 0; i <= scanLimit; i++) {
    if (raw[i] !== 0x47) {
      continue;
    }
    if (i + 376 < len) {
      if (raw[i + 188] === 0x47 && raw[i + 376] === 0x47) {
        startOffset = i;
        break;
      }
    } else if (i + 188 < len) {
      if (raw[i + 188] === 0x47) {
        startOffset = i;
        break;
      }
    } else {
      startOffset = i;
      break;
    }
  }
  if (startOffset < 0) {
    return null;
  }
  const usable = len - startOffset;
  const alignedLen = usable - (usable % 188);
  if (alignedLen < 188) {
    return null;
  }
  const baseStart = raw.byteOffset + startOffset;
  return raw.buffer.slice(baseStart, baseStart + alignedLen);
}

function toHeaderRecord(obj: Object): Record<string, Object> {
  if (typeof obj === 'string') {
    try {
      return JSON.parse(obj as string) as Record<string, Object>;
    } catch (e) {
      return {};
    }
  }
  return obj as Record<string, Object>;
}

function readHeader(headers: Record<string, Object>, name: string): string {
  const target = name.toLowerCase();
  const keys = Object.keys(headers);
  for (let i = 0; i < keys.length; i++) {
    if (keys[i].toLowerCase() === target) {
      const value = headers[keys[i]];
      if (typeof value === 'string') {
        return value as string;
      }
      if (typeof value === 'number') {
        return (value as number).toString();
      }
    }
  }
  return '';
}

export class LocalRelay {
  private server: socket.TCPSocketServer | null = null;
  private port: number = 0;
  private lanIp: string = '';
  private pathId: string = '';
  private relayPath: string = '';
  private hlsSegPath: string = '';
  private isHlsMode: boolean = false;
  private isHlsToTsMode: boolean = false;
  private startSeconds: number = 0;
  private cachedHlsSegments: HlsSegment[] | null = null;
  private hlsKeyCache: Map<string, Uint8Array> = new Map<string, Uint8Array>();
  private allowedHlsUrls: Set<string> = new Set<string>();
  private targetUrl: string = '';
  private contentType: string = '';
  private customHeaders: Record<string, string> = {};
  private probedMedia: ProbedRangeMedia | null = null;
  private connections: Map<number, socket.TCPSocketConnection> = new Map<number, socket.TCPSocketConnection>();
  private requests: Map<number, http.HttpRequest> = new Map<number, http.HttpRequest>();

  isActive(): boolean {
    return this.server !== null && this.port > 0;
  }

  getLocalUrl(ip: string): string {
    this.lanIp = ip;
    return 'http://' + ip + ':' + this.port + this.relayPath;
  }

  async start(
    url: string,
    contentType: string,
    headers?: Record<string, string>,
    startSeconds: number = 0
  ): Promise<void> {
    await this.stop();
    this.targetUrl = url;
    this.contentType = contentType;
    this.startSeconds = startSeconds > 0 ? Math.floor(startSeconds) : 0;
    this.cachedHlsSegments = null;
    this.hlsKeyCache.clear();
    this.probedMedia = null;
    this.customHeaders = {};
    if (headers !== undefined) {
      const keys = Object.keys(headers);
      for (let i = 0; i < keys.length; i++) {
        this.customHeaders[keys[i]] = headers[keys[i]];
      }
    }
    this.pathId = util.generateRandomUUID(true).replace(/-/g, '');
    const lowerCt = contentType.toLowerCase();
    const lowerUrlPath = url.toLowerCase().split('?')[0];
    // AirPlay 1 原生 HLS 中继（mpegurl）vs DLNA 手机本地 HLS→连续 TS 拼流（video/mpeg + .m3u8）
    this.isHlsMode = lowerCt.indexOf('mpegurl') >= 0;
    this.isHlsToTsMode = !this.isHlsMode && lowerUrlPath.endsWith('.m3u8');
    this.allowedHlsUrls.clear();
    if (this.isHlsMode) {
      this.relayPath = '/r/' + this.pathId + '/index.m3u8';
      this.hlsSegPath = '/r/' + this.pathId + '/s';
      this.allowedHlsUrls.add(url);
    } else {
      const ext = lowerCt.indexOf('matroska') >= 0
        ? '.mkv'
        : lowerCt.indexOf('mp4') >= 0
          ? '.mp4'
          : '.ts';
      this.relayPath = '/r/' + this.pathId + ext;
      this.hlsSegPath = '';
    }

    const server = socket.constructTCPSocketServerInstance();
    await server.listen({ address: '0.0.0.0', port: 0, family: 1 });
    // 文档要求先 listen 成功再注册 connect 回调
    server.on('connect', (connection: socket.TCPSocketConnection) => {
      this.handleConnection(connection);
    });
    const local = await server.getLocalAddress();
    const port = local.port;
    if (port === undefined || port <= 0) {
      await server.close();
      throw new Error('本地中转服务启动失败');
    }
    this.port = port;
    this.server = server;
  }

  async stop(): Promise<void> {
    const server = this.server;
    this.server = null;
    this.port = 0;
    this.lanIp = '';
    this.pathId = '';
    this.relayPath = '';
    this.hlsSegPath = '';
    this.isHlsMode = false;
    this.isHlsToTsMode = false;
    this.startSeconds = 0;
    this.cachedHlsSegments = null;
    this.hlsKeyCache.clear();
    this.allowedHlsUrls.clear();
    this.probedMedia = null;
    this.customHeaders = {};
    const reqs: http.HttpRequest[] = Array.from(this.requests.values());
    this.requests.clear();
    for (let i = 0; i < reqs.length; i++) {
      try {
        reqs[i].destroy();
      } catch (e) {
        // 忽略
      }
    }
    const conns: socket.TCPSocketConnection[] = Array.from(this.connections.values());
    this.connections.clear();
    for (let i = 0; i < conns.length; i++) {
      try {
        await conns[i].close();
      } catch (e) {
        // 忽略关闭错误
      }
    }
    if (server !== null) {
      try {
        await server.close();
      } catch (e) {
        // 忽略关闭错误
      }
    }
  }

  private handleConnection(conn: socket.TCPSocketConnection): void {
    this.connections.set(conn.clientId, conn);
    const decoder = util.TextDecoder.create('utf-8');
    let headerText = '';
    let headerParsed = false;
    let closed = false;
    let closing = false;
    let pendingBytes = 0;
    let sendChain: Promise<void> = Promise.resolve();
    let activeRequest: http.HttpRequest | null = null;

    const destroyRequest = (): void => {
      const req = activeRequest;
      activeRequest = null;
      if (req !== null) {
        try {
          req.destroy();
        } catch (e) {
          // 忽略
        }
      }
      this.requests.delete(conn.clientId);
    };

    const cleanup = (): void => {
      if (closed) {
        return;
      }
      closed = true;
      closing = true;
      destroyRequest();
      this.connections.delete(conn.clientId);
      try {
        conn.close().catch(() => {});
      } catch (e) {
        // 忽略
      }
    };

    const enqueue = (data: string | ArrayBuffer): boolean => {
      if (closed || closing) {
        return false;
      }
      const size = typeof data === 'string' ? (data as string).length : (data as ArrayBuffer).byteLength;
      if (pendingBytes + size > MAX_PENDING_BYTES) {
        // 电视消费过慢或已暂停：超过上限直接断开，避免内存无限增长
        hilog.warn(0x0000, 'LibreTV', 'Relay pendingBytes overflow (%d), closing', pendingBytes + size);
        cleanup();
        return false;
      }
      pendingBytes += size;
      sendChain = sendChain.then((): Promise<void> => {
        if (closed) {
          pendingBytes -= size;
          return Promise.resolve();
        }
        return conn.send({ data: data }).then((): void => {
          pendingBytes -= size;
        }).catch((): void => {
          pendingBytes -= size;
          cleanup();
        });
      });
      return true;
    };

    // 等待已排队的数据全部发完再关闭连接，避免响应头/尾部数据被提前丢弃
    const closeConnection = (): void => {
      if (closed || closing) {
        return;
      }
      closing = true;
      sendChain.then((): void => {
        closed = true;
        destroyRequest();
        conn.close().catch(() => {});
        this.connections.delete(conn.clientId);
      });
    };

    const writeHead = (
      status: string,
      contentType: string,
      contentRange: string,
      contentLength: string,
      acceptRanges: string
    ): void => {
      let head = 'HTTP/1.1 ' + status + '\r\n' +
        'Content-Type: ' + contentType + '\r\n';
      if (contentRange.length > 0) {
        head += 'Content-Range: ' + contentRange + '\r\n';
      }
      if (contentLength.length > 0) {
        head += 'Content-Length: ' + contentLength + '\r\n';
      }
      if (acceptRanges.length > 0) {
        head += 'Accept-Ranges: ' + acceptRanges + '\r\n';
      }
      head += 'transferMode.dlna.org: Streaming\r\n' +
        'Connection: close\r\n' +
        'Cache-Control: no-store\r\n' +
        '\r\n';
      enqueue(head);
    };

    const sendErrorResponse = (code: number): void => {
      let status = '502 Bad Gateway';
      if (code === 401) {
        status = '401 Unauthorized';
      } else if (code === 403) {
        status = '403 Forbidden';
      } else if (code === 404) {
        status = '404 Not Found';
      }
      const msg = 'Upstream error ' + code;
      const head = 'HTTP/1.1 ' + status + '\r\n' +
        'Content-Type: text/plain\r\n' +
        'Content-Length: ' + msg.length + '\r\n' +
        'Connection: close\r\n' +
        'Cache-Control: no-store\r\n' +
        '\r\n' + msg;
      enqueue(head);
    };

    const buildUpstreamHeaders = (range?: string): Record<string, string> => {
      const headers: Record<string, string> = {};
      let hasUa = false;
      const keys = Object.keys(this.customHeaders);
      for (let i = 0; i < keys.length; i++) {
        headers[keys[i]] = this.customHeaders[keys[i]];
        if (keys[i].toLowerCase() === 'user-agent') {
          hasUa = true;
        }
      }
      if (!hasUa) {
        headers['User-Agent'] = DEFAULT_UPSTREAM_UA;
      }
      if (range !== undefined && range.length > 0) {
        headers['Range'] = range;
      }
      return headers;
    };

    const sendDirect = (data: string | ArrayBuffer): Promise<boolean> => {
      if (closed || closing) {
        return Promise.resolve(false);
      }
      return conn.send({ data: data }).then((): boolean => {
        return !closed && !closing;
      }).catch((err: Object): boolean => {
        hilog.warn(0x0000, 'LibreTV', 'Relay conn.send failed: %{public}s', String(err));
        cleanup();
        return false;
      });
    };

    const sendBufferChunked = async (buf: ArrayBuffer): Promise<boolean> => {
      const total = buf.byteLength;
      if (total === 0) {
        return !closed && !closing;
      }
      if (total <= TCP_SEND_SLICE_BYTES) {
        return await sendDirect(buf);
      }
      let sent = 0;
      while (sent < total && !closed && !closing) {
        const end = Math.min(total, sent + TCP_SEND_SLICE_BYTES);
        const slice = buf.slice(sent, end);
        const ok = await sendDirect(slice);
        if (!ok) {
          return false;
        }
        sent = end;
      }
      return !closed && !closing;
    };

    const probeRangeMedia = async (): Promise<ProbedRangeMedia | null> => {
      if (this.probedMedia !== null) {
        return this.probedMedia;
      }
      const req = http.createHttp();
      activeRequest = req;
      this.requests.set(conn.clientId, req);
      try {
        const res = await req.request(this.targetUrl, {
          method: http.RequestMethod.GET,
          header: buildUpstreamHeaders('bytes=0-0'),
          expectDataType: http.HttpDataType.ARRAY_BUFFER,
          connectTimeout: 10000,
          readTimeout: 10000,
          usingCache: false,
        });
        const code: number = res.responseCode;
        if (code !== 206 && code !== 200) {
          return null;
        }
        const resHeaders = toHeaderRecord(res.header);
        const cr = readHeader(resHeaders, 'content-range');
        const cl = readHeader(resHeaders, 'content-length');
        const ct = readHeader(resHeaders, 'content-type');
        let total = parseTotalLengthFromContentRange(cr);
        if (total <= 0 && code === 200 && cl.length > 0) {
          const parsedCl = parseInt(cl, 10);
          if (!isNaN(parsedCl) && parsedCl > 0) {
            total = parsedCl;
          }
        }
        if (total <= 0) {
          return null;
        }
        const info: ProbedRangeMedia = {
          totalLength: total,
          contentType: ct.length > 0 && !ct.toLowerCase().startsWith('text/') ? ct : this.contentType,
        };
        this.probedMedia = info;
        return info;
      } catch (e) {
        return null;
      } finally {
        destroyRequest();
      }
    };

    /**
     * 网盘原画大文件按 2MB Range 分块拉取并逐块送给电视：
     * - 每次等待 conn.send 写完再拉下一块，具备真实 TCP 背压，彻底避免 4K 全速下载打爆 32MB 内存上限；
     * - 完美支持电视任意 Range 拖动进度，且 http.request 自动跟随完 302 重定向后再返回最终响应头。
     */
    const streamByRangeChunks = async (rangeHeader: string): Promise<boolean> => {
      const media = await probeRangeMedia();
      if (closed || closing) {
        return true;
      }
      if (media === null) {
        return false;
      }
      const parsedRange = parseClientByteRange(rangeHeader, media.totalLength);
      const totalSend = parsedRange.end - parsedRange.start + 1;
      const status = parsedRange.hasRange ? '206 Partial Content' : '200 OK';
      let head = 'HTTP/1.1 ' + status + '\r\n' +
        'Content-Type: ' + media.contentType + '\r\n' +
        'Content-Length: ' + totalSend.toString() + '\r\n' +
        'Accept-Ranges: bytes\r\n';
      if (parsedRange.hasRange) {
        head += 'Content-Range: bytes ' + parsedRange.start.toString() + '-' +
          parsedRange.end.toString() + '/' + media.totalLength.toString() + '\r\n';
      }
      head += 'transferMode.dlna.org: Streaming\r\n' +
        'Connection: close\r\n' +
        'Cache-Control: no-store\r\n\r\n';
      const headOk = await sendDirect(head);
      if (!headOk) {
        return true;
      }

      let offset = parsedRange.start;
      while (offset <= parsedRange.end && !closed && !closing) {
        const chunkEnd = Math.min(parsedRange.end, offset + RANGE_CHUNK_BYTES - 1);
        const rangeValue = 'bytes=' + offset.toString() + '-' + chunkEnd.toString();
        let chunkBuf: ArrayBuffer | null = null;
        for (let attempt = 0; attempt < 3 && !closed && !closing; attempt++) {
          const req = http.createHttp();
          activeRequest = req;
          this.requests.set(conn.clientId, req);
          let retryable = false;
          try {
            const res = await req.request(this.targetUrl, {
              method: http.RequestMethod.GET,
              header: buildUpstreamHeaders(rangeValue),
              expectDataType: http.HttpDataType.ARRAY_BUFFER,
              maxLimit: RANGE_MAX_LIMIT_BYTES,
              connectTimeout: 10000,
              readTimeout: 30000,
              usingCache: false,
            });
            const code: number = res.responseCode;
            if ((code === 206 || code === 200) && res.result instanceof ArrayBuffer) {
              chunkBuf = res.result as ArrayBuffer;
              break;
            }
            hilog.warn(
              0x0000,
              'LibreTV',
              'Relay range chunk failed code=%{public}d attempt=%{public}d range=%{public}s',
              code,
              attempt + 1,
              rangeValue
            );
            retryable = code >= 500 || code === 429;
          } catch (err) {
            hilog.warn(
              0x0000,
              'LibreTV',
              'Relay range chunk error attempt=%{public}d: %{public}s',
              attempt + 1,
              String(err)
            );
            retryable = true;
          } finally {
            destroyRequest();
          }
          if (!retryable || attempt >= 2) {
            break;
          }
          await sleep(attempt === 0 ? 300 : 700);
        }
        if (chunkBuf === null || chunkBuf.byteLength === 0) {
          break;
        }
        const ok = await sendBufferChunked(chunkBuf);
        if (!ok) {
          return true;
        }
        offset += chunkBuf.byteLength;
      }
      closeConnection();
      return true;
    };

    const startStreaming = (range: string): void => {
      const request = http.createHttp();
      activeRequest = request;
      this.requests.set(conn.clientId, request);

      let headersReceived = false;
      let streamingAllowed = false;
      let waitingErrorCode = false;
      let headersWritten = false;
      let upstream: RelayUpstreamHeaders = {
        contentType: '',
        contentRange: '',
        contentLength: '',
        acceptRanges: '',
      };
      const pendingChunks: ArrayBuffer[] = [];
      let pendingChunkBytes = 0;

      const writeResponseHeadOnce = (): void => {
        if (headersWritten) {
          return;
        }
        headersWritten = true;
        const cr = upstream.contentRange;
        const status = cr.length > 0 ? '206 Partial Content' : '200 OK';
        const ct = upstream.contentType.length > 0 ? upstream.contentType : this.contentType;
        let ar = upstream.acceptRanges;
        if (cr.length > 0 && ar.length === 0) {
          ar = 'bytes';
        }
        hilog.info(
          0x0000,
          'LibreTV',
          'Relay writeHead status=%{public}s ct=%{public}s cl=%{public}s',
          status,
          ct,
          upstream.contentLength
        );
        writeHead(status, ct, cr, upstream.contentLength, ar);
      };

      const isLikelyErrorContentType = (ct: string): boolean => {
        const lower = ct.trim().toLowerCase();
        return lower.startsWith('application/json') || lower.startsWith('text/');
      };

      // 注意：HarmonyOS 的 requestInStream() Promise 只在整条流传输完成后才 resolve，
      // 不能等它 resolve 再向电视写响应头（否则长视频永远写不出响应头，缓冲满即断流）。
      // 因此在 headersReceive 收到上游最终响应头后立即判断是否为媒体流并开始边拉边转；
      // 3xx 重定向的中间响应头必须跳过，避免把 302 的 text/html 误判为错误。
      request.on('headersReceive', (obj: Object) => {
        if (closed || closing || headersReceived) {
          return;
        }
        const headers = toHeaderRecord(obj);
        const statusHeader = readHeader(headers, ':status');
        const statusNum = statusHeader.length > 0 ? parseInt(statusHeader, 10) : 0;
        const locationHeader = readHeader(headers, 'location');
        if ((statusNum >= 300 && statusNum < 400) || (statusNum === 0 && locationHeader.length > 0)) {
          return;
        }
        headersReceived = true;
        const ct = readHeader(headers, 'content-type');
        upstream = {
          contentType: ct,
          contentRange: readHeader(headers, 'content-range'),
          contentLength: readHeader(headers, 'content-length'),
          acceptRanges: readHeader(headers, 'accept-ranges'),
        };
        if ((statusNum >= 400) || isLikelyErrorContentType(ct)) {
          hilog.warn(
            0x0000,
            'LibreTV',
            'Relay upstream non-media response status=%{public}s ct=%{public}s',
            statusHeader,
            ct
          );
          waitingErrorCode = true;
          pendingChunks.length = 0;
          pendingChunkBytes = 0;
          return;
        }
        streamingAllowed = true;
        writeResponseHeadOnce();
        for (let i = 0; i < pendingChunks.length; i++) {
          if (!enqueue(pendingChunks[i])) {
            break;
          }
        }
        pendingChunks.length = 0;
        pendingChunkBytes = 0;
      });

      request.on('dataReceive', (chunk: ArrayBuffer) => {
        if (closed || closing || waitingErrorCode) {
          return;
        }
        if (!headersReceived) {
          pendingChunks.push(chunk);
          pendingChunkBytes += chunk.byteLength;
          if (pendingChunkBytes > MAX_PRE_RESPONSE_BYTES) {
            cleanup();
          }
          return;
        }
        if (!streamingAllowed) {
          return;
        }
        writeResponseHeadOnce();
        enqueue(chunk);
      });

      request.on('dataEnd', () => {
        if (closed || closing || waitingErrorCode) {
          return;
        }
        if (streamingAllowed) {
          closeConnection();
        }
      });

      const headers: Record<string, string> = {};
      const customKeys = Object.keys(this.customHeaders);
      for (let i = 0; i < customKeys.length; i++) {
        headers[customKeys[i]] = this.customHeaders[customKeys[i]];
      }
      if (range.length > 0) {
        headers['Range'] = range;
      }
      const options: http.HttpRequestOptions = {
        method: http.RequestMethod.GET,
        header: headers,
        expectDataType: http.HttpDataType.ARRAY_BUFFER,
        connectTimeout: 10000,
        readTimeout: 0,
        usingCache: false,
      };

      request.requestInStream(this.targetUrl, options).then((code: number) => {
        if (closed || closing) {
          return;
        }
        if (!headersWritten) {
          if (code < 200 || code >= 400) {
            hilog.warn(0x0000, 'LibreTV', 'Relay upstream error code=%{public}d', code);
            sendErrorResponse(code);
          } else {
            writeResponseHeadOnce();
            for (let i = 0; i < pendingChunks.length; i++) {
              if (!enqueue(pendingChunks[i])) {
                break;
              }
            }
          }
          pendingChunks.length = 0;
          pendingChunkBytes = 0;
          destroyRequest();
          closeConnection();
        } else {
          destroyRequest();
          closeConnection();
        }
      }).catch((err: Object) => {
        hilog.warn(0x0000, 'LibreTV', 'Relay requestInStream failed: %{public}s', String(err));
        if (closed || closing) {
          return;
        }
        if (!headersWritten) {
          sendErrorResponse(502);
        }
        destroyRequest();
        closeConnection();
      });
    };

    const respondHead = async (): Promise<void> => {
      if (closed || closing) {
        return;
      }
      if (this.contentType === 'video/mpeg') {
        writeHead('200 OK', this.contentType, '', '', '');
        closeConnection();
        return;
      }
      // MP4 等直链：向上游发 HEAD 拿到 Content-Length / Accept-Ranges
      const request = http.createHttp();
      activeRequest = request;
      this.requests.set(conn.clientId, request);
      try {
        const headHeaders: Record<string, string> = {};
        const headKeys = Object.keys(this.customHeaders);
        for (let i = 0; i < headKeys.length; i++) {
          headHeaders[headKeys[i]] = this.customHeaders[headKeys[i]];
        }
        const res = await request.request(this.targetUrl, {
          method: http.RequestMethod.HEAD,
          header: headHeaders,
          connectTimeout: 8000,
          readTimeout: 8000,
          usingCache: false,
        });
        const code: number = res.responseCode;
        if (!closed && !closing) {
          if (code >= 200 && code < 400) {
            const headers = toHeaderRecord(res.header);
            const ct = readHeader(headers, 'content-type');
            const cl = readHeader(headers, 'content-length');
            const ar = readHeader(headers, 'accept-ranges');
            writeHead('200 OK', ct.length > 0 ? ct : this.contentType, '', cl, ar);
          } else {
            writeHead('502 Bad Gateway', 'text/plain', '', '', '');
          }
        }
      } catch (e) {
        if (!closed && !closing) {
          writeHead('502 Bad Gateway', 'text/plain', '', '', '');
        }
      } finally {
        destroyRequest();
      }
      closeConnection();
    };

    /**
     * 本地 HLS 中继（0 云流量）：
     * - 拉取夸克等网盘 m3u8 清单（附带 Cookie/UA/Referer），把分片与密钥 URI 改写为本机局域网地址；
     * - 电视回连拉取 TS/fMP4 分片时校验白名单并附带请求头与 Range 透传。
     */
    const handleHlsProxyRequest = async (req: RelayHttpRequest): Promise<void> => {
      let target = '';
      if (req.path === this.relayPath) {
        target = this.targetUrl;
      } else if (this.hlsSegPath.length > 0 && req.path === this.hlsSegPath) {
        const candidate = getQueryParam(req.query, 'u');
        if (candidate.length > 0 && this.allowedHlsUrls.has(candidate)) {
          target = candidate;
        }
      }
      if (target.length === 0) {
        writeHead('404 Not Found', 'text/plain', '', '', '');
        closeConnection();
        return;
      }

      let lastCode = 502;
      let res: http.HttpResponse | null = null;
      for (let attempt = 0; attempt < 3 && !closed && !closing; attempt++) {
        const httpReq = http.createHttp();
        activeRequest = httpReq;
        this.requests.set(conn.clientId, httpReq);
        let retryable = false;
        try {
          const candidateRes = await httpReq.request(target, {
            method: req.method === 'HEAD' ? http.RequestMethod.HEAD : http.RequestMethod.GET,
            header: buildUpstreamHeaders(req.range),
            expectDataType: http.HttpDataType.ARRAY_BUFFER,
            maxLimit: HLS_MAX_LIMIT_BYTES,
            connectTimeout: 10000,
            readTimeout: 25000,
            usingCache: false,
          });
          if (closed || closing) {
            return;
          }
          const code: number = candidateRes.responseCode;
          if (code >= 200 && code < 400) {
            res = candidateRes;
            break;
          }
          lastCode = code;
          hilog.warn(0x0000, 'LibreTV', 'Relay HLS upstream code=%{public}d attempt=%{public}d', code, attempt + 1);
          retryable = code >= 500 || code === 429;
        } catch (err) {
          hilog.warn(0x0000, 'LibreTV', 'Relay HLS proxy error attempt=%{public}d: %{public}s', attempt + 1, String(err));
          lastCode = 502;
          retryable = true;
        } finally {
          destroyRequest();
        }
        if (!retryable || attempt >= 2) {
          break;
        }
        await sleep(attempt === 0 ? 300 : 700);
      }

      if (closed || closing) {
        return;
      }
      if (res === null) {
        sendErrorResponse(lastCode);
        closeConnection();
        return;
      }

      try {
        const code: number = res.responseCode;
        const resHeaders = toHeaderRecord(res.header);
        const ct = readHeader(resHeaders, 'content-type');
        const cr = readHeader(resHeaders, 'content-range');
        const ar = readHeader(resHeaders, 'accept-ranges');
        const cl = readHeader(resHeaders, 'content-length');

        if (req.method === 'HEAD') {
          const headCt = ct.length > 0 ? ct : (target.toLowerCase().indexOf('.m3u8') >= 0 ? 'application/vnd.apple.mpegurl' : 'video/mp2t');
          writeHead('200 OK', headCt, cr, cl, ar);
          closeConnection();
          return;
        }

        const rawBuf = res.result instanceof ArrayBuffer ? (res.result as ArrayBuffer) : new ArrayBuffer(0);
        const isPlaylistByHint = target.toLowerCase().indexOf('.m3u8') >= 0 || ct.toLowerCase().indexOf('mpegurl') >= 0;
        let isPlaylist = isPlaylistByHint;
        let playlistText = '';
        if (isPlaylistByHint) {
          playlistText = decoder.decodeToString(new Uint8Array(rawBuf));
        } else if (rawBuf.byteLength > 0 && rawBuf.byteLength <= 2 * 1024 * 1024) {
          const prefixBytes = new Uint8Array(rawBuf, 0, Math.min(32, rawBuf.byteLength));
          const prefix = decoder.decodeToString(prefixBytes).trim();
          if (prefix.startsWith('#EXTM3U')) {
            isPlaylist = true;
            playlistText = decoder.decodeToString(new Uint8Array(rawBuf));
          }
        }

        if (isPlaylist) {
          const hostPart = req.host.length > 0
            ? req.host
            : (this.lanIp.length > 0 ? this.lanIp + ':' + this.port.toString() : '127.0.0.1:' + this.port.toString());
          const segBaseUrl = 'http://' + hostPart + this.hlsSegPath;
          const rewritten = rewriteHlsPlaylist(playlistText, target, segBaseUrl, this.allowedHlsUrls);
          const encoder = new util.TextEncoder();
          const encoded = encoder.encodeInto(rewritten);
          const bodyBuf = encoded.buffer.slice(encoded.byteOffset, encoded.byteOffset + encoded.byteLength);
          const head = 'HTTP/1.1 200 OK\r\n' +
            'Content-Type: application/vnd.apple.mpegurl\r\n' +
            'Content-Length: ' + bodyBuf.byteLength.toString() + '\r\n' +
            'Connection: close\r\n' +
            'Cache-Control: no-store\r\n\r\n';
          const ok = await sendDirect(head);
          if (ok) {
            await sendBufferChunked(bodyBuf);
          }
          closeConnection();
          return;
        }

        const status = code === 206 || cr.length > 0 ? '206 Partial Content' : '200 OK';
        const segCt = ct.length > 0 ? ct : 'video/mp2t';
        let head = 'HTTP/1.1 ' + status + '\r\n' +
          'Content-Type: ' + segCt + '\r\n' +
          'Content-Length: ' + rawBuf.byteLength.toString() + '\r\n';
        if (cr.length > 0) {
          head += 'Content-Range: ' + cr + '\r\n';
        }
        if (ar.length > 0 || cr.length > 0) {
          head += 'Accept-Ranges: ' + (ar.length > 0 ? ar : 'bytes') + '\r\n';
        }
        head += 'Connection: close\r\n' +
          'Cache-Control: no-store\r\n\r\n';
        const ok = await sendDirect(head);
        if (ok && rawBuf.byteLength > 0) {
          await sendBufferChunked(rawBuf);
        }
        closeConnection();
      } catch (err) {
        hilog.warn(0x0000, 'LibreTV', 'Relay HLS send error: %{public}s', String(err));
        if (!closed && !closing) {
          sendErrorResponse(502);
          closeConnection();
        }
      }
    };

    conn.on('message', (info: socket.SocketMessageInfo) => {
      if (headerParsed || closed) {
        return;
      }
      headerText += decoder.decodeToString(new Uint8Array(info.message));
      if (headerText.length > 16384) {
        cleanup();
        return;
      }
      if (!headerText.includes('\r\n\r\n')) {
        return;
      }
      headerParsed = true;
      const req = parseRelayRequest(headerText);
      hilog.info(0x0000, 'LibreTV', 'Relay TV request %{public}s %{private}s range=%{public}s', req.method, req.path, req.range);
      if (this.isHlsMode) {
        handleHlsProxyRequest(req).catch((): void => {
          if (!closed && !closing) {
            sendErrorResponse(502);
            closeConnection();
          }
        });
        return;
      }
      if (req.path !== this.relayPath) {
        writeHead('404 Not Found', 'text/plain', '', '', '');
        closeConnection();
        return;
      }
      // 部分 DLNA 电视会先发 HEAD 探测媒体类型
      if (req.method === 'HEAD') {
        respondHead().catch((): void => {
          if (!closed && !closing) {
            writeHead('502 Bad Gateway', 'text/plain', '', '', '');
            closeConnection();
          }
        });
        return;
      }
      // 采集站公网 HLS 点播：手机端本地直拉国内 CDN 分片（支持嵌套清单/AES-128/伪装图片头剥离 + 1 片预取 + TCP 背压）
      // 拼成连续 MPEG-TS 喂给 DLNA 电视，彻底绕过海外云服务器带宽瓶颈
      if (this.isHlsToTsMode) {
        const fetchBytesWithRetry = async (target: string, maxLimit: number, readTimeoutMs: number): Promise<Uint8Array | null> => {
          for (let attempt = 0; attempt < 3 && !closed && !closing; attempt++) {
            const reqObj = http.createHttp();
            activeRequest = reqObj;
            this.requests.set(conn.clientId, reqObj);
            let retryable = false;
            try {
              const res = await reqObj.request(target, {
                method: http.RequestMethod.GET,
                header: buildUpstreamHeaders(),
                expectDataType: http.HttpDataType.ARRAY_BUFFER,
                maxLimit: maxLimit,
                connectTimeout: 10000,
                readTimeout: readTimeoutMs,
                usingCache: false,
              });
              if (closed || closing) {
                return null;
              }
              const code: number = res.responseCode;
              if (code >= 200 && code < 300 && res.result instanceof ArrayBuffer) {
                return new Uint8Array(res.result as ArrayBuffer);
              }
              retryable = code >= 500 || code === 429;
            } catch (e) {
              retryable = true;
            } finally {
              destroyRequest();
            }
            if (!retryable || attempt >= 2) {
              break;
            }
            await sleep(attempt === 0 ? 300 : 700);
          }
          return null;
        };

        const loadMediaSegments = async (): Promise<HlsSegment[]> => {
          if (this.cachedHlsSegments !== null && this.cachedHlsSegments.length > 0) {
            return this.cachedHlsSegments;
          }
          let curUrl = this.targetUrl;
          for (let hop = 0; hop < 3 && !closed && !closing; hop++) {
            const raw = await fetchBytesWithRetry(curUrl, RANGE_MAX_LIMIT_BYTES, 15000);
            if (raw === null || raw.byteLength === 0) {
              return [];
            }
            const text = decoder.decodeToString(raw);
            const parsed = parseHlsPlaylist(text, curUrl);
            if (parsed.isMaster && parsed.variants.length > 0) {
              let best = parsed.variants[0];
              for (let i = 1; i < parsed.variants.length; i++) {
                if (parsed.variants[i].bandwidth > best.bandwidth) {
                  best = parsed.variants[i];
                }
              }
              curUrl = best.url;
              continue;
            }
            if (parsed.segments.length > 0) {
              this.cachedHlsSegments = parsed.segments;
              return parsed.segments;
            }
            return [];
          }
          return [];
        };

        const fetchSegmentTs = async (seg: HlsSegment): Promise<ArrayBuffer | null> => {
          let bytes = await fetchBytesWithRetry(seg.url, HLS_MAX_LIMIT_BYTES, 20000);
          if (bytes === null || bytes.byteLength === 0 || closed || closing) {
            return null;
          }
          if (seg.keyUri.length > 0) {
            let keyBytes = this.hlsKeyCache.get(seg.keyUri);
            if (keyBytes === undefined) {
              const fetchedKey = await fetchBytesWithRetry(seg.keyUri, 4096, 10000);
              if (fetchedKey === null || fetchedKey.byteLength !== 16) {
                return null;
              }
              keyBytes = fetchedKey;
              this.hlsKeyCache.set(seg.keyUri, keyBytes);
            }
            try {
              const ivBytes = buildHlsIvBytes(seg.keyIvHex, seg.seq);
              bytes = await decryptAes128Cbc(bytes, keyBytes, ivBytes);
            } catch (e) {
              hilog.warn(0x0000, 'LibreTV', 'Relay HLS AES-128 decrypt failed: %{public}s', String(e));
              return null;
            }
          }
          return extractAlignedTsBuffer(bytes);
        };

        const runHlsToTs = async (): Promise<void> => {
          const segments = await loadMediaSegments();
          if (closed || closing) {
            return;
          }
          if (segments.length === 0) {
            hilog.warn(0x0000, 'LibreTV', 'Relay HLS->TS empty playlist');
            sendErrorResponse(502);
            closeConnection();
            return;
          }
          let startIdx = 0;
          if (this.startSeconds > 0) {
            let acc = 0;
            for (let i = 0; i < segments.length; i++) {
              if (acc + segments[i].duration > this.startSeconds) {
                startIdx = i;
                break;
              }
              acc += segments[i].duration;
              startIdx = i;
            }
          }
          const head = 'HTTP/1.1 200 OK\r\n' +
            'Content-Type: video/mpeg\r\n' +
            'transferMode.dlna.org: Streaming\r\n' +
            'Connection: close\r\n' +
            'Cache-Control: no-store\r\n\r\n';
          const headOk = await sendDirect(head);
          if (!headOk) {
            return;
          }
          hilog.info(
            0x0000,
            'LibreTV',
            'Relay HLS->TS streaming segs=%{public}d startIdx=%{public}d startSec=%{public}d',
            segments.length,
            startIdx,
            this.startSeconds
          );
          let nextTask: Promise<ArrayBuffer | null> = fetchSegmentTs(segments[startIdx]);
          for (let i = startIdx; i < segments.length && !closed && !closing; i++) {
            const curBuf = await nextTask;
            if (closed || closing) {
              break;
            }
            if (i + 1 < segments.length) {
              nextTask = fetchSegmentTs(segments[i + 1]);
            }
            if (curBuf === null || curBuf.byteLength === 0) {
              continue;
            }
            const ok = await sendBufferChunked(curBuf);
            if (!ok) {
              return;
            }
          }
          closeConnection();
        };

        runHlsToTs().catch((err: Object): void => {
          hilog.warn(0x0000, 'LibreTV', 'Relay HLS->TS error: %{public}s', String(err));
          if (!closed && !closing) {
            sendErrorResponse(502);
            closeConnection();
          }
        });
        return;
      }
      // 携带自定义请求头的网盘原画直链优先走 2MB 分块 Range 拉取（真实背压，防全速下载打爆缓冲）；
      // 无总长度或非 Range 源再回退 requestInStream 流式转发
      if (Object.keys(this.customHeaders).length > 0 && this.contentType !== 'video/mpeg') {
        streamByRangeChunks(req.range).then((handled: boolean): void => {
          if (!handled && !closed && !closing) {
            startStreaming(req.range);
          }
        }).catch((): void => {
          if (!closed && !closing) {
            startStreaming(req.range);
          }
        });
        return;
      }
      startStreaming(req.range);
    });

    conn.on('close', () => {
      closed = true;
      closing = true;
      destroyRequest();
      this.connections.delete(conn.clientId);
    });

    conn.on('error', () => {
      closed = true;
      closing = true;
      destroyRequest();
      this.connections.delete(conn.clientId);
      try {
        conn.close().catch(() => {});
      } catch (e) {
        // 忽略
      }
    });
  }
}
