const test = require('node:test');
const assert = require('node:assert/strict');
const { loadEts } = require('./load-ets.cjs');

const flushMicrotasks = () => new Promise((resolve) => setImmediate(resolve));

function createControllerHarness(overrides = {}) {
  let uuidSeq = 0;
  const logs = [];
  const bgListeners = new Map();
  const bgOffCalls = [];
  const bgStartCalls = [];
  const bgStopCalls = [];
  let bgTasks = [];
  let localIp = '192.168.1.10';
  let avSessionSeq = 0;
  const createdAvSessions = [];

  const relayState = {
    startCalls: [],
    stopCalls: 0,
    startGate: null,
  };

  class MockLocalRelay {
    async start(url, contentType, headers) {
      relayState.startCalls.push({ url, contentType, headers });
      if (overrides.onRelayStart) {
        await overrides.onRelayStart(url, contentType, headers);
      }
    }
    async stop() {
      relayState.stopCalls += 1;
      if (overrides.onRelayStop) {
        await overrides.onRelayStop();
      }
    }
    getLocalUrl(ip) {
      return `http://${ip}:18080/r/test.ts`;
    }
  }

  const dlnaCalls = {
    play: [],
    stop: 0,
    position: { position: 42, duration: 3600, state: 'PLAYING' },
  };

  const airplayCalls = {
    play: [],
    stop: [],
    position: { position: 15, duration: 1800, state: 'PLAYING' },
  };

  const mockBgTaskManager = {
    BackgroundMode: { AUDIO_PLAYBACK: 2, MULTI_DEVICE_CONNECTION: 6 },
    ContinuousTaskCancelReason: {
      USER_CANCEL: 1,
      SYSTEM_CANCEL: 2,
      USER_CANCEL_REMOVE_NOTIFICATION: 3,
      SYSTEM_CANCEL_AUDIO_PLAYBACK_NOT_RUNNING: 6,
    },
    ContinuousTaskDetailedCancelReason: {
      USER_CANCEL_REMOVE_NOTIFICATION: 3,
      SYSTEM_CANCEL_AUDIO_PLAYBACK_NOT_RUNNING: 6,
    },
    on(event, cb) {
      bgListeners.set(event, cb);
    },
    off(event, cb) {
      bgOffCalls.push({ event, cb, matched: bgListeners.get(event) === cb });
      if (bgListeners.get(event) === cb) {
        bgListeners.delete(event);
      }
    },
    async startBackgroundRunning(ctx, modeOrModes, agent) {
      bgStartCalls.push({ ctx, modeOrModes, agent });
      if (overrides.onStartBg) {
        return await overrides.onStartBg(ctx, modeOrModes, agent);
      }
      const id = 100 + bgStartCalls.length;
      if (Array.isArray(modeOrModes)) {
        bgTasks = [{ continuousTaskId: id, suspendState: false }];
        return { slotType: 0, contentType: 0, notificationId: id, continuousTaskId: id };
      }
      bgTasks = [{ continuousTaskId: id, suspendState: false }];
      return undefined;
    },
    async stopBackgroundRunning(ctx, taskId) {
      bgStopCalls.push({ ctx, taskId });
      if (overrides.onStopBg) {
        return await overrides.onStopBg(ctx, taskId);
      }
      if (typeof taskId === 'number') {
        bgTasks = bgTasks.filter((t) => t.continuousTaskId !== taskId);
      } else {
        bgTasks = [];
      }
    },
    async getAllContinuousTasks(ctx, includeSuspended) {
      if (overrides.onGetAllTasks) {
        return await overrides.onGetAllTasks(ctx, includeSuspended);
      }
      return bgTasks.slice();
    },
  };

  const mockAvSession = {
    PlaybackState: { PLAYBACK_STATE_PLAY: 2, PLAYBACK_STATE_PAUSE: 3 },
    async createAVSession(ctx, tag, type) {
      if (overrides.onCreateAvSession) {
        return await overrides.onCreateAvSession(ctx, tag, type);
      }
      const id = ++avSessionSeq;
      const handlers = new Map();
      const s = {
        id,
        handlers,
        activated: false,
        deactivated: false,
        destroyed: false,
        async setLaunchAbility() {},
        async setAVMetadata() {},
        async activate() {
          if (overrides.onActivateAvSession) {
            await overrides.onActivateAvSession(s);
          }
          s.activated = true;
        },
        async setAVPlaybackState() {},
        async deactivate() {
          s.deactivated = true;
        },
        async destroy() {
          s.destroyed = true;
        },
        on(evt, cb) {
          handlers.set(evt, cb);
        },
        off(evt) {
          handlers.delete(evt);
        },
      };
      createdAvSessions.push(s);
      return s;
    },
  };

  const mockAbilityKit = {
    wantAgent: {
      OperationType: { START_ABILITY: 2 },
      WantAgentFlags: { UPDATE_PRESENT_FLAG: 1 },
      async getWantAgent(info) {
        return { info };
      },
    },
  };

  const logSink = (level) => (_domain, _tag, fmt, ...args) => {
    logs.push({ level, fmt, args, text: [fmt, ...args.map(String)].join(' ') });
  };

  const exports = loadEts('harmony/entry/src/main/ets/services/CastController.ets', {
    '@kit.ArkTS': {
      util: {
        generateRandomUUID: () => `s${++uuidSeq}`,
      },
    },
    '@kit.PerformanceAnalysisKit': {
      hilog: {
        info: logSink('info'),
        warn: logSink('warn'),
        error: logSink('error'),
      },
    },
    './NetUtils': {
      getLocalIpv4: async () => (overrides.getLocalIpv4 ? await overrides.getLocalIpv4() : localIp),
      errorMessage: (e) => (e && e.message ? e.message : String(e)),
    },
    './DlnaClient': {
      playOnDevice: async (...args) => {
        dlnaCalls.play.push(args);
        if (overrides.onDlnaPlay) {
          await overrides.onDlnaPlay(...args);
        }
      },
      stopDevice: async () => {
        dlnaCalls.stop += 1;
        if (overrides.onDlnaStop) {
          await overrides.onDlnaStop();
        }
      },
      getDevicePosition: async () => {
        if (overrides.onGetPosition) {
          return await overrides.onGetPosition();
        }
        return dlnaCalls.position;
      },
      pauseDevice: async () => {},
      resumeDevice: async () => {},
      seekDevice: async () => {},
      getDeviceVolume: async () => ({ volume: 50, muted: false }),
      setDeviceVolume: async () => {},
      setDeviceMute: async () => {},
    },
    './AirPlayClient': {
      airplayPlay: async (...args) => {
        airplayCalls.play.push(args);
        if (overrides.onAirPlayPlay) {
          await overrides.onAirPlayPlay(...args);
        }
      },
      airplayStop: async (...args) => {
        airplayCalls.stop.push(args);
      },
      airplayGetPosition: async () => airplayCalls.position,
      airplayPause: async () => {},
      airplayResume: async () => {},
      airplaySeek: async () => {},
    },
    './LocalRelay': { LocalRelay: MockLocalRelay },
    '@kit.AbilityKit': mockAbilityKit,
    '@kit.AVSessionKit': { avSession: mockAvSession },
    '@kit.BackgroundTasksKit': { backgroundTaskManager: mockBgTaskManager },
    '@kit.ArkData': {},
    './SsdpDiscovery': { discoverDevices: async () => [] },
  });

  const controller = new exports.CastController();
  const mockCtx = { abilityInfo: { bundleName: 'com.libretv.test' } };
  controller.setContext(mockCtx);
  controller.devices.set('tv', {
    id: 'tv',
    name: 'LivingRoomSecretTV',
    controlUrl: 'http://192.168.1.20:8080/ctl',
    renderingControlUrl: '',
    location: 'http://192.168.1.20:8080/desc.xml',
    airplayUrl: '',
  });
  controller.devices.set('tv-airplay', {
    id: 'tv-airplay',
    name: 'KonkaSecretTV',
    controlUrl: 'http://192.168.1.21:8080/ctl',
    renderingControlUrl: '',
    location: 'http://192.168.1.21:8080/desc.xml',
    airplayUrl: 'http://192.168.1.21:7200',
  });

  return {
    controller,
    mockCtx,
    logs,
    bgListeners,
    bgOffCalls,
    bgStartCalls,
    bgStopCalls,
    setBgTasks(next) {
      bgTasks = next;
    },
    setLocalIp(ip) {
      localIp = ip;
    },
    relayState,
    dlnaCalls,
    airplayCalls,
    createdAvSessions,
  };
}

