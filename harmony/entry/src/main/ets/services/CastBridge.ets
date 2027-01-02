import { webview } from '@kit.ArkWeb';
import { url as arkUrl } from '@kit.ArkTS';
import {
  BridgeError,
  BridgeRequest,
  CastDevice,
  CastDeviceSummary,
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

/** 页面/Ability 销毁时释放 Bridge 持有引用并停止投屏 */
export function disposeCastBridge(): void {
  const controller = castController;
  castController = null;
  webController = null;
  themeListener = null;
  if (controller !== null) {
    controller.stop().catch(() => {});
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
    if (deviceId.length === 0 || url.length === 0) {
      throw new Error('缺少投屏参数');
    }
    // 仅允许云端签名投屏地址或可信网盘 CDN（夸克/UC/115），防止网页通过 Bridge 推送任意内网地址
    const isHttp = url.startsWith('http://') || url.startsWith('https://');
    const isCloudCast = url.indexOf('/api/cast/stream?') >= 0;
    const isAllowedPanCdn = isAllowedPanCastUrl(url);
    if (!isHttp || (!isCloudCast && !isAllowedPanCdn)) {
      throw new Error('无效的投屏地址');
    }
    const usedMode = await controller.play(
      deviceId, url, title, contentType, protocolInfo, mode, headers
    );
    const result: PlayResult = { mode: usedMode };
    return JSON.stringify(result);
  }

  if (req.method === 'stop') {
    await controller.stop();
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
