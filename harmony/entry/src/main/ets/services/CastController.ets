import { common, wantAgent, WantAgent } from '@kit.AbilityKit';
import { avSession } from '@kit.AVSessionKit';
import { backgroundTaskManager } from '@kit.BackgroundTasksKit';
import { preferences } from '@kit.ArkData';
import { hilog } from '@kit.PerformanceAnalysisKit';
import { util } from '@kit.ArkTS';
import {
  CastBackgroundState,
  CastDevice,
  CastFaultType,
  CastHealth,
  CastPosition,
  CastSessionEndInfo,
  CastStopReason,
  CastTransportType,
  CastVolume,
  PlayResult,
} from '../model/CastTypes';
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

interface CodedError {
  code?: number;
  message?: string;
}

interface TimeoutRaceResult<T> {
  status: 'resolved' | 'rejected' | 'timeout';
  value?: T;
  error?: Object;
}

interface BackgroundStartResult {
  taskId: number | null;
}

const LOG_DOMAIN = 0x0000;
const LOG_TAG = 'LibreTV';

function formatSafeErrorCode(err: Object): string {
  const coded = err as CodedError;
  if (coded && typeof coded.code === 'number') {
    return 'code=' + coded.code.toString();
  }
  // 系统异常文本可能包含设备名、请求头和媒体地址。
  return 'unknown';
}

function raceWithTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<TimeoutRaceResult<T>> {
  return new Promise<TimeoutRaceResult<T>>((resolve: (res: TimeoutRaceResult<T>) => void) => {
    let settled = false;
    const timer: number = setTimeout(() => {
      if (settled) {
        return;
      }
      settled = true;
      resolve({ status: 'timeout' });
    }, timeoutMs);

    promise.then((value: T) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      resolve({ status: 'resolved', value: value });
    }).catch((err: Object) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      resolve({ status: 'rejected', error: err });
    });
  });
}

function isUserCancelReason(reason: number, detailedReason?: number): boolean {
  // ContinuousTaskCancelReason.USER_CANCEL = 1, USER_CANCEL_REMOVE_NOTIFICATION = 3
  return reason === 1 || reason === 3 || detailedReason === 3;
}

function deriveTransport(
  usedRelay: boolean,
  isHls: boolean,
  hasCustomHeaders: boolean,
  contentType: string,
  url: string
): CastTransportType {
  if (!usedRelay) {
    return 'direct';
  }
  if (isHls) {
    return 'hls';
  }
  const lowerCt = contentType.toLowerCase();
  if (hasCustomHeaders && lowerCt !== 'video/mpeg') {
    return 'range';
  }
  if (
    lowerCt.indexOf('mpeg') >= 0 ||
    lowerCt.indexOf('mp2t') >= 0 ||
    url.indexOf('/api/cast/stream?') >= 0
  ) {
    return 'ts';
  }
  return 'file';
}