test('停止后的激活回调不能重新申请后台任务', async () => {
  const gate = Promise.withResolvers();
  const starts = [];
  const { CastController } = loadEts('harmony/entry/src/main/ets/services/CastController.ets', {
    '@kit.ArkTS': { util: { generateRandomUUID: () => 's1' } },
    '@kit.PerformanceAnalysisKit': { hilog: { info() {}, warn() {} } },
    './NetUtils': { getLocalIpv4: async () => '192.168.1.10', errorMessage: String },
    './DlnaClient': { playOnDevice: async () => {}, stopDevice: async () => {} },
    './LocalRelay': {
      LocalRelay: class {
        async start() {}
        async stop() {}
        getLocalUrl() {
          return 'http://tv.test/r';
        }
      },
    },
    '@kit.AbilityKit': {},
    '@kit.AVSessionKit': {},
    '@kit.BackgroundTasksKit': {},
    '@kit.ArkData': {},
    './SsdpDiscovery': {},
    './AirPlayClient': {},
  });
  const c = new CastController();
  c.devices.set('tv', { id: 'tv', name: 'TV', airplayUrl: '' });
  c.activateCastAvSession = () => gate.promise;
  c.acquireBackgroundTask = async () => {
    starts.push('start');
  };
  await c.play('tv', 'https://media.test/a', 'demo', 'video/mpeg', 'http-get:*:video/mpeg:*', 'relay');
  await c.stop();
  gate.resolve();
  await flushMicrotasks();
  assert.deepEqual(starts, []);
});

