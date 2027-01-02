import { AbilityConstant, Configuration, ConfigurationConstant, UIAbility, Want } from '@kit.AbilityKit';
import { hilog } from '@kit.PerformanceAnalysisKit';
import { window } from '@kit.ArkUI';
import {
  disposeCastBridge,
  notifyCastAppBackground,
  notifyCastAppForeground,
} from '../services/CastBridge';

const DOMAIN = 0x0000;

export default class EntryAbility extends UIAbility {
  private mainWindow: window.Window | null = null;

  onCreate(want: Want, launchParam: AbilityConstant.LaunchParam): void {
    this.context.getApplicationContext().setColorMode(ConfigurationConstant.ColorMode.COLOR_MODE_NOT_SET);
    const isDark = this.context.config.colorMode !== ConfigurationConstant.ColorMode.COLOR_MODE_LIGHT;
    AppStorage.setOrCreate<boolean>('systemDark', isDark);
    AppStorage.setOrCreate<number>('topAvoidHeight', 0);
    AppStorage.setOrCreate<number>('bottomAvoidHeight', 0);
    hilog.info(DOMAIN, 'LibreTV', '%{public}s', 'Ability onCreate');
  }

  onConfigurationUpdate(newConfig: Configuration): void {
    if (newConfig.colorMode !== undefined) {
      const isDark = newConfig.colorMode !== ConfigurationConstant.ColorMode.COLOR_MODE_LIGHT;
      AppStorage.setOrCreate<boolean>('systemDark', isDark);
    }
  }

  onDestroy(): void {
    disposeCastBridge();
    hilog.info(DOMAIN, 'LibreTV', '%{public}s', 'Ability onDestroy');
  }

  onForeground(): void {
    notifyCastAppForeground();
    hilog.info(DOMAIN, 'LibreTV', '%{public}s', 'Ability onForeground');
  }

  onBackground(): void {
    notifyCastAppBackground();
    hilog.info(DOMAIN, 'LibreTV', '%{public}s', 'Ability onBackground');
  }

  private updateAvoidAreas(win: window.Window): void {
    try {
      const uiCtx = win.getUIContext();
      const sysArea = win.getWindowAvoidArea(window.AvoidAreaType.TYPE_SYSTEM);
      const navArea = win.getWindowAvoidArea(window.AvoidAreaType.TYPE_NAVIGATION_INDICATOR);
      const topVp = uiCtx.px2vp(sysArea.topRect.height);
      const bottomVp = uiCtx.px2vp(navArea.bottomRect.height);
      AppStorage.setOrCreate<number>('topAvoidHeight', topVp);
      AppStorage.setOrCreate<number>('bottomAvoidHeight', bottomVp);
    } catch (e) {
      // 窗口未就绪时忽略
    }
  }

  onWindowStageCreate(windowStage: window.WindowStage): void {
    try {
      const win = windowStage.getMainWindowSync();
      this.mainWindow = win;
      AppStorage.setOrCreate<window.Window>('mainWindow', win);
    } catch (e) {
      hilog.error(DOMAIN, 'LibreTV', 'getMainWindowSync failed: %{public}s', String(e));
    }

    windowStage.loadContent('pages/Index', (err) => {
      if (err.code) {
        hilog.error(DOMAIN, 'LibreTV', 'Failed to load content. Cause: %{public}s', JSON.stringify(err));
        return;
      }
      const win = this.mainWindow;
      if (win !== null) {
        win.setWindowLayoutFullScreen(true).then(() => {
          this.updateAvoidAreas(win);
        }).catch(() => {});
        const isDark = AppStorage.get<boolean>('webDark');
        const effectiveDark = isDark !== undefined ? isDark : true;
        win.setWindowSystemBarProperties({
          statusBarColor: '#00000000',
          navigationBarColor: '#00000000',
          statusBarContentColor: effectiveDark ? '#FFFFFF' : '#1A1A1A',
          navigationBarContentColor: effectiveDark ? '#FFFFFF' : '#1A1A1A',
        }).catch(() => {});
        this.updateAvoidAreas(win);
        try {
          win.on('avoidAreaChange', () => {
            this.updateAvoidAreas(win);
          });
        } catch (e) {
          // 忽略监听注册失败
        }
      }
      hilog.info(DOMAIN, 'LibreTV', 'Succeeded in loading content.');
    });
  }

  onWindowStageDestroy(): void {
    if (this.mainWindow !== null) {
      try {
        this.mainWindow.off('avoidAreaChange');
      } catch (e) {
        // 忽略
      }
      this.mainWindow = null;
    }
    hilog.info(DOMAIN, 'LibreTV', '%{public}s', 'Ability onWindowStageDestroy');
  }
}
