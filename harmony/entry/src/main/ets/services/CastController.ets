import { common, wantAgent, WantAgent } from '@kit.AbilityKit';
import { backgroundTaskManager } from '@kit.BackgroundTasksKit';
import { hilog } from '@kit.PerformanceAnalysisKit';
import { util } from '@kit.ArkTS';
import { CastDevice, CastPosition, CastVolume } from '../model/CastTypes';
import { discoverDevices } from './SsdpDiscovery';
import {
  airplayGetPosition,
  airplayPause,
  airplayPlay,
  airplayResume,
  airplaySeek,
  airplayStop,
} from './AirPlayClient';
import {
  getDevicePosition,
  getDeviceVolume,
  pauseDevice,
  playOnDevice,
  resumeDevice,
  seekDevice,
  setDeviceMute,
  setDeviceVolume,
  stopDevice,
} from './DlnaClient';
import { LocalRelay } from './LocalRelay';
import { errorMessage, getLocalIpv4 } from './NetUtils';

/**
 * 投屏会话控制器：持有发现的设备列表、当前投屏设备与本地中转服务。
 * 支持 DLNA 与 AirPlay 1（如康佳 YunOS 电视 7200 端口原生 HLS 推流），一次只允许一台电视在投屏。
 */
export class CastController {
  private devices: Map<string, CastDevice> = new Map<string, CastDevice>();
  private activeDevice: CastDevice | null = null;
  private relay: LocalRelay = new LocalRelay();
  private relayMode: boolean = false;
  private usingAirPlay: boolean = false;
  private airplaySessionId: string = '';
  private context: common.UIAbilityContext | null = null;
  private backgroundTaskActive: boolean = false;

  setContext(ctx: common.UIAbilityContext): void {
    this.context = ctx;
  }

  /** 本地中转期间申请后台保活（音频/视频投屏场景），避免 App 切到后台被挂起导致电视断流 */
  private async acquireBackgroundTask(): Promise<void> {
    const ctx = this.context;
    if (ctx === null || this.backgroundTaskActive) {
      return;
    }
    try {
      const info: wantAgent.WantAgentInfo = {
        wants: [{ bundleName: ctx.abilityInfo.bundleName, abilityName: 'EntryAbility' }],
        actionType: wantAgent.OperationType.START_ABILITY,
        requestCode: 0,
        actionFlags: [wantAgent.WantAgentFlags.UPDATE_PRESENT_FLAG],
      };
      const agent: WantAgent = await wantAgent.getWantAgent(info);
      await backgroundTaskManager.startBackgroundRunning(
        ctx,
        backgroundTaskManager.BackgroundMode.AUDIO_PLAYBACK,
        agent
      );
      this.backgroundTaskActive = true;
    } catch (e) {
      // 后台保活申请失败不影响投屏本身，但记录日志便于真机排查
      hilog.warn(0x0000, 'LibreTV', 'startBackgroundRunning failed: %{public}s', errorMessage(e));
    }
  }

  private async releaseBackgroundTask(): Promise<void> {
    if (!this.backgroundTaskActive) {
      return;
    }
    this.backgroundTaskActive = false;
    const ctx = this.context;
    if (ctx === null) {
      return;
    }
    try {
      await backgroundTaskManager.stopBackgroundRunning(ctx);
    } catch (e) {
      // 忽略释放失败
    }
  }

  async discover(): Promise<CastDevice[]> {
    const list = await discoverDevices();
    this.devices.clear();
    for (let i = 0; i < list.length; i++) {
      this.devices.set(list[i].id, list[i]);
    }
    return list;
  }