test('非阻塞起投返回 sessionId，健康快照立即显示 pending 且激活后转为 active', async () => {
  const avGate = Promise.withResolvers();
  const h = createControllerHarness({
    onActivateAvSession: () => avGate.promise,
  });

  const playRes = await h.controller.play(
    'tv',
    'https://media.test/api/cast/stream?token=secret123',
    'Demo',
    'video/mpeg',
    'http-get:*:video/mpeg:*',
    'relay'
  );
  assert.equal(playRes.mode, 'relay');
  assert.equal(playRes.sessionId, 's1');

  const pendingHealth = h.controller.getCastHealth('s1');
  assert.equal(pendingHealth.sessionId, 's1');
  assert.equal(pendingHealth.background, 'pending');
  assert.equal(pendingHealth.transport, 'ts');

  avGate.resolve();
  await flushMicrotasks();
  await flushMicrotasks();

  const activeHealth = h.controller.getCastHealth('s1');
  assert.equal(activeHealth.background, 'active');
  assert.equal(h.bgStartCalls.length, 1);

  assert.throws(() => h.controller.getCastHealth('wrong-id'));
});

test('启动在途取消：play 等待起播期间调用 stop 不能提交会话或申请后台任务', async () => {
  const dlnaGate = Promise.withResolvers();
  const h = createControllerHarness({
    onDlnaPlay: () => dlnaGate.promise,
  });

  const playPromise = h.controller.play(
    'tv',
    'https://media.test/api/cast/stream?token=secret',
    'Demo',
    'video/mpeg',
    'http-get:*:video/mpeg:*',
    'relay'
  );

  await flushMicrotasks();
  const stopPromise = h.controller.stop();
  dlnaGate.resolve();

  await assert.rejects(() => playPromise);
  await stopPromise;
  await flushMicrotasks();

  assert.equal(h.controller.isCasting(), false);
  assert.equal(h.bgStartCalls.length, 0);
  assert.ok(h.relayState.stopCalls >= 1);
});

