import { webview } from '@kit.ArkWeb';
import { url as arkUrl } from '@kit.ArkTS';
import {
  BridgeError,
  BridgeRequest,
  CastDevice,
  CastDeviceSummary,
  CastHealth,
  DiscoverResult,
  PlayResult,
} from '../model/CastTypes';
import { CastController } from './CastController';
import { errorMessage } from './NetUtils';

/**
 * 注入到网页的 window.libretvCast JS Bridge。
 *
 * 协议：
 *   JS → 原生：window.libretvCast.request(JSON.stringify({ id, method, params }))
 *   原生 → JS：window.__libretvCastResponse(id, ok, payloadJson)
 *
 * 注意：传给 javaScriptProxy 的对象只声明方法（request），不声明实例属性；
 * 控制器与 WebviewController 放在模块级变量里，避免 this 绑定差异。
 */

let castController: CastController | null = null;
let webController: webview.WebviewController | null = null;
let themeListener: ((isDark: boolean) => void) | null = null;

export function initCastBridge(
  controller: CastController,
  web: webview.WebviewController
): void {
  castController = controller;
  webController = web;
}

export function setThemeListener(listener: ((isDark: boolean) => void) | null): void {
  themeListener = listener;
}

/** Ability 切入后台时通知投屏控制器记录状态 */
export function notifyCastAppBackground(): void {
  const controller = castController;
  if (controller !== null) {
    controller.onAppBackground();
  }
}

/** Ability 回到前台时通知投屏控制器核对后台任务、局域网 IP 与电视状态 */
export function notifyCastAppForeground(): void {
  const controller = castController;
  if (controller !== null) {
    controller.onAppForeground().catch(() => {});
  }
}

/** 页面/Ability 销毁时释放 Bridge 持有引用、停止投屏并成对解绑后台监听 */
export function disposeCastBridge(): void {
  const controller = castController;
  castController = null;
  webController = null;
  themeListener = null;
  if (controller !== null) {
    controller.dispose().catch(() => {});
  }
}

function isPrivateOrReservedHost(rawHost: string): boolean {
  let host = rawHost.toLowerCase();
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
    return true;
  }
  if (host.indexOf(':') >= 0) {
    // 拦截 IPv6 环回、链路本地与私网 ULA（fc/fd/fe80..febf）
    return host === '::' ||
      host.startsWith('fc') ||
      host.startsWith('fd') ||
      host.startsWith('fe8') ||
      host.startsWith('fe9') ||
      host.startsWith('fea') ||
      host.startsWith('feb') ||
      host.startsWith('::ffff:127.') ||
      host.startsWith('::ffff:10.') ||
      host.startsWith('::ffff:192.168.');
  }
  const v4 = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (v4 !== null) {
    const a = parseInt(v4[1], 10);
    const b = parseInt(v4[2], 10);
    if (a === 0 || a === 10 || a === 127 || a >= 224) {
      return true;
    }
    if (a === 169 && b === 254) {
      return true;
    }
    if (a === 172 && b >= 16 && b <= 31) {
      return true;
    }
    if (a === 192 && b === 168) {
      return true;
    }
    if (a === 100 && b >= 64 && b <= 127) {
      return true;
    }
  }
  return false;
}

function isSafePublicHlsUrl(rawUrl: string): boolean {
  try {
    const parsed = arkUrl.URL.parseURL(rawUrl);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return false;
    }
    if (isPrivateOrReservedHost(parsed.hostname)) {
      return false;
    }
    return parsed.pathname.toLowerCase().endsWith('.m3u8');
  } catch (e) {
    return false;
  }
}

function isAllowedPanCastUrl(rawUrl: string): boolean {
  try {
    const parsed = arkUrl.URL.parseURL(rawUrl);
    if (parsed.protocol !== 'https:') {
      return false;
    }
    const host = parsed.hostname.toLowerCase();
    return host.endsWith('.quark.cn') ||
      host.endsWith('.uc.cn') ||
      host.endsWith('.ucweb.com') ||
      host.endsWith('.115.com') ||
      host.endsWith('.115cdn.net') ||
      host.endsWith('.115cdn.com');
  } catch (e) {
    return false;
  }
}

function respond(id: string, ok: boolean, payload: string): void {
  const web = webController;
  if (web === null) {
    return;
  }
  const script = 'window.__libretvCastResponse && window.__libretvCastResponse(' +
    JSON.stringify(id) + ', ' + (ok ? 'true' : 'false') + ', ' + JSON.stringify(payload) + ');';
  try {
    web.runJavaScript(script).catch(() => {});
  } catch (e) {
    // 页面已关闭/控制器未绑定，忽略回传失败
  }
}

