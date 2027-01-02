import { webview } from '@kit.ArkWeb';
import { common, Want } from '@kit.AbilityKit';
import { preferences } from '@kit.ArkData';
import { window } from '@kit.ArkUI';
import { CastBridge, disposeCastBridge, initCastBridge, setThemeListener } from '../services/CastBridge';
import { CastController } from '../services/CastController';

/** 注入网页的主题监听器：实时把 LibreTV 的深/浅色切换同步到鸿蒙原生状态栏与安全区背景 */
const THEME_SYNC_SCRIPT =
  '(function(){' +
  'function report(){' +
  '  try{' +
  '    var dark=document.documentElement.classList.contains("dark");' +
  '    if(window.libretvCast&&window.libretvCast.request){' +
  '      window.libretvCast.request(JSON.stringify({id:"theme",method:"setTheme",params:{theme:dark?"dark":"light"}}));' +
  '    }' +
  '  }catch(e){}' +
  '}' +
  'report();' +
  'if(!window.__libretvThemeObserved){' +
  '  window.__libretvThemeObserved=true;' +
  '  new MutationObserver(report).observe(document.documentElement,{attributes:true,attributeFilter:["class"]});' +
  '}' +
  '})();';

@Entry
@Component
struct Index {
  @StorageProp('topAvoidHeight') topAvoidHeight: number = 0;
  @StorageProp('bottomAvoidHeight') bottomAvoidHeight: number = 0;
  @StorageProp('systemDark') @Watch('onSystemDarkChange') systemDark: boolean = true;

  @State serverUrl: string = '';
  @State inputUrl: string = '';
  @State errorMsg: string = '';
  @State ready: boolean = false;
  @State webDark: boolean = true;
  @State hasWebTheme: boolean = false;
  @State isFullScreen: boolean = false;
  @State loadProgress: number = 0;
  @State showProgress: boolean = false;

  private controller: webview.WebviewController = new webview.WebviewController();
  private castController: CastController = new CastController();
  private bridge: CastBridge = new CastBridge();
  private fullScreenHandler: FullScreenExitHandler | null = null;
  /** 每次冷启动附带时间戳参数加载首页，绕过反代/CDN 对 Next.js 静态首页的长缓存 */
  private launchToken: number = Date.now();

  private abilityContext(): common.UIAbilityContext {
    return this.getUIContext().getHostContext() as common.UIAbilityContext;
  }

  private getMainWindow(): window.Window | null {
    const win = AppStorage.get<window.Window>('mainWindow');
    return win !== undefined ? win : null;
  }

  private effectiveDark(): boolean {
    return this.hasWebTheme ? this.webDark : this.systemDark;
  }

  private applySystemBarStyle(): void {
    const win = this.getMainWindow();
    if (win === null || this.isFullScreen) {
      return;
    }
    const dark = this.effectiveDark();
    win.setWindowSystemBarProperties({
      statusBarColor: '#00000000',
      navigationBarColor: '#00000000',
      statusBarContentColor: dark ? '#FFFFFF' : '#1A1A1A',
      navigationBarContentColor: dark ? '#FFFFFF' : '#1A1A1A',
    }).catch(() => {});
  }

  onSystemDarkChange(): void {
    if (!this.hasWebTheme) {
      this.applySystemBarStyle();
    }
  }

  private enterFullScreenMode(event: FullScreenEnterEvent): void {
    this.fullScreenHandler = event.handler;
    this.isFullScreen = true;
    const win = this.getMainWindow();
    if (win === null) {
      return;
    }
    win.setWindowSystemBarEnable([]).catch(() => {});
    const vw = event.videoWidth !== undefined ? event.videoWidth : 0;
    const vh = event.videoHeight !== undefined ? event.videoHeight : 0;
    const isPortraitVideo = vw > 0 && vh > 0 && vh > vw;
    const targetOrientation = isPortraitVideo
      ? window.Orientation.PORTRAIT
      : window.Orientation.AUTO_ROTATION_LANDSCAPE;
    win.setPreferredOrientation(targetOrientation).catch(() => {});
  }

  private exitFullScreenMode(): void {
    this.fullScreenHandler = null;
    this.isFullScreen = false;
    const win = this.getMainWindow();
    if (win === null) {
      return;
    }
    win.setPreferredOrientation(window.Orientation.PORTRAIT).catch(() => {});
    win.setWindowSystemBarEnable(['status', 'navigation']).catch(() => {});
    this.applySystemBarStyle();
  }

  aboutToAppear(): void {
    const ctx = this.abilityContext();
    this.castController.setContext(ctx);
    initCastBridge(this.castController, this.controller);
    setThemeListener((isDark: boolean) => {
      this.hasWebTheme = true;
      this.webDark = isDark;
      AppStorage.setOrCreate<boolean>('webDark', isDark);
      this.applySystemBarStyle();
    });
    this.applySystemBarStyle();
    this.loadSettings(ctx);
  }

  aboutToDisappear(): void {
    if (this.isFullScreen) {
      this.exitFullScreenMode();
    }
    disposeCastBridge();
  }