test('快速切流：旧会话延迟激活与晚到后台申请不得覆盖或误伤新任务', async () => {
  const firstStartGate = Promise.withResolvers();
  let startCount = 0;
  const h = createControllerHarness({
    onStartBg: async (_ctx, modes) => {
      startCount += 1;
      if (startCount === 1) {
        await firstStartGate.promise;
        return { slotType: 0, contentType: 0, notificationId: 101, continuousTaskId: 101 };
      }
      return { slotType: 0, contentType: 0, notificationId: 202, continuousTaskId: 202 };
    },
  });
  h.controller.bgStartTimeoutMs = 20;

  const r1 = await h.controller.play(
    'tv',
    'https://media.test/api/cast/stream?token=a',
    'Ep1',
    'video/mpeg',
    'http-get:*:video/mpeg:*',
    'relay'
  );
  assert.equal(r1.sessionId, 's1');

  // 等待 s1 的 startBackgroundRunning 超时并上报 failed，但电视仍保持播放
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(h.controller.getCastHealth('s1').background, 'failed');
  assert.equal(h.controller.isCasting(), true);

  // 快速切换到 s2（同设备中转），s2 获取到 taskId=202
  const r2 = await h.controller.play(
    'tv',
    'https://media.test/api/cast/stream?token=b',
    'Ep2',
    'video/mpeg',
    'http-get:*:video/mpeg:*',
    'relay'
  );
  assert.equal(r2.sessionId, 's2');
  await flushMicrotasks();
  await flushMicrotasks();
  assert.equal(h.controller.getCastHealth('s2').background, 'active');

  // 此时 s1 晚到的 startBackgroundRunning 才 resolve（taskId=101）
  firstStartGate.resolve();
  await flushMicrotasks();
  await flushMicrotasks();

  // s1 只能按自己的 taskId=101 清理，绝不能调用无 ID 的全局 stopBackgroundRunning(ctx) 误伤 s2(202)
  assert.equal(h.controller.getCastHealth('s2').background, 'active');
  assert.equal(
    h.bgStopCalls.some((c) => c.taskId === undefined),
    false,
    '不得执行全局 stopBackgroundRunning 误伤新任务'
  );
  assert.equal(
    h.bgStopCalls.some((c) => c.taskId === 101),
    true,
    '应按旧任务 ID 清理晚到任务'
  );

  // 旧会话的 stop(s1) 必须被忽略，不能停止 s2
  await h.controller.stop('s1');
  assert.equal(h.controller.isCasting(), true);
  assert.equal(h.controller.getCastHealth('s2').background, 'active');
});

test('异步释放不误伤：relay -> direct -> relay 快速切模式后旧释放不得停掉新任务', async () => {
  const stopBgGate = Promise.withResolvers();
  let blockedOnce = false;
  const h = createControllerHarness({
    onStopBg: async (_ctx, taskId) => {
      if (!blockedOnce) {
        blockedOnce = true;
        await stopBgGate.promise;
      }
      return undefined;
    },
  });

  await h.controller.play('tv', 'https://media.test/a', 'Ep1', 'video/mpeg', 'http-get:*:video/mpeg:*', 'relay');
  await flushMicrotasks();
  await flushMicrotasks();
  assert.equal(h.controller.getCastHealth('s1').background, 'active');

  // 切到 direct 触发异步释放，再立刻切回 relay (s3)
  await h.controller.play('tv', 'https://media.test/a', 'Ep1', 'video/mpeg', 'http-get:*:video/mpeg:*', 'direct');
  const r3 = await h.controller.play('tv', 'https://media.test/a', 'Ep1', 'video/mpeg', 'http-get:*:video/mpeg:*', 'relay');
  stopBgGate.resolve();
  await flushMicrotasks();
  await flushMicrotasks();
  await flushMicrotasks();

  assert.equal(h.controller.getCastHealth(r3.sessionId).background, 'active');
});