  async play(
    deviceId: string,
    url: string,
    title: string,
    contentType: string,
    protocolInfo: string,
    mode: string,
    headers?: Record<string, string>
  ): Promise<string> {
    const device = this.devices.get(deviceId);
    if (device === undefined) {
      throw new Error('电视不在设备列表中，请重新搜索');
    }
    if (this.activeDevice !== null) {
      if (this.activeDevice.id === device.id) {
        // 同一台电视切流/跳转进度：只停旧中转，不发 Stop，避免电视退出播放界面
        await this.relay.stop();
      } else {
        await this.stop();
      }
    }

    let tvUrl = url;
    let usedRelay = false;
    const hasCustomHeaders = headers !== undefined && Object.keys(headers).length > 0;
    const isHls = contentType.toLowerCase().indexOf('mpegurl') >= 0 || url.toLowerCase().indexOf('.m3u8') >= 0;
    const isPanHttps = url.startsWith('https://') && (
      url.indexOf('.quark.cn') >= 0 ||
      url.indexOf('.uc.cn') >= 0 ||
      url.indexOf('.ucweb.com') >= 0 ||
      url.indexOf('.115.com') >= 0 ||
      url.indexOf('.115cdn.') >= 0
    );
    const preferAirPlay = device.airplayUrl.length > 0 && isHls;

    // 默认「电视直连」（mode === 'direct' 或 'auto'），
    // 显式选择 'relay'、携带网盘自定义请求头或网盘 HTTPS 直链时均走手机本地中转（0 云流量，兼容不支持现代 TLS 的老电视）
    if (mode === 'relay' || hasCustomHeaders || isPanHttps) {
      try {
        const ip = await getLocalIpv4();
        if (ip.length === 0) {
          throw new Error('未获取到手机局域网 IP，请确认已连接 Wi-Fi');
        }
        await this.relay.start(url, contentType, headers);
        tvUrl = this.relay.getLocalUrl(ip);
        usedRelay = true;
      } catch (err) {
        await this.relay.stop();
        throw new Error('本地中转启动失败：' + errorMessage(err));
      }
    }

    const sessionId = util.generateRandomUUID(true);
    try {
      if (preferAirPlay) {
        hilog.info(0x0000, 'LibreTV', 'Cast AirPlay device=%{public}s mode=%{public}s tvUrl=%{public}s', device.name, usedRelay ? 'relay' : 'direct', tvUrl);
        await airplayPlay(device.airplayUrl, tvUrl, sessionId, 0);
      } else {
        hilog.info(0x0000, 'LibreTV', 'Cast DLNA device=%{public}s mode=%{public}s tvUrl=%{public}s', device.name, usedRelay ? 'relay' : 'direct', tvUrl);
        await playOnDevice(device, tvUrl, title, protocolInfo);
      }
    } catch (err) {
      if (usedRelay) {
        await this.relay.stop();
      }
      throw new Error(errorMessage(err));
    }

    this.activeDevice = device;
    this.relayMode = usedRelay;
    this.usingAirPlay = preferAirPlay;
    this.airplaySessionId = preferAirPlay ? sessionId : '';
    if (usedRelay) {
      await this.acquireBackgroundTask();
    }
    return usedRelay ? 'relay' : 'direct';
  }

  async stop(): Promise<void> {
    const device = this.activeDevice;
    const wasAirPlay = this.usingAirPlay;
    const sessionId = this.airplaySessionId;
    this.activeDevice = null;
    this.relayMode = false;
    this.usingAirPlay = false;
    this.airplaySessionId = '';
    await this.relay.stop();
    if (device !== null) {
      try {
        if (wasAirPlay && device.airplayUrl.length > 0) {
          await airplayStop(device.airplayUrl, sessionId);
        } else {
          await stopDevice(device);
        }
      } catch (e) {
        // 电视可能已断开/关机，停止失败不阻塞清理
      }
    }
    await this.releaseBackgroundTask();
  }

  async getPosition(): Promise<CastPosition> {
    const device = this.activeDevice;
    if (device === null) {
      throw new Error('当前没有正在投屏的设备');
    }
    if (this.usingAirPlay && device.airplayUrl.length > 0) {
      return await airplayGetPosition(device.airplayUrl, this.airplaySessionId);
    }
    return await getDevicePosition(device);
  }

  async pause(): Promise<void> {
    const device = this.activeDevice;
    if (device === null) {
      throw new Error('当前没有正在投屏的设备');
    }
    if (this.usingAirPlay && device.airplayUrl.length > 0) {
      await airplayPause(device.airplayUrl, this.airplaySessionId);
      return;
    }
    await pauseDevice(device);
  }

  async resume(): Promise<void> {
    const device = this.activeDevice;
    if (device === null) {
      throw new Error('当前没有正在投屏的设备');
    }
    if (this.usingAirPlay && device.airplayUrl.length > 0) {
      await airplayResume(device.airplayUrl, this.airplaySessionId);
      return;
    }
    await resumeDevice(device);
  }

  async seek(seconds: number): Promise<void> {
    const device = this.activeDevice;
    if (device === null) {
      throw new Error('当前没有正在投屏的设备');
    }
    if (this.usingAirPlay && device.airplayUrl.length > 0) {
      await airplaySeek(device.airplayUrl, this.airplaySessionId, seconds);
      return;
    }
    await seekDevice(device, seconds);
  }

  async getVolume(): Promise<CastVolume> {
    const device = this.activeDevice;
    if (device === null) {
      throw new Error('当前没有正在投屏的设备');
    }
    return await getDeviceVolume(device);
  }

  async setVolume(volume: number): Promise<void> {
    const device = this.activeDevice;
    if (device === null) {
      throw new Error('当前没有正在投屏的设备');
    }
    await setDeviceVolume(device, volume);
  }

  async setMute(muted: boolean): Promise<void> {
    const device = this.activeDevice;
    if (device === null) {
      throw new Error('当前没有正在投屏的设备');
    }
    await setDeviceMute(device, muted);
  }

  isCasting(): boolean {
    return this.activeDevice !== null;
  }

  usingRelay(): boolean {
    return this.relayMode;
  }
}
