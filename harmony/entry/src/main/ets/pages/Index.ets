import { webview } from '@kit.ArkWeb';
import { common, Want } from '@kit.AbilityKit';
import { preferences } from '@kit.ArkData';
import { CastBridge, initCastBridge } from '../services/CastBridge';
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

  private abilityContext(): common.UIAbilityContext {
    return this.getUIContext().getHostContext() as common.UIAbilityContext;
  }

  aboutToAppear(): void {
    const ctx = this.abilityContext();
    this.castController.setContext(ctx);
    initCastBridge(this.castController, this.controller);
    this.loadSettings(ctx);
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

  private normalizeServerUrl(input: string): string {
    let url = input.trim();
    while (url.endsWith('/')) {
      url = url.slice(0, url.length - 1);
    }
    const scheme = url.indexOf('://');
    if (scheme >= 0) {
      const pathStart = url.indexOf('/', scheme + 3);
      if (pathStart >= 0) {
        url = url.slice(0, pathStart);
      }
    }
    return url;
  }

  private async saveAndEnter(ctx: common.UIAbilityContext): Promise<void> {
    const url = this.normalizeServerUrl(this.inputUrl);
    if (!url.startsWith('http://') && !url.startsWith('https://')) {
      this.errorMsg = '请输入以 http:// 或 https:// 开头的地址';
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
    if (url.startsWith('about:') || url.startsWith('blob:') || url.startsWith('data:')) {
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
        Web({ src: this.serverUrl, controller: this.controller })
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