test('任务暂停、恢复、过期回调过滤、系统取消单次重申、用户取消不重申、销毁成对解绑', async () => {
  const h = createControllerHarness();
  await h.controller.play('tv', 'https://media.test/a', 'Ep1', 'video/mpeg', 'http-get:*:video/mpeg:*', 'relay');
  await flushMicrotasks();
  await flushMicrotasks();
  assert.equal(h.controller.getCastHealth('s1').background, 'active');
  assert.equal(h.bgStartCalls.length, 1);

  const onSuspend = h.bgListeners.get('continuousTaskSuspend');
  const onActive = h.bgListeners.get('continuousTaskActive');
  const onCancel = h.bgListeners.get('continuousTaskCancel');
  assert.equal(typeof onSuspend, 'function');
  assert.equal(typeof onActive, 'function');
  assert.equal(typeof onCancel, 'function');

  // 1. 过期 taskId=999 的取消回调被忽略
  onCancel({ id: 999, reason: 2 });
  assert.equal(h.controller.getCastHealth('s1').background, 'active');

  // 2. 当前 taskId=101 被系统暂停 -> 变为 suspended，回前台等待恢复事件不重新申请
  h.setBgTasks([{ continuousTaskId: 101, suspendState: true }]);
  onSuspend({ continuousTaskId: 101, suspendState: true, suspendReason: 6 });
  assert.equal(h.controller.getCastHealth('s1').background, 'suspended');
  await h.controller.onAppForeground();
  await flushMicrotasks();
  assert.equal(h.bgStartCalls.length, 1, '暂停态回前台不能循环重新申请');

  // 3. 系统恢复事件 -> 回到 active
  h.setBgTasks([{ continuousTaskId: 101, suspendState: false }]);
  onActive({ id: 101 });
  assert.equal(h.controller.getCastHealth('s1').background, 'active');

  // 4. 系统取消（非用户取消）-> 状态 cancelled，但电视仍在播放
  h.setBgTasks([]);
  onCancel({ id: 101, reason: 2, detailedReason: 6 });
  assert.equal(h.controller.getCastHealth('s1').background, 'cancelled');
  assert.equal(h.controller.isCasting(), true);

  // 回前台确认任务缺失且电视仍在播放 -> 最多重新申请 1 次（获得 taskId=102）
  await h.controller.onAppForeground();
  await flushMicrotasks();
  await flushMicrotasks();
  assert.equal(h.bgStartCalls.length, 2);
  assert.equal(h.controller.getCastHealth('s1').background, 'active');

  // 再次被系统取消 -> 回前台不再循环申请
  h.setBgTasks([]);
  onCancel({ id: 102, reason: 2, detailedReason: 6 });
  assert.equal(h.controller.getCastHealth('s1').background, 'cancelled');
  await h.controller.onAppForeground();
  await flushMicrotasks();
  assert.equal(h.bgStartCalls.length, 2, '同一会话最多重新申请一次');

  // 5. 新会话 s2：用户主动取消 -> 回前台绝不重新申请
  const r2 = await h.controller.play('tv', 'https://media.test/b', 'Ep2', 'video/mpeg', 'http-get:*:video/mpeg:*', 'relay');
  await flushMicrotasks();
  await flushMicrotasks();
  assert.equal(h.controller.getCastHealth(r2.sessionId).background, 'active');
  const startCountBeforeUserCancel = h.bgStartCalls.length;
  const currentTaskId = 100 + startCountBeforeUserCancel;
  h.setBgTasks([]);
  onCancel({ id: currentTaskId, reason: 1, detailedReason: 3 });
  assert.equal(h.controller.getCastHealth(r2.sessionId).background, 'cancelled');
  assert.equal(h.controller.isCasting(), true);
  await h.controller.onAppForeground();
  await flushMicrotasks();
  assert.equal(h.bgStartCalls.length, startCountBeforeUserCancel, '用户取消后回前台禁止重新申请');

  // 6. 销毁时成对解绑三个监听器
  await h.controller.dispose();
  assert.equal(h.bgOffCalls.length, 3);
  assert.equal(h.bgOffCalls.every((c) => c.matched), true);
});

