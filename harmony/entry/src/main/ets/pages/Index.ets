import { webview } from '@kit.ArkWeb';
import { common, Want } from '@kit.AbilityKit';
import { preferences } from '@kit.ArkData';
import { CastBridge, disposeCastBridge, initCastBridge } from '../services/CastBridge';
import { CastController } from '../services/CastController';

@Entry
@Component
struct Index {
  @State serverUrl: string = '';
  @State inputUrl: string = '';
  @State errorMsg: string = '';
  @State ready: boolean = false;
  private controller: webview.WebviewController = new webview.WebviewController();
  private castController: CastController = new CastController();
  private bridge: CastBridge = new CastBridge();
  /** 每次冷启动附带时间戳参数加载首页，绕过反代/CDN 对 Next.js 静态首页的长缓存 */
  private launchToken: number = Date.now();

  private abilityContext(): common.UIAbilityContext {
    return this.getUIContext().getHostContext() as common.UIAbilityContext;
  }

  aboutToAppear(): void {
    const ctx = this.abilityContext();
    this.castController.setContext(ctx);
    initCastBridge(this.castController, this.controller);
    this.loadSettings(ctx);
  }

  aboutToDisappear(): void {
    disposeCastBridge();
  }

  onBackPress(): boolean {
    if (this.serverUrl.length === 0) {
      return false;
    }
    try {
      if (this.controller.accessBackward()) {
        this.controller.backward();
        return true;
      }
    } catch (e) {
      // Web 组件尚未绑定控制器时忽略，按默认返回键退出
    }
    return false;
  }

  private async loadSettings(ctx: common.UIAbilityContext): Promise<void> {
    try {
      const prefs = await preferences.getPreferences(ctx, 'libretv');
      const saved = await prefs.get('serverUrl', '');
      if (typeof saved === 'string' && saved.length > 0) {
        this.serverUrl = saved as string;
        this.inputUrl = saved as string;
      }
    } catch (e) {
      // 首次启动或读取失败，停留在设置页
    }
    this.ready = true;
  }

  /**
   * 归一化服务器地址：只保留 origin，scheme/host 转小写、去掉默认端口。
   * ArkWeb 的 getRequestUrl() 会返回小写域名并去掉 :80/:443，
   * 若不归一化会导致 isAllowedUrl 首次加载就误拦截。
   */
  private normalizeServerUrl(input: string): string {
    let raw = input.trim();
    while (raw.endsWith('/')) {
      raw = raw.slice(0, raw.length - 1);
    }
    const schemeIdx = raw.indexOf('://');
    if (schemeIdx <= 0) {
      return '';
    }
    const scheme = raw.slice(0, schemeIdx).toLowerCase();
    if (scheme !== 'http' && scheme !== 'https') {
      return '';
    }
    const rest = raw.slice(schemeIdx + 3);
    const pathIdx = rest.indexOf('/');
    const authority = pathIdx >= 0 ? rest.slice(0, pathIdx) : rest;
    if (authority.length === 0 || authority.indexOf('@') >= 0) {
      return '';
    }
    let host = authority.toLowerCase();
    if (host.startsWith('[')) {
      const close = host.indexOf(']');
      if (close < 0) {
        return '';
      }
    } else {
      const colon = host.indexOf(':');
      if (colon >= 0) {
        const port = host.slice(colon + 1);
        if (port.length === 0 || !/^\d+$/.test(port)) {
          return '';
        }
        const hostname = host.slice(0, colon);
        if ((scheme === 'http' && port === '80') || (scheme === 'https' && port === '443')) {
          host = hostname;
        }
      }
    }
    if (host.length === 0) {
      return '';
    }
    return scheme + '://' + host;
  }

  private async saveAndEnter(ctx: common.UIAbilityContext): Promise<void> {
    const url = this.normalizeServerUrl(this.inputUrl);
    if (url.length === 0) {
      this.errorMsg = '请输入合法的 http:// 或 https:// 地址';
      return;
    }
    try {
      const prefs = await preferences.getPreferences(ctx, 'libretv');
      await prefs.put('serverUrl', url);
      await prefs.flush();
      this.errorMsg = '';
      this.inputUrl = url;
      this.serverUrl = url;
    } catch (e) {
      this.errorMsg = '保存失败，请重试';
    }
  }

  private isAllowedUrl(url: string): boolean {
    if (url.startsWith('about:') || url.startsWith('blob:')) {
      return true;
    }
    const base = this.serverUrl;
    if (base.length === 0) {
      return false;
    }
    return url === base ||
      url.startsWith(base + '/') ||
      url.startsWith(base + '?') ||
      url.startsWith(base + '#');
  }

  private openExternal(url: string): void {
    const ctx = this.abilityContext();
    const want: Want = { action: 'ohos.want.action.viewData', uri: url };
    ctx.startAbility(want).catch(() => {});
  }

  @Builder
  SettingsView() {
    Column({ space: 14 }) {
      Text('LibreTV 投屏')
        .fontSize(26)
        .fontWeight(FontWeight.Bold)
        .fontColor('#FFFFFF')
      Text('输入你的 LibreTV 服务器地址')
        .fontSize(14)
        .fontColor('#9CA3AF')
      TextInput({ placeholder: 'https://tv.example.com', text: this.inputUrl })
        .onChange((value: string) => {
          this.inputUrl = value;
        })
        .width('100%')
        .height(48)
        .backgroundColor('#111827')
        .fontColor('#FFFFFF')
        .placeholderColor('#6B7280')
        .borderRadius(10)
      if (this.errorMsg.length > 0) {
        Text(this.errorMsg)
          .fontSize(12)
          .fontColor('#F87171')
          .width('100%')
      }
      Button('进入 LibreTV')
        .width('100%')
        .height(48)
        .backgroundColor('#2563EB')
        .fontColor('#FFFFFF')
        .borderRadius(10)
        .onClick(() => {
          this.saveAndEnter(this.abilityContext());
        })
      Text('需与电视连接同一 Wi-Fi；仅支持 DLNA 电视投屏')
        .fontSize(12)
        .fontColor('#6B7280')
        .margin({ top: 8 })
    }
    .width('100%')
    .height('100%')
    .padding({ left: 24, right: 24 })
    .justifyContent(FlexAlign.Center)
  }

  build() {
    Stack() {
      if (!this.ready) {
        Column() {
          LoadingProgress()
            .width(36)
            .height(36)
            .color('#FFFFFF')
        }
        .width('100%')
        .height('100%')
        .justifyContent(FlexAlign.Center)
      } else if (this.serverUrl.length === 0) {
        this.SettingsView()
      } else {
        Web({ src: this.serverUrl + '/?_t=' + this.launchToken, controller: this.controller })
          .javaScriptAccess(true)
          .domStorageAccess(true)
          .fileAccess(false)
          .mixedMode(MixedMode.Compatible)
          .javaScriptProxy({
            object: this.bridge,
            name: 'libretvCast',
            methodList: ['request'],
            controller: this.controller,
          })
          .onLoadIntercept((event) => {
            const requestUrl = event.data.getRequestUrl();
            if (this.isAllowedUrl(requestUrl)) {
              return false;
            }
            // 只允许 LibreTV 同源页面（包括子框架）访问 Bridge；外部链接用系统浏览器打开
            if (event.data.isMainFrame()) {
              this.openExternal(requestUrl);
            }
            return true;
          })
          .width('100%')
          .height('100%')
      }
    }
    .width('100%')
    .height('100%')
    .backgroundColor('#0B101A')
  }
}