/**
 * 投屏会话控制器：持有发现的设备列表、当前投屏设备与本地中转服务。
 * 支持 DLNA 与 AirPlay 1（如康佳 YunOS 电视 7200 端口原生 HLS 推流），一次只允许一台电视在投屏。
 * 每次 play 分配唯一会话号，串行处理 play/stop 冲突并单独串行管理 AVSession 与后台任务归属。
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

  // 会话归属与健康快照状态
  private sessionGeneration: number = 0;
  private activeSessionId: string = '';
  private desiredSessionId: string = '';
  private desiredDeviceId: string = '';
  private currentTransport: CastTransportType = 'direct';
  private currentSessionNeedsBg: boolean = false;
  private currentSessionDeviceName: string = '';
  private currentSessionLanIp: string = '';
  private lastPosition: number | undefined = undefined;
  private lastSampledAt: number | undefined = undefined;
  private lastWriteAt: number | undefined = undefined;
  private lastPendingBytes: number | undefined = undefined;
  private lastFault: CastFaultType | undefined = undefined;
  private lastEndInfo: CastSessionEndInfo | null = null;

  // 控制面与后台资源面分别串行化，避免后台保护阻塞网页起投响应
  private controlChain: Promise<void> = Promise.resolve();
  private bgChain: Promise<void> = Promise.resolve();
  private bgStartInFlight: boolean = false;

  // 后台保活任务状态与监听句柄
  private bgState: CastBackgroundState = 'unused';
  private bgOwnerSessionId: string = '';
  private bgHasRunningTask: boolean = false;
  private bgTaskId: number | null = null;
  private bgUserCancelled: boolean = false;
  private bgReacquireAttempted: boolean = false;
  private bgLastSuspendReason: number | null = null;
  private bgLastCancelReason: number | null = null;
  private bgLastCancelDetailedReason: number | null = null;
  private suspendListenerRegistered: boolean = false;
  private activeListenerRegistered: boolean = false;
  private cancelListenerRegistered: boolean = false;
  private onBgSuspendBound: ((info: backgroundTaskManager.ContinuousTaskSuspendInfo) => void) | null = null;
  private onBgActiveBound: ((info: backgroundTaskManager.ContinuousTaskActiveInfo) => void) | null = null;
  private onBgCancelBound: ((info: backgroundTaskManager.ContinuousTaskCancelInfo) => void) | null = null;
  private isInBackground: boolean = false;

  // 有限等待超时（便于测试覆盖）
  avSessionTimeoutMs: number = 8000;
  bgStartTimeoutMs: number = 8000;

  setContext(ctx: common.UIAbilityContext): void {
    this.context = ctx;
  }

  private isBgSessionCurrent(sessionId: string): boolean {
    return (
      sessionId.length > 0 &&
      this.activeSessionId === sessionId &&
      this.activeDevice !== null &&
      this.currentSessionNeedsBg
    );
  }

  private enqueueControl<T>(task: () => Promise<T>): Promise<T> {
    const run = this.controlChain.then(task, task);
    this.controlChain = run.then(
      () => {},
      () => {}
    );
    return run;
  }

  private enqueueBgTask(task: () => Promise<void>): Promise<void> {
    const run = this.bgChain.then(task, task);
    this.bgChain = run.then(
      () => {},
      () => {}
    );
    return run;
  }

  private recordEndInfo(sessionId: string, reason: CastStopReason): void {
    if (sessionId.length === 0) {
      return;
    }
    this.lastEndInfo = {
      sessionId: sessionId,
      reason: reason,
      intentional: reason === 'user' || reason === 'lockscreen' || reason === 'dispose',
      endedAt: Date.now(),
    };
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

  private async destroySingleAvSession(session: avSession.AVSession): Promise<void> {
    try {
      session.off('play');
      session.off('pause');
      session.off('stop');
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

  private handleLockScreenStop(): void {
    const sid = this.activeSessionId.length > 0 ? this.activeSessionId : this.desiredSessionId;
    hilog.info(LOG_DOMAIN, LOG_TAG, 'cast_lockscreen_stop sid=%{public}s', sid);
    this.stopWithReason(sid.length > 0 ? sid : undefined, 'lockscreen').catch(() => {});
  }

  /**
   * 接入系统 AVSession 媒体会话：
   * - 让 HarmonyOS NEXT 识别当前处于投屏播放态（豁免息屏冻结与后台断网）；
   * - 在锁屏/控制中心展示片名、进度，并支持直接点暂停/继续/停止；
   * - 每次 await 后复核会话归属，晚到创建的实例由创建者自行释放。
   */
  private async activateCastAvSession(sessionId: string, title: string, deviceName: string): Promise<void> {
    const ctx = this.context;
    if (ctx === null) {
      return;
    }
    if (!this.isBgSessionCurrent(sessionId)) {
      return;
    }
    this.currentTitle = title.length > 0 ? title : 'LibreTV 投屏';
    this.currentAssetId = sessionId;
    this.currentDurationMs = 0;
    let createdLocally: avSession.AVSession | null = null;
    try {
      let session = this.castAvSession;
      if (session === null) {
        createdLocally = await avSession.createAVSession(ctx, 'LibreTVCast', 'video');
        if (!this.isBgSessionCurrent(sessionId)) {
          await this.destroySingleAvSession(createdLocally);
          return;
        }
        if (this.castAvSession !== null) {
          await this.destroySingleAvSession(createdLocally);
          session = this.castAvSession;
        } else {
          this.castAvSession = createdLocally;
          session = createdLocally;
          // 切流可能复用同一 AVSession。先绑定事件，再等待系统设置拉起入口。
          const owner = createdLocally;
          owner.on('play', () => {
            if (this.castAvSession === owner) {
              this.resume().catch(() => {});
            }
          });
          owner.on('pause', () => {
            if (this.castAvSession === owner) {
              this.pause().catch(() => {});
            }
          });
          owner.on('stop', () => {
            if (this.castAvSession === owner) {
              this.handleLockScreenStop();
            }
          });
          try {
            const agent = await this.buildLaunchWantAgent(ctx);
            if (!this.isBgSessionCurrent(sessionId)) {
              if (!this.currentSessionNeedsBg && this.castAvSession === session) {
                await this.releaseCastAvSession();
              }
              return;
            }
            await session.setLaunchAbility(agent);
          } catch (e) {
            // 忽略拉起 Ability 绑定失败
          }
        }
      }
      if (!this.isBgSessionCurrent(sessionId)) {
        if (!this.currentSessionNeedsBg) {
          await this.releaseCastAvSession();
        }
        return;
      }
      const metadata: avSession.AVMetadata = {
        assetId: this.currentAssetId,
        title: this.currentTitle,
        artist: '投屏到 ' + deviceName,
      };
      await session.setAVMetadata(metadata);
      if (!this.isBgSessionCurrent(sessionId)) {
        if (!this.currentSessionNeedsBg) {
          await this.releaseCastAvSession();
        }
        return;
      }
      await session.activate();
      if (!this.isBgSessionCurrent(sessionId)) {
        if (!this.currentSessionNeedsBg) {
          await this.releaseCastAvSession();
        }
        return;
      }
      const playbackState: avSession.AVPlaybackState = {
        state: avSession.PlaybackState.PLAYBACK_STATE_PLAY,
        speed: 1.0,
      };
      session.setAVPlaybackState(playbackState).catch(() => {});
    } catch (e) {
      if (createdLocally !== null && this.castAvSession !== createdLocally) {
        await this.destroySingleAvSession(createdLocally);
      }
      hilog.warn(
        LOG_DOMAIN,
        LOG_TAG,
        'cast_avsession_failed sid=%{public}s err=%{public}s',
        sessionId,
        formatSafeErrorCode(e)
      );
      throw e instanceof Error ? e : new Error(errorMessage(e));
    }
  }

  private syncAvPlaybackState(paused: boolean): void {
    const session = this.castAvSession;
    if (session === null || this.activeDevice === null) {
      return;
    }
    const state: avSession.AVPlaybackState = {
      state: paused
        ? avSession.PlaybackState.PLAYBACK_STATE_PAUSE
        : avSession.PlaybackState.PLAYBACK_STATE_PLAY,
      speed: paused ? 0.0 : 1.0,
    };
    session.setAVPlaybackState(state).catch(() => {});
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
    await this.destroySingleAvSession(session);
  }

  private startAirPlayHeartbeat(): void {
    this.stopAirPlayHeartbeat();
    this.airplayHeartbeatTimer = setInterval(() => {
      const device = this.activeDevice;
      if (device === null || !this.usingAirPlay || device.airplayUrl.length === 0) {
        this.stopAirPlayHeartbeat();
        return;
      }
      airplayGetPosition(device.airplayUrl, this.airplaySessionId).catch(() => {});
    }, 10000);
  }

  private stopAirPlayHeartbeat(): void {
    if (this.airplayHeartbeatTimer !== -1) {
      clearInterval(this.airplayHeartbeatTimer);
      this.airplayHeartbeatTimer = -1;
    }
  }

  private ensureBgListenersRegistered(): void {
    if (!this.suspendListenerRegistered) {
      this.onBgSuspendBound = (info: backgroundTaskManager.ContinuousTaskSuspendInfo): void => {
        this.handleBgTaskSuspend(info);
      };
      try {
        backgroundTaskManager.on('continuousTaskSuspend', this.onBgSuspendBound);
        this.suspendListenerRegistered = true;
      } catch (e) {
        this.onBgSuspendBound = null;
      }
    }
    if (!this.activeListenerRegistered) {
      this.onBgActiveBound = (info: backgroundTaskManager.ContinuousTaskActiveInfo): void => {
        this.handleBgTaskActive(info);
      };
      try {
        backgroundTaskManager.on('continuousTaskActive', this.onBgActiveBound);
        this.activeListenerRegistered = true;
      } catch (e) {
        this.onBgActiveBound = null;
      }
    }
    if (!this.cancelListenerRegistered) {
      this.onBgCancelBound = (info: backgroundTaskManager.ContinuousTaskCancelInfo): void => {
        this.handleBgTaskCancel(info);
      };
      try {
        backgroundTaskManager.on('continuousTaskCancel', this.onBgCancelBound);
        this.cancelListenerRegistered = true;
      } catch (e) {
        this.onBgCancelBound = null;
      }
    }
  }

  private unregisterBgListeners(): void {
    if (this.suspendListenerRegistered && this.onBgSuspendBound !== null) {
      try {
        backgroundTaskManager.off('continuousTaskSuspend', this.onBgSuspendBound);
      } catch (e) {
        // 忽略
      }
      this.suspendListenerRegistered = false;
      this.onBgSuspendBound = null;
    }
    if (this.activeListenerRegistered && this.onBgActiveBound !== null) {
      try {
        backgroundTaskManager.off('continuousTaskActive', this.onBgActiveBound);
      } catch (e) {
        // 忽略
      }
      this.activeListenerRegistered = false;
      this.onBgActiveBound = null;
    }
    if (this.cancelListenerRegistered && this.onBgCancelBound !== null) {
      try {
        backgroundTaskManager.off('continuousTaskCancel', this.onBgCancelBound);
      } catch (e) {
        // 忽略
      }
      this.cancelListenerRegistered = false;
      this.onBgCancelBound = null;
    }
  }

  private async queryContinuousTasks(
    ctx: common.UIAbilityContext
  ): Promise<backgroundTaskManager.ContinuousTaskInfo[] | null> {
    try {
      const list = await backgroundTaskManager.getAllContinuousTasks(ctx, true);
      return Array.isArray(list) ? list : [];
    } catch (e) {
      return null;
    }
  }

  private findMatchingTask(
    tasks: backgroundTaskManager.ContinuousTaskInfo[]
  ): backgroundTaskManager.ContinuousTaskInfo | null {
    if (tasks.length === 0) {
      return null;
    }
    if (this.bgTaskId !== null) {
      for (let i = 0; i < tasks.length; i++) {
        if (tasks[i].continuousTaskId === this.bgTaskId) {
          return tasks[i];
        }
      }
      return null;
    }
    return tasks[0];
  }

  private handleBgTaskSuspend(info: backgroundTaskManager.ContinuousTaskSuspendInfo): void {
    const sid = this.activeSessionId;
    if (!this.isBgSessionCurrent(sid)) {
      return;
    }
    const eventId = typeof info.continuousTaskId === 'number' ? info.continuousTaskId : null;
    if (this.bgTaskId !== null && eventId !== null && eventId !== this.bgTaskId) {
      hilog.info(
        LOG_DOMAIN,
        LOG_TAG,
        'cast_bg_suspend_stale sid=%{public}s eventId=%{public}d currentId=%{public}d',
        sid,
        eventId,
        this.bgTaskId
      );
      return;
    }
    if (this.bgTaskId === null) {
      const ctx = this.context;
      if (ctx !== null) {
        this.queryContinuousTasks(ctx).then((tasks: backgroundTaskManager.ContinuousTaskInfo[] | null) => {
          if (!this.isBgSessionCurrent(sid)) {
            return;
          }
          if (tasks !== null) {
            const matched = this.findMatchingTask(tasks);
            if (matched !== null && !matched.suspendState) {
              this.bgTaskId = matched.continuousTaskId;
              this.bgState = 'active';
              return;
            }
          }
          this.applyBgSuspend(sid, info);
        }).catch(() => {});
        return;
      }
    }
    this.applyBgSuspend(sid, info);
  }

  private applyBgSuspend(sid: string, info: backgroundTaskManager.ContinuousTaskSuspendInfo): void {
    this.bgLastSuspendReason = info.suspendReason;
    this.bgState = info.suspendState ? 'suspended' : 'active';
    hilog.warn(
      LOG_DOMAIN,
      LOG_TAG,
      'cast_bg_suspend sid=%{public}s taskId=%{public}d state=%{public}s reason=%{public}d',
      sid,
      info.continuousTaskId,
      info.suspendState ? 'suspended' : 'active',
      info.suspendReason
    );
  }

  private handleBgTaskActive(info: backgroundTaskManager.ContinuousTaskActiveInfo): void {
    const sid = this.activeSessionId;
    if (!this.isBgSessionCurrent(sid)) {
      return;
    }
    const eventId = typeof info.id === 'number' ? info.id : null;
    if (this.bgTaskId !== null && eventId !== null && eventId !== this.bgTaskId) {
      hilog.info(
        LOG_DOMAIN,
        LOG_TAG,
        'cast_bg_active_stale sid=%{public}s eventId=%{public}d currentId=%{public}d',
        sid,
        eventId,
        this.bgTaskId
      );
      return;
    }
    if (this.bgTaskId === null && eventId !== null) {
      this.bgTaskId = eventId;
    }
    this.bgHasRunningTask = true;
    this.bgOwnerSessionId = sid;
    this.bgState = 'active';
    hilog.info(
      LOG_DOMAIN,
      LOG_TAG,
      'cast_bg_active sid=%{public}s taskId=%{public}d',
      sid,
      eventId !== null ? eventId : -1
    );
  }

  private handleBgTaskCancel(info: backgroundTaskManager.ContinuousTaskCancelInfo): void {
    const sid = this.activeSessionId;
    if (!this.isBgSessionCurrent(sid)) {
      return;
    }
    const eventId = typeof info.id === 'number' ? info.id : null;
    if (this.bgTaskId !== null && eventId !== null && eventId !== this.bgTaskId) {
      hilog.info(
        LOG_DOMAIN,
        LOG_TAG,
        'cast_bg_cancel_stale sid=%{public}s eventId=%{public}d currentId=%{public}d',
        sid,
        eventId,
        this.bgTaskId
      );
      return;
    }
    if (this.bgTaskId === null) {
      const ctx = this.context;
      if (ctx !== null) {
        this.queryContinuousTasks(ctx).then((tasks: backgroundTaskManager.ContinuousTaskInfo[] | null) => {
          if (!this.isBgSessionCurrent(sid)) {
            return;
          }
          if (tasks !== null && tasks.length > 0) {
            const matched = tasks[0];
            this.bgTaskId = matched.continuousTaskId;
            this.bgHasRunningTask = true;
            this.bgState = matched.suspendState ? 'suspended' : 'active';
            return;
          }
          this.applyBgCancel(sid, info);
        }).catch(() => {});
        return;
      }
    }
    this.applyBgCancel(sid, info);
  }

  private applyBgCancel(sid: string, info: backgroundTaskManager.ContinuousTaskCancelInfo): void {
    this.bgLastCancelReason = info.reason;
    this.bgLastCancelDetailedReason = info.detailedReason !== undefined ? info.detailedReason : null;
    const userCancelled = isUserCancelReason(info.reason, info.detailedReason);
    if (userCancelled) {
      this.bgUserCancelled = true;
    }
    this.bgHasRunningTask = false;
    this.bgTaskId = null;
    this.bgState = 'cancelled';
    hilog.warn(
      LOG_DOMAIN,
      LOG_TAG,
      'cast_bg_cancel sid=%{public}s taskId=%{public}d reason=%{public}d detailed=%{public}d user=%{public}s',
      sid,
      info.id,
      info.reason,
      info.detailedReason !== undefined ? info.detailedReason : -1,
      userCancelled ? '1' : '0'
    );
  }

  private async stopBackgroundTaskByIdOrGlobal(
    ctx: common.UIAbilityContext,
    taskId: number | null,
    allowGlobalFallback: boolean
  ): Promise<void> {
    if (taskId !== null) {
      try {
        await backgroundTaskManager.stopBackgroundRunning(ctx, taskId);
        return;
      } catch (e) {
        if (!allowGlobalFallback || this.currentSessionNeedsBg) {
          return;
        }
      }
    }
    if (!allowGlobalFallback || this.currentSessionNeedsBg) {
      return;
    }
    try {
      await backgroundTaskManager.stopBackgroundRunning(ctx);
    } catch (e) {
      // 忽略释放失败
    }
  }

  private async startRawBackgroundTask(
    sessionId: string,
    ctx: common.UIAbilityContext,
    agent: WantAgent
  ): Promise<BackgroundStartResult> {
    try {
      const notif = await backgroundTaskManager.startBackgroundRunning(
        ctx,
        ['audioPlayback', 'multiDeviceConnection'],
        agent
      );
      const taskId = notif !== undefined && notif !== null && typeof notif.continuousTaskId === 'number'
        ? notif.continuousTaskId
        : null;
      return { taskId: taskId };
    } catch (multiErr) {
      if (!this.isBgSessionCurrent(sessionId) || this.bgUserCancelled) {
        throw new Error('后台申请已取消');
      }
      hilog.warn(
        LOG_DOMAIN,
        LOG_TAG,
        'cast_bg_mode_fallback sid=%{public}s err=%{public}s',
        sessionId,
        formatSafeErrorCode(multiErr)
      );
      await backgroundTaskManager.startBackgroundRunning(
        ctx,
        backgroundTaskManager.BackgroundMode.AUDIO_PLAYBACK,
        agent
      );
      const tasks = await this.queryContinuousTasks(ctx);
      let discoveredId: number | null = null;
      if (tasks !== null && tasks.length > 0) {
        discoveredId = tasks[0].continuousTaskId;
      }
      return { taskId: discoveredId };
    }
  }

  private async handleLateBackgroundStart(sessionId: string, taskId: number | null): Promise<void> {
    const ctx = this.context;
    if (this.isBgSessionCurrent(sessionId)) {
      if (this.bgUserCancelled) {
        if (ctx !== null) {
          await this.stopBackgroundTaskByIdOrGlobal(ctx, taskId, false);
        }
        return;
      }
      if (this.bgHasRunningTask && this.bgTaskId !== null && taskId !== null && taskId !== this.bgTaskId) {
        if (ctx !== null) {
          await this.stopBackgroundTaskByIdOrGlobal(ctx, taskId, false);
        }
        return;
      }
      this.bgOwnerSessionId = sessionId;
      this.bgTaskId = taskId;
      this.bgHasRunningTask = true;
      this.bgState = 'active';
      hilog.info(
        LOG_DOMAIN,
        LOG_TAG,
        'cast_bg_late_takeover sid=%{public}s taskId=%{public}d',
        sessionId,
        taskId !== null ? taskId : -1
      );
      return;
    }

    // 晚到任务不再归属当前会话：由创建者按 taskId 精准清理，严禁无 ID 全局停止误伤新任务
    if (ctx !== null) {
      // 普通直连也不持有后台任务。当前没有保活需求时才允许回收无编号任务。
      const canGlobal = !this.currentSessionNeedsBg;
      if (taskId !== null && taskId === this.bgTaskId && this.currentSessionNeedsBg) {
        return;
      }
      await this.stopBackgroundTaskByIdOrGlobal(ctx, taskId, canGlobal);
    }
    if (!this.currentSessionNeedsBg && this.castAvSession !== null) {
      await this.releaseCastAvSession();
    }
  }

  /** 本地中转或 AirPlay 投屏期间申请多设备/音视频后台保活，避免息屏/切后台被挂起导致电视断流 */
  private async acquireBackgroundTask(sessionId: string = ''): Promise<void> {
    const sid = sessionId.length > 0 ? sessionId : this.activeSessionId;
    if (!this.isBgSessionCurrent(sid)) {
      return;
    }
    const ctx = this.context;
    if (ctx === null) {
      this.bgState = 'failed';
      return;
    }
    this.ensureBgListenersRegistered();

    // 若同 Ability 已持有活跃/暂停的连续任务，先核对真实状态再决定复用还是重申
    if (this.bgHasRunningTask && this.bgState !== 'cancelled' && this.bgState !== 'failed') {
      const tasks = await this.queryContinuousTasks(ctx);
      if (!this.isBgSessionCurrent(sid)) {
        return;
      }
      if (tasks === null) {
        this.bgOwnerSessionId = sid;
        if (this.bgState !== 'suspended') {
          this.bgState = 'active';
        }
        return;
      }
      const matched = this.findMatchingTask(tasks);
      if (matched !== null) {
        this.bgOwnerSessionId = sid;
        this.bgTaskId = matched.continuousTaskId;
        this.bgState = matched.suspendState ? 'suspended' : 'active';
        return;
      }
      this.bgHasRunningTask = false;
      this.bgTaskId = null;
    }

    let agent: WantAgent;
    try {
      agent = await this.buildLaunchWantAgent(ctx);
    } catch (e) {
      if (this.isBgSessionCurrent(sid)) {
        this.bgState = 'failed';
      }
      hilog.warn(
        LOG_DOMAIN,
        LOG_TAG,
        'cast_bg_agent_failed sid=%{public}s err=%{public}s',
        sid,
        formatSafeErrorCode(e)
      );
      return;
    }
    if (!this.isBgSessionCurrent(sid)) {
      return;
    }

    const rawStart: Promise<BackgroundStartResult> = this.startRawBackgroundTask(sid, ctx, agent);
    const raced = await raceWithTimeout<BackgroundStartResult>(rawStart, this.bgStartTimeoutMs);

    if (raced.status === 'timeout') {
      if (this.isBgSessionCurrent(sid)) {
        this.bgState = 'failed';
      }
      hilog.warn(LOG_DOMAIN, LOG_TAG, 'cast_bg_start_timeout sid=%{public}s', sid);
      rawStart.then((res: BackgroundStartResult) => {
        this.enqueueBgTask(async () => {
          await this.handleLateBackgroundStart(sid, res.taskId);
        });
      }).catch(() => {});
      return;
    }

    if (raced.status === 'rejected') {
      if (this.isBgSessionCurrent(sid)) {
        this.bgState = 'failed';
      }
      hilog.warn(
        LOG_DOMAIN,
        LOG_TAG,
        'cast_bg_start_failed sid=%{public}s err=%{public}s',
        sid,
        raced.error !== undefined ? formatSafeErrorCode(raced.error) : 'unknown'
      );
      return;
    }

    const taskId = raced.value !== undefined ? raced.value.taskId : null;
    if (!this.isBgSessionCurrent(sid)) {
      await this.handleLateBackgroundStart(sid, taskId);
      return;
    }

    this.bgOwnerSessionId = sid;
    this.bgTaskId = taskId;
    this.bgHasRunningTask = true;
    this.bgState = 'active';
    hilog.info(
      LOG_DOMAIN,
      LOG_TAG,
      'cast_bg_start_ok sid=%{public}s taskId=%{public}d',
      sid,
      taskId !== null ? taskId : -1
    );
  }

  private async releaseBackgroundTask(expectedTaskId: number | null = null): Promise<void> {
    const taskIdToStop = expectedTaskId !== null ? expectedTaskId : this.bgTaskId;
    const hadTask = this.bgHasRunningTask || taskIdToStop !== null;
    if (!hadTask) {
      return;
    }
    const ctx = this.context;
    if (expectedTaskId === null || expectedTaskId === this.bgTaskId) {
      this.bgHasRunningTask = false;
      this.bgTaskId = null;
      this.bgOwnerSessionId = '';
      if (!this.currentSessionNeedsBg) {
        this.bgState = 'unused';
      }
    }
    if (ctx === null) {
      return;
    }
    const allowGlobal = !this.currentSessionNeedsBg;
    await this.stopBackgroundTaskByIdOrGlobal(ctx, taskIdToStop, allowGlobal);
  }

  private async startBackgroundProtection(
    sessionId: string,
    title: string,
    deviceName: string
  ): Promise<void> {
    if (!this.isBgSessionCurrent(sessionId)) {
      return;
    }
    this.bgStartInFlight = true;
    try {
      const avPromise: Promise<void> = this.activateCastAvSession(sessionId, title, deviceName);
      const avRaced = await raceWithTimeout<void>(avPromise, this.avSessionTimeoutMs);

      if (avRaced.status === 'timeout') {
        if (this.isBgSessionCurrent(sessionId)) {
          this.bgState = 'failed';
        }
        hilog.warn(LOG_DOMAIN, LOG_TAG, 'cast_avsession_timeout sid=%{public}s', sessionId);
        avPromise.then(() => {
          this.enqueueBgTask(async () => {
            if (this.isBgSessionCurrent(sessionId)) {
              if (!this.bgHasRunningTask && !this.bgUserCancelled &&
                (this.bgState === 'failed' || this.bgState === 'pending')) {
                this.bgState = 'pending';
                await this.acquireBackgroundTask(sessionId);
              }
            } else if (!this.currentSessionNeedsBg) {
              await this.releaseCastAvSession();
            }
          });
        }).catch(() => {});
        return;
      }

      if (avRaced.status === 'rejected') {
        if (this.isBgSessionCurrent(sessionId)) {
          this.bgState = 'failed';
        }
        return;
      }

      if (!this.isBgSessionCurrent(sessionId)) {
        if (!this.currentSessionNeedsBg) {
          await this.releaseCastAvSession();
        }
        return;
      }

      await this.acquireBackgroundTask(sessionId);
    } finally {
      this.bgStartInFlight = false;
    }
  }

  private async releaseBackgroundResourcesIfUnneeded(): Promise<void> {
    if (this.currentSessionNeedsBg && this.activeSessionId.length > 0) {
      return;
    }
    const taskIdSnapshot = this.bgTaskId;
    await this.releaseBackgroundTask(taskIdSnapshot);
    if (this.currentSessionNeedsBg && this.activeSessionId.length > 0) {
      return;
    }
    await this.releaseCastAvSession();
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
    headers?: Record<string, string>,
    startSeconds: number = 0
  ): Promise<PlayResult> {
    const device = this.devices.get(deviceId);
    if (device === undefined) {
      throw new Error('电视不在设备列表中，请重新搜索');
    }

    const opGen = ++this.sessionGeneration;
    const sessionId = util.generateRandomUUID(true);
    const prevSessionId = this.activeSessionId;
    if (prevSessionId.length > 0) {
      this.recordEndInfo(prevSessionId, 'switch');
    }
    // 立即使旧会话失效，防止旧会话在途异步回调继续获取后台资源
    this.activeSessionId = '';
    this.desiredSessionId = sessionId;
    this.desiredDeviceId = device.id;

    const start = this.enqueueControl<PlayResult>(async (): Promise<PlayResult> => {
      if (opGen !== this.sessionGeneration) {
        throw new Error('投屏已取消');
      }

      if (this.activeDevice !== null) {
        if (this.activeDevice.id === device.id) {
          // 同一台电视切流/跳转进度：只停旧中转，不发 Stop，避免电视退出播放界面
          this.stopAirPlayHeartbeat();
          await this.relay.stop();
        } else {
          await this.stopActiveDeviceOnly();
        }
      }

      if (opGen !== this.sessionGeneration) {
        throw new Error('投屏已取消');
      }

      let tvUrl = url;
      let usedRelay = false;
      let lanIp = '';
      const hasCustomHeaders = headers !== undefined && Object.keys(headers).length > 0;
      const isAirPlayHls = contentType.toLowerCase().indexOf('mpegurl') >= 0;
      const urlNoQuery = url.toLowerCase().split('?')[0];
      const isLocalHlsToTs = !isAirPlayHls && urlNoQuery.endsWith('.m3u8');
      const isHls = isAirPlayHls;
      const isPanHttps = url.startsWith('https://') && (
        url.indexOf('.quark.cn') >= 0 ||
        url.indexOf('.uc.cn') >= 0 ||
        url.indexOf('.ucweb.com') >= 0 ||
        url.indexOf('.115.com') >= 0 ||
        url.indexOf('.115cdn.') >= 0
      );
      const preferAirPlay = device.airplayUrl.length > 0 && isAirPlayHls;
      const needsAirPlayHttpsRelay = preferAirPlay && url.startsWith('https://');

      // 默认「电视直连」（mode === 'direct' 或 'auto'），
      // 显式选择 'relay'、携带网盘自定义请求头、网盘 HTTPS 直链、AirPlay HTTPS HLS
      // 或手机本地 HLS→TS 拼流（video/mpeg + .m3u8）时均走手机本地中转（0 云流量）
      if (mode === 'relay' || hasCustomHeaders || isPanHttps || needsAirPlayHttpsRelay || isLocalHlsToTs) {
        try {
          lanIp = await getLocalIpv4();
          if (opGen !== this.sessionGeneration) {
            throw new Error('投屏已取消');
          }
          if (lanIp.length === 0) {
            throw new Error('未获取到手机局域网 IP，请确认已连接 Wi-Fi');
          }
          await this.relay.start(url, contentType, headers, startSeconds);
          if (opGen !== this.sessionGeneration) {
            await this.relay.stop();
            throw new Error('投屏已取消');
          }
          tvUrl = this.relay.getLocalUrl(lanIp);
          usedRelay = true;
        } catch (err) {
          await this.relay.stop();
          if (opGen !== this.sessionGeneration) {
            throw new Error('投屏已取消');
          }
          throw new Error('本地中转启动失败：' + errorMessage(err));
        }
      }

      const transport: CastTransportType = deriveTransport(
        usedRelay,
        isHls,
        hasCustomHeaders,
        contentType,
        url
      );

      try {
        hilog.info(
          LOG_DOMAIN,
          LOG_TAG,
          'cast_play sid=%{public}s proto=%{public}s mode=%{public}s transport=%{public}s',
          sessionId,
          preferAirPlay ? 'airplay' : 'dlna',
          usedRelay ? 'relay' : 'direct',
          transport
        );
        if (preferAirPlay) {
          await airplayPlay(device.airplayUrl, tvUrl, sessionId, 0);
        } else {
          await playOnDevice(device, tvUrl, title, protocolInfo);
        }
      } catch (err) {
        if (usedRelay) {
          await this.relay.stop();
        }
        throw new Error(errorMessage(err));
      }

      // 在途取消复核：若 playOnDevice/airplayPlay 期间已被 stop 或切换到其他设备，立即清理不提交会话
      if (opGen !== this.sessionGeneration) {
        if (usedRelay) {
          await this.relay.stop();
        }
        if (this.desiredDeviceId !== device.id) {
          try {
            if (preferAirPlay && device.airplayUrl.length > 0) {
              await airplayStop(device.airplayUrl, sessionId);
            } else {
              await stopDevice(device);
            }
          } catch (e) {
            // 忽略取消时的停止失败
          }
        }
        throw new Error('投屏已取消');
      }

      const needsBg = usedRelay || preferAirPlay;
      this.activeDevice = device;
      this.activeSessionId = sessionId;
      this.desiredSessionId = sessionId;
      this.relayMode = usedRelay;
      this.usingAirPlay = preferAirPlay;
      this.airplaySessionId = preferAirPlay ? sessionId : '';
      this.currentTransport = transport;
      this.currentSessionNeedsBg = needsBg;
      this.currentSessionDeviceName = device.name;
      this.currentTitle = title;
      this.currentSessionLanIp = lanIp;
      this.lastPosition = undefined;
      this.lastSampledAt = undefined;
      this.lastWriteAt = undefined;
      this.lastPendingBytes = undefined;
      this.lastFault = undefined;
      this.bgUserCancelled = false;
      this.bgReacquireAttempted = false;
      this.bgLastSuspendReason = null;
      this.bgLastCancelReason = null;
      this.bgLastCancelDetailedReason = null;

      if (preferAirPlay) {
        this.startAirPlayHeartbeat();
      } else {
        this.stopAirPlayHeartbeat();
      }

      if (needsBg) {
        this.bgState = 'pending';
        // 异步串行激活 AVSession 与后台保活，绝不阻塞 play() 返回给网页
        this.enqueueBgTask(async () => {
          await this.startBackgroundProtection(sessionId, title, device.name);
        });
      } else {
        this.bgState = 'unused';
        this.enqueueBgTask(async () => {
          await this.releaseBackgroundResourcesIfUnneeded();
        });
      }

      const result: PlayResult = {
        mode: usedRelay ? 'relay' : 'direct',
        sessionId: sessionId,
      };
      return result;
    });

    // 在控制队列外清理，避免在 play 内等待排在自己之后的 stop。
    try {
      return await start;
    } catch (err) {
      if (opGen === this.sessionGeneration) {
        await this.stopWithReason(sessionId, 'error');
      }
      throw err instanceof Error ? err : new Error(errorMessage(err));
    }
  }

  private async stopActiveDeviceOnly(): Promise<void> {
    this.stopAirPlayHeartbeat();
    const device = this.activeDevice;
    const wasAirPlay = this.usingAirPlay;
    const airplaySid = this.airplaySessionId;
    this.activeDevice = null;
    this.relayMode = false;
    this.usingAirPlay = false;
    this.airplaySessionId = '';
    await this.relay.stop();
    if (device !== null) {
      try {
        if (wasAirPlay && device.airplayUrl.length > 0) {
          await airplayStop(device.airplayUrl, airplaySid);
        } else {
          await stopDevice(device);
        }
      } catch (e) {
        // 电视可能已断开/关机，停止失败不阻塞清理
      }
    }
  }

  async stop(sessionId?: string): Promise<void> {
    await this.stopWithReason(sessionId, 'user');
  }

  private async stopWithReason(sessionId: string | undefined, reason: CastStopReason): Promise<void> {
    // 传入 sessionId 时只允许停止匹配当前活跃或在途的会话，避免旧请求误停新会话
    if (sessionId !== undefined && sessionId.length > 0) {
      if (sessionId !== this.activeSessionId && sessionId !== this.desiredSessionId) {
        return;
      }
    }

    const endingSid = this.activeSessionId.length > 0 ? this.activeSessionId : this.desiredSessionId;
    const stopGen = ++this.sessionGeneration;
    if (endingSid.length > 0) {
      this.recordEndInfo(endingSid, reason);
    }
    this.activeSessionId = '';
    this.desiredSessionId = '';
    this.desiredDeviceId = '';
    this.currentSessionNeedsBg = false;
    this.bgState = 'unused';

    await this.enqueueControl<void>(async (): Promise<void> => {
      if (stopGen !== this.sessionGeneration) {
        return;
      }
      await this.stopActiveDeviceOnly();
      this.currentTransport = 'direct';
      this.currentSessionDeviceName = '';
      this.currentSessionLanIp = '';
      this.lastPosition = undefined;
      this.lastSampledAt = undefined;
      this.lastWriteAt = undefined;
      this.lastPendingBytes = undefined;
      this.lastFault = undefined;

      const releasePromise = this.enqueueBgTask(async () => {
        await this.releaseBackgroundResourcesIfUnneeded();
      });
      // 若后台启动正在等待系统响应（如延迟 AVSession 激活），不阻塞 stop 返回，由创建者在唤醒后自行清理
      if (!this.bgStartInFlight) {
        await releasePromise;
      }
    });
  }

  /** 控制器销毁：停止投屏并成对解绑全部后台任务事件监听 */
  async dispose(): Promise<void> {
    await this.stopWithReason(undefined, 'dispose');
    this.unregisterBgListeners();
  }

  onAppBackground(): void {
    this.isInBackground = true;
    if (this.activeSessionId.length > 0) {
      hilog.info(
        LOG_DOMAIN,
        LOG_TAG,
        'cast_app_background sid=%{public}s bg=%{public}s transport=%{public}s',
        this.activeSessionId,
        this.bgState,
        this.currentTransport
      );
    }
  }

  async onAppForeground(): Promise<void> {
    this.isInBackground = false;
    const sessionId = this.activeSessionId;
    if (sessionId.length === 0 || this.activeDevice === null) {
      return;
    }
    const lastWriteAge = this.lastWriteAt !== undefined ? Math.max(0, Date.now() - this.lastWriteAt) : -1;
    hilog.info(
      LOG_DOMAIN,
      LOG_TAG,
      'cast_app_foreground sid=%{public}s bg=%{public}s transport=%{public}s lastWriteAgeMs=%{public}d pendingBytes=%{public}d',
      sessionId,
      this.bgState,
      this.currentTransport,
      lastWriteAge,
      this.lastPendingBytes !== undefined ? this.lastPendingBytes : -1
    );

    // 1. 核对局域网 IP
    if (this.relayMode) {
      try {
        const ip = await getLocalIpv4();
        if (this.activeSessionId !== sessionId) {
          return;
        }
        if (ip.length === 0) {
          this.lastFault = 'offline';
          hilog.warn(LOG_DOMAIN, LOG_TAG, 'cast_lan_ip_lost sid=%{public}s', sessionId);
        } else if (this.currentSessionLanIp.length > 0 && ip !== this.currentSessionLanIp) {
          this.lastFault = 'offline';
          hilog.warn(LOG_DOMAIN, LOG_TAG, 'cast_lan_ip_changed sid=%{public}s', sessionId);
        } else if (this.lastFault === 'offline') {
          this.lastFault = undefined;
        }
      } catch (e) {
        // 忽略 IP 探测失败
      }
    }

    // 2. 核对电视状态
    let tvPlaying = false;
    try {
      const pos = await this.getPosition();
      if (this.activeSessionId !== sessionId) {
        return;
      }
      const upper = pos.state.toUpperCase();
      if (upper !== 'STOPPED' && upper !== 'NO_MEDIA_PRESENT') {
        this.lastPosition = pos.position;
        this.lastSampledAt = Date.now();
      }
      if (upper === 'PLAYING' || upper === 'TRANSITIONING' || upper === 'PAUSED_PLAYBACK') {
        tvPlaying = true;
      }
    } catch (e) {
      if (this.activeSessionId !== sessionId) {
        return;
      }
    }

    // 3. 核对后台保活任务状态：暂停态等恢复事件，任务缺失且非用户取消时同一会话最多重申一次
    if (!this.currentSessionNeedsBg) {
      return;
    }
    const ctx = this.context;
    let taskConfirmedMissing = false;
    if (ctx !== null) {
      const tasks = await this.queryContinuousTasks(ctx);
      if (!this.isBgSessionCurrent(sessionId)) {
        return;
      }
      if (tasks !== null) {
        const matched = this.findMatchingTask(tasks);
        if (matched !== null) {
          this.bgTaskId = matched.continuousTaskId;
          this.bgHasRunningTask = true;
          this.bgOwnerSessionId = sessionId;
          this.bgState = matched.suspendState ? 'suspended' : 'active';
          return;
        }
        this.bgHasRunningTask = false;
        this.bgTaskId = null;
        if (this.bgState === 'active') {
          this.bgState = 'cancelled';
        }
        taskConfirmedMissing = true;
      }
    }

    if (!taskConfirmedMissing) {
      if (this.bgState === 'suspended' || this.bgState === 'active' || this.bgState === 'pending') {
        return;
      }
      taskConfirmedMissing = this.bgState === 'cancelled' || this.bgState === 'failed';
    }

    if (
      taskConfirmedMissing &&
      tvPlaying &&
      !this.bgUserCancelled &&
      !this.bgReacquireAttempted &&
      this.isBgSessionCurrent(sessionId)
    ) {
      this.bgReacquireAttempted = true;
      this.bgState = 'pending';
      hilog.info(LOG_DOMAIN, LOG_TAG, 'cast_bg_reacquire_once sid=%{public}s', sessionId);
      const title = this.currentTitle;
      const deviceName = this.currentSessionDeviceName;
      this.enqueueBgTask(async () => {
        await this.startBackgroundProtection(sessionId, title, deviceName);
      });
    }
  }

  /** 读取原生健康快照（不触发电视 SOAP 请求） */
  getCastHealth(sessionId: string): CastHealth {
    if (
      sessionId.length === 0 ||
      this.activeSessionId.length === 0 ||
      this.activeDevice === null ||
      sessionId !== this.activeSessionId
    ) {
      throw new Error('投屏会话已结束或不匹配');
    }
    const health: CastHealth = {
      sessionId: this.activeSessionId,
      background: this.bgState,
      transport: this.currentTransport,
    };
    if (this.lastWriteAt !== undefined) {
      health.lastWriteAt = this.lastWriteAt;
    }
    if (this.lastPendingBytes !== undefined) {
      health.pendingBytes = this.lastPendingBytes;
    }
    if (this.lastFault !== undefined) {
      health.fault = this.lastFault;
    }
    if (this.lastPosition !== undefined) {
      health.position = this.lastPosition;
    }
    if (this.lastSampledAt !== undefined) {
      health.sampledAt = this.lastSampledAt;
    }
    return health;
  }

  /** 预留给任务 3：记录中转写入与队列指标 */
  updateRelayHealth(
    sessionId: string,
    lastWriteAt?: number,
    pendingBytes?: number,
    fault?: CastFaultType
  ): void {
    if (sessionId.length === 0 || sessionId !== this.activeSessionId) {
      return;
    }
    if (lastWriteAt !== undefined) {
      this.lastWriteAt = lastWriteAt;
    }
    if (pendingBytes !== undefined) {
      this.lastPendingBytes = pendingBytes;
    }
    if (fault !== undefined) {
      this.lastFault = fault;
    }
  }

  /** 预留给任务 4：读取最近一次会话结束原因（含锁屏媒体控制主动停止） */
  getLastEndInfo(): CastSessionEndInfo | null {
    return this.lastEndInfo;
  }

  async getPosition(): Promise<CastPosition> {
    const device = this.activeDevice;
    const sid = this.activeSessionId;
    if (device === null) {
      throw new Error('当前没有正在投屏的设备');
    }
    const pos = this.usingAirPlay && device.airplayUrl.length > 0
      ? await airplayGetPosition(device.airplayUrl, this.airplaySessionId)
      : await getDevicePosition(device);
    if (sid.length > 0 && sid === this.activeSessionId) {
      const upper = pos.state.toUpperCase();
      if (upper !== 'STOPPED' && upper !== 'NO_MEDIA_PRESENT') {
        this.lastPosition = pos.position;
        this.lastSampledAt = Date.now();
      }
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
    this.syncAvPlaybackState(true);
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
    this.syncAvPlaybackState(false);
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

  getActiveSessionId(): string {
    return this.activeSessionId;
  }
}