test('锁屏 AVSession stop 标记主动停止原因并清理资源', async () => {
  const h = createControllerHarness();
  await h.controller.play('tv', 'https://media.test/a', 'Ep1', 'video/mpeg', 'http-get:*:video/mpeg:*', 'relay');
  await flushMicrotasks();
  await flushMicrotasks();

  assert.equal(h.createdAvSessions.length, 1);
  const stopHandler = h.createdAvSessions[0].handlers.get('stop');
  assert.equal(typeof stopHandler, 'function');

  stopHandler();
  await flushMicrotasks();
  await flushMicrotasks();

  assert.equal(h.controller.isCasting(), false);
  const endInfo = h.controller.getLastEndInfo();
  assert.ok(endInfo);
  assert.equal(endInfo.sessionId, 's1');
  assert.equal(endInfo.reason, 'lockscreen');
  assert.equal(endInfo.intentional, true);
  assert.equal(h.createdAvSessions[0].destroyed, true);
});

test('日志脱敏：CastController 与 AirPlayClient 不输出完整 URL、令牌、Cookie 或设备名', async (t) => {
  const h = createControllerHarness();
  t.after(async () => {
    await h.controller.stop().catch(() => {});
  });
  const secretUrl = 'https://secret.quark.cn/path/video.m3u8?token=TOP_SECRET_TOKEN&sig=999';
  await h.controller.play(
    'tv-airplay',
    secretUrl,
    'Ep1',
    'application/vnd.apple.mpegurl',
    'http-get:*:application/vnd.apple.mpegurl:*',
    'relay',
    { Cookie: 'SUPER_SECRET_COOKIE=1' }
  );
  await flushMicrotasks();

  const allControllerLogs = h.logs.map((l) => l.text).join('\n');
  assert.equal(allControllerLogs.includes('secret.quark.cn'), false);
  assert.equal(allControllerLogs.includes('TOP_SECRET_TOKEN'), false);
  assert.equal(allControllerLogs.includes('SUPER_SECRET_COOKIE'), false);
  assert.equal(allControllerLogs.includes('KonkaSecretTV'), false);
  assert.equal(allControllerLogs.includes('http://192.168.1.10'), false);

  // 同时直接验证 AirPlayClient.airplayPlay 不输出完整 URL
  const airplayLogs = [];
  const { airplayPlay } = loadEts('harmony/entry/src/main/ets/services/AirPlayClient.ets', {
    '@kit.NetworkKit': {
      http: {
        RequestMethod: { GET: 'GET', POST: 'POST' },
        HttpDataType: { STRING: 0 },
        createHttp: () => ({
          async request() {
            return { responseCode: 200, result: '' };
          },
          destroy() {},
        }),
      },
    },
    '@kit.PerformanceAnalysisKit': {
      hilog: {
        info(_d, _t, fmt, ...args) {
          airplayLogs.push([fmt, ...args.map(String)].join(' '));
        },
        warn(_d, _t, fmt, ...args) {
          airplayLogs.push([fmt, ...args.map(String)].join(' '));
        },
      },
    },
  });
  await airplayPlay('http://192.168.1.21:7200', secretUrl, 'sid-anon-1', 0);
  const allAirplayLogs = airplayLogs.join('\n');
  assert.equal(allAirplayLogs.includes('secret.quark.cn'), false);
  assert.equal(allAirplayLogs.includes('TOP_SECRET_TOKEN'), false);
  assert.equal(allAirplayLogs.includes('192.168.1.21'), false);
});