async function execute(req: BridgeRequest): Promise<string> {
  const controller = castController;
  if (controller === null) {
    throw new Error('投屏桥未初始化');
  }

  if (req.method === 'discover') {
    const list: CastDevice[] = await controller.discover();
    const summaries: CastDeviceSummary[] = [];
    for (let i = 0; i < list.length; i++) {
      const summary: CastDeviceSummary = {
        id: list[i].id,
        name: list[i].name,
        supportsVolume: list[i].renderingControlUrl.length > 0,
        supportsAirplay: list[i].airplayUrl.length > 0,
      };
      summaries.push(summary);
    }
    const result: DiscoverResult = { devices: summaries };
    return JSON.stringify(result);
  }

  if (req.method === 'play') {
    const params = req.params;
    if (params === undefined) {
      throw new Error('缺少投屏参数');
    }
    const deviceId = params.deviceId !== undefined ? params.deviceId : '';
    const url = params.url !== undefined ? params.url : '';
    const title = params.title !== undefined ? params.title : 'LibreTV';
    const contentType = params.contentType !== undefined ? params.contentType : 'video/mpeg';
    const protocolInfo = params.protocolInfo !== undefined
      ? params.protocolInfo
      : 'http-get:*:video/mpeg:*';
    const mode = params.mode !== undefined ? params.mode : 'auto';
    const headers = params.headers;
    const startSeconds = params.seconds !== undefined && params.seconds > 0
      ? Math.floor(params.seconds)
      : 0;
    if (deviceId.length === 0 || url.length === 0) {
      throw new Error('缺少投屏参数');
    }
    // 仅允许云端签名投屏地址、可信网盘 CDN（夸克/UC/115）或公网 HLS (.m3u8)，防止网页通过 Bridge 探测内网
    const isHttp = url.startsWith('http://') || url.startsWith('https://');
    const isCloudCast = url.indexOf('/api/cast/stream?') >= 0;
    const isAllowedPanCdn = isAllowedPanCastUrl(url);
    const isPublicHls = isSafePublicHlsUrl(url);
    if (!isHttp || (!isCloudCast && !isAllowedPanCdn && !isPublicHls)) {
      throw new Error('无效的投屏地址');
    }
    const playResult: PlayResult = await controller.play(
      deviceId, url, title, contentType, protocolInfo, mode, headers, startSeconds
    );
    return JSON.stringify(playResult);
  }

  if (req.method === 'getCastHealth') {
    const sessionId = req.params !== undefined && req.params.sessionId !== undefined
      ? req.params.sessionId
      : '';
    const health: CastHealth = controller.getCastHealth(sessionId);
    return JSON.stringify(health);
  }

  if (req.method === 'stop') {
    const sessionId = req.params !== undefined && req.params.sessionId !== undefined
      ? req.params.sessionId
      : undefined;
    await controller.stop(sessionId);
    return '{}';
  }

  if (req.method === 'getPosition') {
    const position = await controller.getPosition();
    return JSON.stringify(position);
  }

  if (req.method === 'pause') {
    await controller.pause();
    return '{}';
  }

  if (req.method === 'resume') {
    await controller.resume();
    return '{}';
  }

  if (req.method === 'seek') {
    const seconds = req.params !== undefined && req.params.seconds !== undefined ? req.params.seconds : 0;
    await controller.seek(seconds);
    return '{}';
  }

  if (req.method === 'getVolume') {
    const vol = await controller.getVolume();
    return JSON.stringify(vol);
  }

  if (req.method === 'setVolume') {
    const volume = req.params !== undefined && req.params.volume !== undefined ? req.params.volume : 0;
    await controller.setVolume(volume);
    return '{}';
  }

  if (req.method === 'setMute') {
    const muted = req.params !== undefined && req.params.muted !== undefined ? req.params.muted : false;
    await controller.setMute(muted);
    return '{}';
  }

  if (req.method === 'setTheme') {
    const theme = req.params !== undefined && req.params.theme !== undefined ? req.params.theme : 'dark';
    if (themeListener !== null) {
      themeListener(theme !== 'light');
    }
    return '{}';
  }

  throw new Error('不支持的投屏操作：' + req.method);
}

function handleRequest(payload: string): void {
  let parsed: BridgeRequest | null = null;
  try {
    parsed = JSON.parse(payload) as BridgeRequest;
  } catch (e) {
    return;
  }
  if (parsed === null) {
    return;
  }
  const req: BridgeRequest = parsed;
  if (typeof req.id !== 'string' || typeof req.method !== 'string') {
    return;
  }
  execute(req).then((resultJson: string) => {
    respond(req.id, true, resultJson);
  }).catch((err: Object) => {
    const errorResult: BridgeError = { error: errorMessage(err) };
    respond(req.id, false, JSON.stringify(errorResult));
  });
}

export class CastBridge {
  /** 供 javaScriptProxy 注册的同步入口（对象上只声明这一个方法） */
  request(payload: string): void {
    handleRequest(payload);
  }
}
