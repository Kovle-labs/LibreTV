import { common, wantAgent, WantAgent } from '@kit.AbilityKit';
import { backgroundTaskManager } from '@kit.BackgroundTasksKit';
import { hilog } from '@kit.PerformanceAnalysisKit';
import { CastDevice, CastPosition, CastVolume } from '../model/CastTypes';
import { discoverDevices } from './SsdpDiscovery';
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
 * 一次只允许一台电视在投屏，换设备前会先停掉上一台。
 */
export class CastController {
  private devices: Map<string, CastDevice> = new Map<string, CastDevice>();
  private activeDevice: CastDevice | null = null;
  private relay: LocalRelay = new LocalRelay();
  private relayMode: boolean = false;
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

    // 默认「电视直连」（mode === 'direct' 或 'auto'），
    // 显式选择 'relay' 或携带网盘自定义请求头（Cookie/UA/Referer）时走手机本地中转（0 云服务器流量）
    if (mode === 'relay' || hasCustomHeaders) {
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

    try {
      hilog.info(0x0000, 'LibreTV', 'Cast play device=%{public}s mode=%{public}s tvUrl=%{public}s', device.name, usedRelay ? 'relay' : 'direct', tvUrl);
      await playOnDevice(device, tvUrl, title, protocolInfo);
    } catch (err) {
      if (usedRelay) {
        await this.relay.stop();
      }
      throw new Error(errorMessage(err));
    }

    this.activeDevice = device;
    this.relayMode = usedRelay;
    if (usedRelay) {
      await this.acquireBackgroundTask();
    }
    return usedRelay ? 'relay' : 'direct';
  }

  async stop(): Promise<void> {
    const device = this.activeDevice;
    this.activeDevice = null;
    this.relayMode = false;
    await this.relay.stop();
    if (device !== null) {
      try {
        await stopDevice(device);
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
    return await getDevicePosition(device);
  }

  async pause(): Promise<void> {
    const device = this.activeDevice;
    if (device === null) {
      throw new Error('当前没有正在投屏的设备');
    }
    await pauseDevice(device);
  }

  async resume(): Promise<void> {
    const device = this.activeDevice;
    if (device === null) {
      throw new Error('当前没有正在投屏的设备');
    }
    await resumeDevice(device);
  }

  async seek(seconds: number): Promise<void> {
    const device = this.activeDevice;
    if (device === null) {
      throw new Error('当前没有正在投屏的设备');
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