test('超时后原会话仍活跃时晚到后台申请可被接管，单模式降级无 ID 时按当前任务列表核对', async () => {
  const startGate = Promise.withResolvers();
  const h = createControllerHarness({
    onStartBg: async (_ctx, modeOrModes) => {
      if (Array.isArray(modeOrModes)) {
        throw new Error('multi mode unsupported');
      }
      await startGate.promise;
      return undefined;
    },
    onGetAllTasks: async () => [],
  });
  h.controller.bgStartTimeoutMs = 20;

  const r1 = await h.controller.play('tv', 'https://media.test/a', 'Ep1', 'video/mpeg', 'http-get:*:video/mpeg:*', 'relay');
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(h.controller.getCastHealth(r1.sessionId).background, 'failed');

  // 原会话仍活跃，晚到的单模式申请完成 -> 接管为 active
  startGate.resolve();
  await flushMicrotasks();
  await flushMicrotasks();
  assert.equal(h.controller.getCastHealth(r1.sessionId).background, 'active');

  // 无 taskId 时收到 cancel 回调：先查询系统任务列表，若仍有活跃任务则判定为过期回调并接管其 taskId
  const onCancel = h.bgListeners.get('continuousTaskCancel');
  const h2 = createControllerHarness({
    onStartBg: async (_ctx, modeOrModes) => {
      if (Array.isArray(modeOrModes)) {
        throw new Error('multi mode unsupported');
      }
      return undefined;
    },
    onGetAllTasks: async () => [{ continuousTaskId: 303, suspendState: false }],
  });
  // 首次单模式降级后直接通过 getAllContinuousTasks 拿到 303
  const r2 = await h2.controller.play('tv', 'https://media.test/b', 'Ep2', 'video/mpeg', 'http-get:*:video/mpeg:*', 'relay');
  await flushMicrotasks();
  await flushMicrotasks();
  assert.equal(h2.controller.getCastHealth(r2.sessionId).background, 'active');
  // 发一个旧 ID 111 的 cancel，应被过滤
  h2.bgListeners.get('continuousTaskCancel')({ id: 111, reason: 2 });
  assert.equal(h2.controller.getCastHealth(r2.sessionId).background, 'active');
  assert.equal(typeof onCancel, 'function');
});

test('CastBridge 路由 play(返回 sessionId)、getCastHealth、stop(sessionId) 与前后台通知', async () => {
  const responses = [];
  const calls = [];
  const fakeController = {
    async play(...args) {
      calls.push({ fn: 'play', args });
      return { mode: 'relay', sessionId: 'bridge-s1' };
    },
    getCastHealth(sessionId) {
      calls.push({ fn: 'getCastHealth', sessionId });
      return { sessionId, background: 'pending', transport: 'ts' };
    },
    async stop(sessionId) {
      calls.push({ fn: 'stop', sessionId });
    },
    onAppBackground() {
      calls.push({ fn: 'onAppBackground' });
    },
    async onAppForeground() {
      calls.push({ fn: 'onAppForeground' });
    },
    async dispose() {
      calls.push({ fn: 'dispose' });
    },
  };
  const fakeWeb = {
    async runJavaScript(script) {
      responses.push(script);
    },
  };

  const bridgeMod = loadEts('harmony/entry/src/main/ets/services/CastBridge.ets', {
    '@kit.ArkWeb': {},
    '@kit.ArkTS': {
      url: {
        URL: {
          parseURL(raw) {
            return new URL(raw);
          },
        },
      },
    },
    './CastController': { CastController: class {} },
    './NetUtils': { errorMessage: (e) => (e && e.message ? e.message : String(e)) },
  });

  bridgeMod.initCastBridge(fakeController, fakeWeb);
  const bridge = new bridgeMod.CastBridge();

  bridge.request(
    JSON.stringify({
      id: 'req-1',
      method: 'play',
      params: {
        deviceId: 'tv',
        url: 'https://server.test/api/cast/stream?token=xyz',
        title: 'Demo',
        mode: 'relay',
      },
    })
  );
  bridge.request(
    JSON.stringify({
      id: 'req-2',
      method: 'getCastHealth',
      params: { sessionId: 'bridge-s1' },
    })
  );
  bridge.request(
    JSON.stringify({
      id: 'req-3',
      method: 'stop',
      params: { sessionId: 'bridge-s1' },
    })
  );
  await flushMicrotasks();
  await flushMicrotasks();

  assert.equal(calls.some((c) => c.fn === 'play'), true);
  assert.deepEqual(
    calls.find((c) => c.fn === 'getCastHealth'),
    { fn: 'getCastHealth', sessionId: 'bridge-s1' }
  );
  assert.deepEqual(
    calls.find((c) => c.fn === 'stop'),
    { fn: 'stop', sessionId: 'bridge-s1' }
  );
  assert.equal(responses.some((s) => s.includes('req-1') && s.includes('bridge-s1')), true);
  assert.equal(responses.some((s) => s.includes('req-2') && s.includes('pending')), true);

  bridgeMod.notifyCastAppBackground();
  bridgeMod.notifyCastAppForeground();
  bridgeMod.disposeCastBridge();
  await flushMicrotasks();

  assert.equal(calls.some((c) => c.fn === 'onAppBackground'), true);
  assert.equal(calls.some((c) => c.fn === 'onAppForeground'), true);
  assert.equal(calls.some((c) => c.fn === 'dispose'), true);
});