  onBackPress(): boolean {
    if (this.isFullScreen && this.fullScreenHandler !== null) {
      this.fullScreenHandler.exitFullScreen();
      return true;
    }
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
      Text('LibreTV')
        .fontSize(26)
        .fontWeight(FontWeight.Bold)
        .fontColor(this.effectiveDark() ? '#E6F2FF' : '#1A1A1A')
      Text('输入你的 LibreTV 服务器地址')
        .fontSize(14)
        .fontColor(this.effectiveDark() ? '#8599B2' : '#5F6368')
      TextInput({ placeholder: 'https://tv.example.com', text: this.inputUrl })
        .onChange((value: string) => {
          this.inputUrl = value;
        })
        .width('100%')
        .height(48)
        .backgroundColor(this.effectiveDark() ? '#16202E' : '#FFFFFF')
        .fontColor(this.effectiveDark() ? '#E6F2FF' : '#1A1A1A')
        .placeholderColor(this.effectiveDark() ? '#7A8CA6' : '#8A8F98')
        .border({ width: 1, color: this.effectiveDark() ? '#223045' : '#E0E3E8' })
        .borderRadius(10)
      if (this.errorMsg.length > 0) {
        Text(this.errorMsg)
          .fontSize(12)
          .fontColor(this.effectiveDark() ? '#F87171' : '#DC2626')
          .width('100%')
      }
      Button('进入 LibreTV')
        .width('100%')
        .height(48)
        .backgroundColor(this.effectiveDark() ? '#00B8E6' : '#2563EB')
        .fontColor(this.effectiveDark() ? '#08131F' : '#FFFFFF')
        .fontWeight(FontWeight.Medium)
        .borderRadius(10)
        .onClick(() => {
          this.saveAndEnter(this.abilityContext());
        })
      Text('需与电视连接同一 Wi-Fi；仅支持 DLNA 电视投屏')
        .fontSize(12)
        .fontColor(this.effectiveDark() ? '#7A8CA6' : '#6B7280')
        .margin({ top: 8 })
    }
    .width('100%')
    .height('100%')
    .padding({ left: 24, right: 24 })
    .justifyContent(FlexAlign.Center)
  }

  build() {
    Column() {
      if (!this.ready) {
        Column() {
          LoadingProgress()
            .width(36)
            .height(36)
            .color(this.effectiveDark() ? '#E6F2FF' : '#2563EB')
        }
        .width('100%')
        .layoutWeight(1)
        .justifyContent(FlexAlign.Center)
      } else if (this.serverUrl.length === 0) {
        Column() {
          this.SettingsView()
        }
        .width('100%')
        .layoutWeight(1)
      } else {
        // 沉浸式顶部状态栏占位：与 LibreTV 顶栏背景色一致，切换主题平滑渐变，全屏播放时隐藏
        if (!this.isFullScreen && this.topAvoidHeight > 0) {
          Row()
            .width('100%')
            .height(this.topAvoidHeight)
            .backgroundColor(this.effectiveDark() ? '#141C29' : '#FFFFFF')
            .animation({ duration: 220, curve: Curve.EaseInOut })
            .gesture(
              LongPressGesture({ duration: 800 })
                .onAction(() => {
                  this.serverUrl = '';
                })
            )
        }
        Stack({ alignContent: Alignment.TopStart }) {
          Web({ src: this.serverUrl + '/?_t=' + this.launchToken, controller: this.controller })
            .javaScriptAccess(true)
            .domStorageAccess(true)
            .fileAccess(false)
            .mixedMode(MixedMode.Compatible)
            .enableWebAVSession(false)
            .javaScriptProxy({
              object: this.bridge,
              name: 'libretvCast',
              methodList: ['request'],
              controller: this.controller,
            })
            .onProgressChange((event) => {
              const p = event ? event.newProgress : 0;
              this.loadProgress = p;
              if (p > 0 && p < 100) {
                this.showProgress = true;
              } else if (p >= 100) {
                this.showProgress = false;
              }
            })
            .onPageEnd(() => {
              this.showProgress = false;
              try {
                this.controller.runJavaScript(THEME_SYNC_SCRIPT).catch(() => {});
              } catch (e) {
                // 忽略
              }
            })
            .onFullScreenEnter((event) => {
              this.enterFullScreenMode(event);
            })
            .onFullScreenExit(() => {
              this.exitFullScreenMode();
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

          // 顶部细加载进度条：提供即时视觉反馈，加载完成平滑淡出
          if (!this.isFullScreen) {
            Row()
              .width(this.loadProgress + '%')
              .height(2)
              .backgroundColor(this.effectiveDark() ? '#00B8E6' : '#2563EB')
              .opacity(this.showProgress ? 1 : 0)
              .animation({ duration: 180, curve: Curve.EaseOut })
          }
        }
        .width('100%')
        .layoutWeight(1)
        // 底部导航条避让区：与页面底色一致，切换主题平滑渐变，全屏播放时隐藏
        if (!this.isFullScreen && this.bottomAvoidHeight > 0) {
          Row()
            .width('100%')
            .height(this.bottomAvoidHeight)
            .backgroundColor(this.effectiveDark() ? '#0B101A' : '#F6F7F9')
            .animation({ duration: 220, curve: Curve.EaseInOut })
        }
      }
    }
    .width('100%')
    .height('100%')
    .backgroundColor(this.effectiveDark() ? '#0B101A' : '#F6F7F9')
    .animation({ duration: 220, curve: Curve.EaseInOut })
    .expandSafeArea([SafeAreaType.SYSTEM], [SafeAreaEdge.TOP, SafeAreaEdge.BOTTOM])
  }
}
