import { common, wantAgent, WantAgent } from '@kit.AbilityKit';
import { avSession } from '@kit.AVSessionKit';
import { backgroundTaskManager } from '@kit.BackgroundTasksKit';
import { preferences } from '@kit.ArkData';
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
  private airplayHeartbeatTimer: number = -1;
  private context: common.UIAbilityContext | null = null;
  private castAvSession: avSession.AVSession | null = null;
  private currentTitle: string = '';
  private currentAssetId: string = '';
  private currentDurationMs: number = 0;
  private backgroundTaskActive: boolean = false;
  private cancelListenerRegistered: boolean = false;

  setContext(ctx: common.UIAbilityContext): void {
    this.context = ctx;
  }

  private async buildLaunchWantAgent(ctx: common.UIAbilityContext): Promise<WantAgent> {
    const info: wantAgent.WantAgentInfo = {
      wants: [{ bundleName: ctx.abilityInfo.bundleName, abilityName: 'EntryAbility' }],
      actionType: wantAgent.OperationType.START_ABILITY,
      requestCode: 0,
      actionFlags: [wantAgent.WantAgentFlags.UPDATE_PRESENT_FLAG],
    };
    return await wantAgent.getWantAgent(info);
  }

  /**
   * 接入系统 AVSession 媒体会话：
   * - 让 HarmonyOS NEXT 识别当前处于投屏播放态（豁免息屏冻结与后台断网）；
   * - 在锁屏/控制中心展示片名、进度，并支持直接点暂停/继续/停止。
   */
  private async activateCastAvSession(assetId: string, title: string, deviceName: string): Promise<void> {
    const ctx = this.context;
    if (ctx === null) {
      return;
    }
    this.currentTitle = title.length > 0 ? title : 'LibreTV 投屏';
    this.currentAssetId = assetId;
    this.currentDurationMs = 0;
    try {
      let session = this.castAvSession;
      if (session === null) {
        session = await avSession.createAVSession(ctx, 'LibreTVCast', 'video');
        this.castAvSession = session;
        try {
          const agent = await this.buildLaunchWantAgent(ctx);
          await session.setLaunchAbility(agent);
        } catch (e) {
          // 忽略拉起 Ability 绑定失败
        }
        session.on('play', () => {
          this.resume().catch(() => {});
        });
        session.on('pause', () => {
          this.pause().catch(() => {});
        });
        session.on('stop', () => {
          this.stop().catch(() => {});
        });
      }
      const metadata: avSession.AVMetadata = {
        assetId: this.currentAssetId,
        title: this.currentTitle,
        artist: '投屏到 ' + deviceName,
      };
      await session.setAVMetadata(metadata);
      const playbackState: avSession.AVPlaybackState = {
        state: avSession.PlaybackState.PLAYBACK_STATE_PLAY,
        speed: 1.0,
        position: {
          elapsedTime: 0,
          updateTime: Date.now(),
        },
      };
      await session.setAVPlaybackState(playbackState);
      await session.activate();
    } catch (e) {
      hilog.warn(0x0000, 'LibreTV', 'activateCastAvSession failed: %{public}s', errorMessage(e));
    }
  }

  private async syncAvPlaybackState(
    paused: boolean,
    positionSec?: number,
    durationSec?: number
  ): Promise<void> {
    const session = this.castAvSession;
    const device = this.activeDevice;
    if (session === null || device === null) {
      return;
    }
    try {
      if (durationSec !== undefined && durationSec > 0) {
        const nextDurMs = Math.floor(durationSec * 1000);
        if (nextDurMs !== this.currentDurationMs) {
          this.currentDurationMs = nextDurMs;
          const metadata: avSession.AVMetadata = {
            assetId: this.currentAssetId.length > 0 ? this.currentAssetId : 'libretv-cast',
            title: this.currentTitle.length > 0 ? this.currentTitle : 'LibreTV 投屏',
            artist: '投屏到 ' + device.name,
            duration: nextDurMs,
          };
          await session.setAVMetadata(metadata);
        }
      }
      const state: avSession.AVPlaybackState = {
        state: paused
          ? avSession.PlaybackState.PLAYBACK_STATE_PAUSE
          : avSession.PlaybackState.PLAYBACK_STATE_PLAY,
        speed: paused ? 0.0 : 1.0,
      };
      if (positionSec !== undefined && positionSec >= 0) {
        state.position = {
          elapsedTime: Math.floor(positionSec * 1000),
          updateTime: Date.now(),
        };
      }
      await session.setAVPlaybackState(state);
    } catch (e) {
      // 状态同步失败不影响投屏
    }
  }

  private async releaseCastAvSession(): Promise<void> {
    const session = this.castAvSession;
    this.castAvSession = null;
    this.currentTitle = '';
    this.currentAssetId = '';
    this.currentDurationMs = 0;
    if (session === null) {
      return;
    }
    try {
      session.off('play');
      session.off('pause');
      session.off('stop');
    } catch (e) {
      // 忽略
    }
    try {
      await session.setAVPlaybackState({
        state: avSession.PlaybackState.PLAYBACK_STATE_STOP,
        speed: 0.0,
      });
    } catch (e) {
      // 忽略
    }
    try {
      await session.deactivate();
    } catch (e) {
      // 忽略
    }
    try {
      await session.destroy();
    } catch (e) {
      // 忽略
    }
  }

  private startAirPlayHeartbeat(): void {
    this.stopAirPlayHeartbeat();
    this.airplayHeartbeatTimer = setInterval(() => {
      const device = this.activeDevice;
      if (device === null || !this.usingAirPlay || device.airplayUrl.length === 0) {
        this.stopAirPlayHeartbeat();
        return;
      }
      airplayGetPosition(device.airplayUrl, this.airplaySessionId).then((pos: CastPosition) => {
        const paused = pos.state.toUpperCase() === 'PAUSED_PLAYBACK';
        this.syncAvPlaybackState(paused, pos.position, pos.duration).catch(() => {});
      }).catch(() => {});
    }, 10000);
  }

  private stopAirPlayHeartbeat(): void {
    if (this.airplayHeartbeatTimer !== -1) {
      clearInterval(this.airplayHeartbeatTimer);
      this.airplayHeartbeatTimer = -1;
    }
  }

  /** 本地中转或 AirPlay 投屏期间申请多设备/音视频后台保活，避免息屏/切后台被挂起导致电视断流 */
  private async acquireBackgroundTask(): Promise<void> {
    const ctx = this.context;
    if (ctx === null || this.backgroundTaskActive) {
      return;
    }
    if (!this.cancelListenerRegistered) {
      this.cancelListenerRegistered = true;
      try {
        backgroundTaskManager.on('continuousTaskCancel', () => {
          hilog.warn(0x0000, 'LibreTV', 'Background continuous task cancelled by system');
          this.backgroundTaskActive = false;
        });
      } catch (e) {
        // 忽略旧版本不支持
      }
    }
    try {
      const agent: WantAgent = await this.buildLaunchWantAgent(ctx);
      try {
        await backgroundTaskManager.startBackgroundRunning(
          ctx,
          ['audioPlayback', 'multiDeviceConnection'],
          agent
        );
      } catch (multiErr) {
        hilog.warn(0x0000, 'LibreTV', 'multi bgMode fallback: %{public}s', errorMessage(multiErr));
        await backgroundTaskManager.startBackgroundRunning(
          ctx,
          backgroundTaskManager.BackgroundMode.AUDIO_PLAYBACK,
          agent
        );
      }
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

  private async loadCachedLocations(): Promise<string[]> {
    const ctx = this.context;
    if (ctx === null) {
      return [];
    }
    try {
      const prefs = await preferences.getPreferences(ctx, 'libretv');
      const raw = await prefs.get('cachedCastLocations', '');
      if (typeof raw !== 'string' || (raw as string).length === 0) {
        return [];
      }
      const parsed: Object = JSON.parse(raw as string);
      if (!Array.isArray(parsed)) {
        return [];
      }
      const list = parsed as Array<Object>;
      const result: string[] = [];
      for (let i = 0; i < list.length && result.length < 8; i++) {
        if (typeof list[i] === 'string' && (list[i] as string).length > 0) {
          result.push(list[i] as string);
        }
      }
      return result;
    } catch (e) {
      return [];
    }
  }

  private async saveCachedLocations(devices: CastDevice[]): Promise<void> {
    const ctx = this.context;
    if (ctx === null || devices.length === 0) {
      return;
    }
    try {
      const existing = await this.loadCachedLocations();
      const merged: string[] = [];
      const seen: Set<string> = new Set<string>();
      for (let i = 0; i < devices.length && merged.length < 8; i++) {
        const loc = devices[i].location;
        if (loc.length > 0 && !seen.has(loc)) {
          seen.add(loc);
          merged.push(loc);
        }
      }
      for (let i = 0; i < existing.length && merged.length < 8; i++) {
        const loc = existing[i];
        if (loc.length > 0 && !seen.has(loc)) {
          seen.add(loc);
          merged.push(loc);
        }
      }
      const prefs = await preferences.getPreferences(ctx, 'libretv');
      await prefs.put('cachedCastLocations', JSON.stringify(merged));
      await prefs.flush();
    } catch (e) {
      // 缓存写入失败不影响投屏
    }
  }

  async discover(): Promise<CastDevice[]> {
    const cachedLocations = await this.loadCachedLocations();
    const list = await discoverDevices(2800, cachedLocations);
    this.devices.clear();
    for (let i = 0; i < list.length; i++) {
      this.devices.set(list[i].id, list[i]);
    }
    if (list.length > 0) {
      await this.saveCachedLocations(list);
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
    const needsAirPlayHttpsRelay = preferAirPlay && url.startsWith('https://');

    // 默认「电视直连」（mode === 'direct' 或 'auto'），
    // 显式选择 'relay'、携带网盘自定义请求头、网盘 HTTPS 直链或 AirPlay HTTPS HLS 时均走手机本地中转
    // （0 云流量，兼顾老电视不支持现代 TLS 的问题）
    if (mode === 'relay' || hasCustomHeaders || isPanHttps || needsAirPlayHttpsRelay) {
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
    if (preferAirPlay) {
      this.startAirPlayHeartbeat();
    } else {
      this.stopAirPlayHeartbeat();
    }
    if (usedRelay || preferAirPlay) {
      await this.activateCastAvSession(sessionId, title, device.name);
      await this.acquireBackgroundTask();
    } else {
      await this.releaseCastAvSession();
      await this.releaseBackgroundTask();
    }
    return usedRelay ? 'relay' : 'direct';
  }

  async stop(): Promise<void> {
    this.stopAirPlayHeartbeat();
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
    await this.releaseCastAvSession();
    await this.releaseBackgroundTask();
  }

  async getPosition(): Promise<CastPosition> {
    const device = this.activeDevice;
    if (device === null) {
      throw new Error('当前没有正在投屏的设备');
    }
    const pos = this.usingAirPlay && device.airplayUrl.length > 0
      ? await airplayGetPosition(device.airplayUrl, this.airplaySessionId)
      : await getDevicePosition(device);
    if (this.castAvSession !== null) {
      const paused = pos.state.toUpperCase() === 'PAUSED_PLAYBACK';
      this.syncAvPlaybackState(paused, pos.position, pos.duration).catch(() => {});
    }
    return pos;
  }

  async pause(): Promise<void> {
    const device = this.activeDevice;
    if (device === null) {
      throw new Error('当前没有正在投屏的设备');
    }
    if (this.usingAirPlay && device.airplayUrl.length > 0) {
      await airplayPause(device.airplayUrl, this.airplaySessionId);
    } else {
      await pauseDevice(device);
    }
    await this.syncAvPlaybackState(true);
  }

  async resume(): Promise<void> {
    const device = this.activeDevice;
    if (device === null) {
      throw new Error('当前没有正在投屏的设备');
    }
    if (this.usingAirPlay && device.airplayUrl.length > 0) {
      await airplayResume(device.airplayUrl, this.airplaySessionId);
    } else {
      await resumeDevice(device);
    }
    await this.syncAvPlaybackState(false);
  }

  async seek(seconds: number): Promise<void> {
    const device = this.activeDevice;
    if (device === null) {
      throw new Error('当前没有正在投屏的设备');
    }
    if (this.usingAirPlay && device.airplayUrl.length > 0) {
      await airplaySeek(device.airplayUrl, this.airplaySessionId, seconds);
    } else {
      await seekDevice(device, seconds);
    }
    await this.syncAvPlaybackState(false, seconds);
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