test('切流时失去局域网地址会释放旧保活，下一次投屏仍可正常启动', async (t) => {
  const h = createControllerHarness();
  t.after(() => h.controller.stop());
  const play = () => h.controller.play('tv', 'https://media.test/a', '节目', 'video/mpeg', '', 'relay');
  await play();
  await flushMicrotasks();
  assert.equal(h.controller.getCastHealth('s1').background, 'active');
  h.setLocalIp('');
  await assert.rejects(play(), /局域网 IP/);
  assert.equal(h.controller.isCasting(), false);
  assert.equal(h.bgStopCalls.length, 1);
  assert.equal(h.createdAvSessions[0].destroyed, true);
  assert.equal(h.controller.getLastEndInfo().reason, 'error');
  h.setLocalIp('192.168.1.10');
  const next = await play();
  await flushMicrotasks();
  assert.equal(h.controller.getCastHealth(next.sessionId).background, 'active');
});

test('已释放的锁屏会话迟到的停止事件不能关闭新投屏', async (t) => {
  const h = createControllerHarness();
  t.after(() => h.controller.stop());
  const play = () => h.controller.play('tv', 'https://media.test/a', '节目', 'video/mpeg', '', 'relay');
  await play();
  await flushMicrotasks();
  const stopOld = h.createdAvSessions[0].handlers.get('stop');
  await h.controller.stop();
  const next = await play();
  await flushMicrotasks();
  stopOld();
  await flushMicrotasks();
  assert.equal(h.controller.getActiveSessionId(), next.sessionId);
  assert.equal(h.controller.getCastHealth(next.sessionId).background, 'active');
});

test('系统激活失败时不向公开日志写入异常中的请求头或设备名', async (t) => {
  const h = createControllerHarness({
    onActivateAvSession: async () => { throw new Error('LivingRoomSecretTV Authorization: Bearer secret'); },
  });
  t.after(() => h.controller.stop());
  const res = await h.controller.play('tv', 'https://media.test/a', '节目', 'video/mpeg', '', 'relay');
  await flushMicrotasks();
  assert.equal(h.controller.getCastHealth(res.sessionId).background, 'failed');
  assert.ok(h.logs.some((log) => log.text.includes('cast_avsession_failed')));
  assert.ok(h.logs.every((log) => !/LivingRoomSecretTV|Bearer secret/.test(log.text)));
});

test('停止后多模式申请才失败，不再发起单模式申请', async () => {
  const pending = Promise.withResolvers();
  const h = createControllerHarness({
    onStartBg: (_ctx, modes) => Array.isArray(modes) ? pending.promise : undefined,
  });
  const res = await h.controller.play('tv', 'https://media.test/a', '节目', 'video/mpeg', '', 'relay');
  await flushMicrotasks();
  assert.equal(h.bgStartCalls.length, 1);
  await h.controller.stop(res.sessionId);
  pending.reject(new Error('不支持多模式'));
  await flushMicrotasks();
  assert.equal(h.bgStartCalls.length, 1);
});

test('切到直连后，晚到且没有任务号的申请也会被释放', async (t) => {
  const pending = Promise.withResolvers();
  const h = createControllerHarness({ onStartBg: () => pending.promise });
  t.after(() => h.controller.stop());
  await h.controller.play('tv', 'https://media.test/a', '节目', 'video/mpeg', '', 'relay');
  await flushMicrotasks();
  const res = await h.controller.play('tv', 'https://media.test/b', '节目', 'video/mpeg', '', 'direct');
  pending.resolve(undefined);
  await flushMicrotasks();
  assert.equal(h.controller.getCastHealth(res.sessionId).background, 'unused');
  assert.equal(h.bgStopCalls.length, 1);
});
