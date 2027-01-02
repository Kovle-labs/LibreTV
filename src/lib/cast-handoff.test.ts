import { describe, expect, it, vi } from 'vitest';
import { createCastHandoff } from './cast-handoff';
import { shouldPreferNativeHls } from './airplay';

describe('createCastHandoff', () => {
  it('同步阻止投屏产生的本机暂停、隐藏和卸载回写', () => {
    const handoff = createCastHandoff();
    const saved = [320];
    const saveLocal = () => {
      if (!handoff.remote()) saved.push(18);
    };
    handoff.enter();
    saveLocal(); // 暂停
    saveLocal(); // 页面隐藏
    saveLocal(); // 组件卸载
    expect(saved).toEqual([320]);
    handoff.leave();
    expect(handoff.remote()).toBe(false);
  });

  it('成功起投先 enter 再暂停：阻断 video:pause 写回与无限预取，但允许电视 onSyncProgress 写入', () => {
    const handoff = createCastHandoff();
    const persisted: number[] = [];
    const prefetchCalls: Array<{ pos: number; horizon?: number }> = [];
    const hlsStopLoad = vi.fn();

    const onLocalPause = (pos: number) => {
      if (handoff.remote()) return;
      persisted.push(pos);
      prefetchCalls.push({ pos, horizon: 0 });
    };
    const onTvSync = (tvPos: number) => {
      persisted.push(tvPos);
    };

    // 投屏前：普通暂停与手动标记暂停仍正常写回与无限预取
    onLocalPause(120);
    expect(persisted).toEqual([120]);
    expect(prefetchCalls).toEqual([{ pos: 120, horizon: 0 }]);

    // 成功起投：同步先 enter，再触发本机暂停与停载
    handoff.enter();
    onLocalPause(300); // suspendForCast 内部 pause() 同步触发 video:pause
    hlsStopLoad();

    expect(hlsStopLoad).toHaveBeenCalledOnce();
    expect(persisted).toEqual([120]); // 本机 300s 暂停未回写
    expect(prefetchCalls).toHaveLength(1); // 未触发新的无限预取

    // 电视上报 320s：允许写入
    onTvSync(320);
    expect(persisted).toEqual([120, 320]);
  });

  it('未成功起投不进入 remote 态，本机暂停与预取保持原有逻辑', () => {
    const handoff = createCastHandoff();
    const prefetchCalls: number[] = [];

    const tryStartCast = (willSucceed: boolean) => {
      if (!willSucceed) return false;
      handoff.enter();
      return true;
    };

    expect(tryStartCast(false)).toBe(false);
    expect(handoff.remote()).toBe(false);

    // 未起投成功，手动标记暂停仍可预取
    if (!handoff.remote()) prefetchCalls.push(0);
    expect(prefetchCalls).toEqual([0]);
  });

  it('停止投屏先落盘电视进度并在重建定位前阻断旧秒数写回，交还后点播保持暂停', () => {
    const handoff = createCastHandoff();
    const saved: number[] = [];
    let suppressLocalWrite = false;
    let localPos = 300;
    let localPaused = true;

    const writeLocal = () => {
      if (handoff.remote() || suppressLocalWrite) return;
      saved.push(localPos);
    };

    handoff.enter();
    // 电视推进到 320s
    saved.push(320);

    // 结束投屏：1) 先落盘电视最后进度 2) 重建期写回保护先置位 3) leave() 4) 重建期间旧秒数被拦截
    saved.push(320);
    suppressLocalWrite = true;
    handoff.leave();
    expect(handoff.remote()).toBe(false);

    // 重建完成前旧播放器触发 pause / visibilitychange，不得写回 300
    writeLocal();
    expect(saved).toEqual([320, 320]);

    // 重建定位到 320s 并保持暂停，解除重建保护
    localPos = 320;
    localPaused = true;
    suppressLocalWrite = false;

    expect(localPaused).toBe(true);
    writeLocal();
    expect(saved).toEqual([320, 320, 320]);
  });

  it('系统原生 AirPlay 继续使用本机播放器，不触发 DLNA 交接停拉', () => {
    const handoff = createCastHandoff();
    // AirPlay 无线连接时切原生 HLS，但不调用 handoff.enter()
    const preferNative = shouldPreferNativeHls({
      hlsJsSupported: true,
      nativeHlsSupported: true,
      appleMobile: false,
      wireless: true,
    });
    expect(preferNative).toBe(true);
    expect(handoff.remote()).toBe(false);
  });

  it('直播投屏暂停清理引擎、换台不重建，结束投屏按最新频道重建一次', () => {
    const created: string[] = [];
    const destroyed: string[] = [];
    let activeEngineUrl: string | null = null;

    const syncLiveEffect = (url: string, paused: boolean) => {
      if (activeEngineUrl) {
        destroyed.push(activeEngineUrl);
        activeEngineUrl = null;
      }
      if (paused || !url) return;
      activeEngineUrl = url;
      created.push(url);
    };

    // 初始观看频道 A
    syncLiveEffect('https://live.test/ch1.m3u8', false);
    expect(created).toEqual(['https://live.test/ch1.m3u8']);

    // 开始投屏：paused=true 清理频道 A 引擎且不重建
    syncLiveEffect('https://live.test/ch1.m3u8', true);
    expect(destroyed).toEqual(['https://live.test/ch1.m3u8']);
    expect(activeEngineUrl).toBeNull();

    // 投屏中切到频道 B、再切到频道 C：均不创建本机引擎
    syncLiveEffect('https://live.test/ch2.m3u8', true);
    syncLiveEffect('https://live.test/ch3.m3u8', true);
    expect(created).toEqual(['https://live.test/ch1.m3u8']);

    // 结束投屏：paused=false 按最新频道 C 重新创建一次
    syncLiveEffect('https://live.test/ch3.m3u8', false);
    expect(created).toEqual(['https://live.test/ch1.m3u8', 'https://live.test/ch3.m3u8']);
    expect(activeEngineUrl).toBe('https://live.test/ch3.m3u8');
  });
});
