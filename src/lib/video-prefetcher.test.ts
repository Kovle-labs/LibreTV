import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { computeWindow, indexAtTime, VideoPrefetcher } from './video-prefetcher';
import { buildSegmentCacheKey, clearVideoCache } from './video-cache';
import { parseM3u8Playlist } from './m3u8-parse';
import { rewriteM3u8 } from './m3u8';

afterEach(async () => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
  await clearVideoCache();
});

describe('computeWindow', () => {
  const durations = [4, 4, 4, 4, 4]; // 总长 20s

  it('indexAtTime：累计时长定位分片', () => {
    expect(indexAtTime(durations, 0)).toBe(0);
    expect(indexAtTime(durations, 4.5)).toBe(1);
    expect(indexAtTime(durations, 100)).toBe(4);
  });

  it('有限窗口：从回看点到当前 + horizon', () => {
    // 当前 10s，回看 5s → from 覆盖 5s 处；horizon 6s → to 覆盖 16s 处
    const { fromIdx, toIdx } = computeWindow(durations, 10, 6, 5);
    expect(fromIdx).toBe(1); // 5s 落在第 2 片
    expect(toIdx).toBe(4);   // 16s 落在第 4 片末
  });

  it('horizon = 0：无限铺满到片尾', () => {
    const { fromIdx, toIdx } = computeWindow(durations, 10, 0, 5);
    expect(fromIdx).toBe(1);
    expect(toIdx).toBe(5);
  });

  it('锚点接近片尾时钳制', () => {
    const { toIdx } = computeWindow(durations, 19, 6, 5);
    expect(toIdx).toBe(5);
  });

  it('时长全缺失时按数量兜底，且不越过分片总数', () => {
    expect(computeWindow(new Array(6).fill(0), 0, 6).toIdx).toBe(6);
    // 分片数必须超过兜底上限才钉得住：否则「兜底」与「整集」结果相同，断言落空
    expect(computeWindow(new Array(300).fill(0), 0, 6).toIdx).toBe(200);
    // 无限模式（暂停黄金窗口）对这类源同样收在兜底上限，不再铺满整集
    expect(computeWindow(new Array(300).fill(0), 0, 0).toIdx).toBe(200);
  });
});

describe('VideoPrefetcher.ensure 幂等', () => {
  /** 200 片 × 5s = 1000s：前向余量判定需要窗口明显大于 FORWARD_MARGIN_SECONDS */
  const SEG_COUNT = 200;
  const SEG_BASE = 'https://cdn.example.com/';
  const M3U8_URL = `${SEG_BASE}index.m3u8`;
  const PLAYLIST = [
    '#EXTM3U',
    ...Array.from({ length: SEG_COUNT }, (_, i) => `#EXTINF:5,\n${SEG_BASE}seg${i + 1}.ts`),
  ].join('\n');
  const segUrl = (n: number) => `${SEG_BASE}seg${n}.ts`;

  function deferred() {
    let resolve = () => {};
    const promise = new Promise<void>((r) => {
      resolve = r;
    });
    return { promise, resolve };
  }

  interface MockOptions {
    /** 首次 m3u8 拉取挂起指定毫秒，制造「parsing 在途」的窗口 */
    gateM3u8Ms?: number;
    /** 分片请求全部挂起，让运行稳定停在 running 状态 */
    holdSegments?: boolean;
  }

  function makePrefetcher(opts: MockOptions = {}) {
    const m3u8Fetches = vi.fn();
    const segUrls: string[] = [];
    const hold = deferred();
    let firstM3u8 = true;
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : (input as Request).url;
      if (url.includes('.m3u8')) {
        m3u8Fetches();
        if (firstM3u8 && opts.gateM3u8Ms) {
          firstM3u8 = false;
          await new Promise((r) => setTimeout(r, opts.gateM3u8Ms));
        }
        return new Response(PLAYLIST, { status: 200 });
      }
      segUrls.push(url);
      if (opts.holdSegments) await hold.promise;
      return new Response(new ArrayBuffer(1024), { status: 200 });
    }));
    return { m3u8Fetches, segUrls, release: () => hold.resolve() };
  }

  function ensureAt(pf: VideoPrefetcher, currentTime: number) {
    pf.ensure({ m3u8Url: M3U8_URL, currentTime, episodeKey: 's:v:0', horizonSeconds: 300 });
  }

  it('parsing 期间同锚点的第二次 ensure 不 abort 刚起跑的运行', async () => {
    const { m3u8Fetches, segUrls, release } = makePrefetcher({ gateM3u8Ms: 30, holdSegments: true });
    const pf = new VideoPrefetcher();

    ensureAt(pf, 0);
    expect(pf.getStats().state).toBe('parsing');
    ensureAt(pf, 0);
    expect(m3u8Fetches).toHaveBeenCalledTimes(1);

    // 复用的是同一次运行：解析完成后照常推进到分片
    await vi.waitFor(() => expect(pf.getStats().state).toBe('running'));
    expect(m3u8Fetches).toHaveBeenCalledTimes(1);
    expect(segUrls[0]).toBe(segUrl(1));

    pf.stop();
    release();
  });

  it('parsing 期间锚点变化必须重建，且窗口按新锚点计算', async () => {
    const { m3u8Fetches, segUrls, release } = makePrefetcher({ gateM3u8Ms: 30, holdSegments: true });
    const pf = new VideoPrefetcher();

    ensureAt(pf, 0);
    // 解析在途时用户拖到 600s：沿用旧锚点会把整个窗口建在片头，且要到队列耗尽才纠正
    ensureAt(pf, 600);
    expect(m3u8Fetches).toHaveBeenCalledTimes(2);

    await vi.waitFor(() => expect(pf.getStats().state).toBe('running'));
    // 新窗口自 600 - 30（回看）= 570s 起，即第 114 片
    expect(segUrls[0]).toBe(segUrl(114));

    pf.stop();
    release();
  });

  it('running 状态的前向余量按最新播放头判定，不按建窗时的旧值', async () => {
    const { m3u8Fetches, release } = makePrefetcher({ holdSegments: true });
    const pf = new VideoPrefetcher();

    ensureAt(pf, 0);
    await vi.waitFor(() => expect(pf.getStats().state).toBe('running'));
    expect(m3u8Fetches).toHaveBeenCalledTimes(1);

    // 窗口 [0, 300]：播放头 100s 仍有 200s 前向余量 → 复用
    ensureAt(pf, 100);
    expect(m3u8Fetches).toHaveBeenCalledTimes(1);

    // 播放头 260s：余量不足 60s → 必须重建（按建窗时的 0s 判定会永远判「够用」）
    ensureAt(pf, 260);
    expect(m3u8Fetches).toHaveBeenCalledTimes(2);

    pf.stop();
    release();
  });

  it('done 状态的重复 ensure 按设计重建；换集必重建', async () => {
    const { m3u8Fetches, release } = makePrefetcher();
    const pf = new VideoPrefetcher();

    ensureAt(pf, 0);
    await vi.waitFor(() => expect(pf.getStats().state).toBe('done'));
    expect(m3u8Fetches).toHaveBeenCalledTimes(1);

    // done 后的 ensure 会重查覆盖并重建（分片已缓存的拉取在 loader 侧命中）
    ensureAt(pf, 0);
    await vi.waitFor(() => expect(pf.getStats().state).toBe('done'));
    expect(m3u8Fetches).toHaveBeenCalledTimes(2);

    // 换集：descriptor 不同 → 必须重建
    pf.ensure({ m3u8Url: M3U8_URL, currentTime: 0, episodeKey: 's:v:1', horizonSeconds: 300 });
    await vi.waitFor(() => expect(pf.getStats().state).toBe('done'));
    expect(m3u8Fetches).toHaveBeenCalledTimes(3);
    release();
  });

  it('已缓存分片直接跳过网络，不再重复拉流', async () => {
    const entries = new Map<string, Response>();
    const keyOf = (input: string | Request) => (typeof input === 'string' ? input : input.url);
    vi.stubGlobal('caches', {
      open: vi.fn(async () => ({
        match: vi.fn(async (key: string | Request) => entries.get(keyOf(key))),
        put: vi.fn(async (key: string | Request, value: Response) => { entries.set(keyOf(key), value); }),
      })),
      delete: vi.fn(async () => { entries.clear(); }),
    });
    for (let i = 1; i <= 3; i++) {
      entries.set(buildSegmentCacheKey(segUrl(i)), new Response(new ArrayBuffer(16)));
    }
    const PLAYLIST_3 = ['#EXTM3U', ...[1, 2, 3].map((n) => `#EXTINF:5,\n${segUrl(n)}`)].join('\n');
    const segmentFetches = vi.fn();
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : (input as Request).url;
      if (url.includes('.m3u8')) return new Response(PLAYLIST_3, { status: 200 });
      segmentFetches(url);
      return new Response(new ArrayBuffer(16), { status: 200 });
    }));

    const pf = new VideoPrefetcher();
    pf.ensure({ m3u8Url: M3U8_URL, currentTime: 0, episodeKey: 's:v:0', horizonSeconds: 60, lookBehindSeconds: 0 });
    await vi.waitFor(() => expect(pf.getStats().state).toBe('done'));

    expect(segmentFetches).not.toHaveBeenCalled();
    expect(pf.getStats().cached).toBe(3);
  });
});

describe('缓存 key 归一（代理形态根相对地址）', () => {
  const APP = 'https://app.example.com';
  const UPSTREAM = 'https://cdn.example.com/live/index.m3u8';
  const MANIFEST = `/api/proxy?url=${encodeURIComponent(UPSTREAM)}`;

  beforeEach(() => {
    vi.stubGlobal('document', { baseURI: `${APP}/watch` });
  });

  it('同一分片的相对形式与绝对形式收敛为同一个 key', () => {
    const rel = '/api/proxy?url=https%3A%2F%2Fcdn.example.com%2Flive%2Fseg1.ts';
    expect(buildSegmentCacheKey(rel)).toBe(buildSegmentCacheKey(`${APP}${rel}`));
  });

  it('代理回退下预取解析出的分片地址与 hls.js 解析同一行完全一致', async () => {
    // 服务端 /api/proxy 下发给播放器的正是这个改写后的 body（分片为本站根相对地址）
    const proxied = rewriteM3u8('#EXTM3U\n#EXTINF:5,\nseg1.ts', UPSTREAM);
    vi.stubGlobal('fetch', vi.fn(async () => new Response(proxied, { status: 200 })));

    const parsed = await parseM3u8Playlist(MANIFEST);
    const loaderUrl = new URL(proxied.split('\n')[2], `${APP}${MANIFEST}`).href;

    expect(parsed.segments[0].url).toBe(loaderUrl);
  });
});

describe('VideoPrefetcher 投屏停拉与取消传播', () => {
  it('停预取时中止仍在加载的清单', async () => {
    let signal: AbortSignal | null | undefined;
    vi.stubGlobal(
      'fetch',
      vi.fn((_url: string, init?: RequestInit) => {
        signal = init?.signal;
        return new Promise<Response>((_, reject) => {
          signal?.addEventListener('abort', () => reject(new Error('aborted')));
        });
      })
    );
    const pf = new VideoPrefetcher();
    pf.ensure({ m3u8Url: 'https://media.test/a.m3u8', currentTime: 0, episodeKey: 's:v:0' });
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledOnce());
    pf.stop();
    expect(signal?.aborted).toBe(true);
  });

  it('1 小时 720 个 5 秒分片源：投屏停预取后 30 秒无新增分片请求，普通暂停仍可无限预取', async () => {
    vi.useFakeTimers();
    const SEG_COUNT = 720;
    const BASE = 'https://media.test/hour/';
    const M3U8 = `${BASE}index.m3u8`;
    const PLAYLIST = [
      '#EXTM3U',
      ...Array.from({ length: SEG_COUNT }, (_, i) => `#EXTINF:5,\n${BASE}seg${i + 1}.ts`),
    ].join('\n');

    let segRequests = 0;
    let abortedRequests = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : (input as Request).url;
        if (url.includes('.m3u8')) {
          return Promise.resolve(new Response(PLAYLIST, { status: 200 }));
        }
        segRequests += 1;
        return new Promise<Response>((resolve, reject) => {
          const signal = init?.signal;
          if (signal?.aborted) {
            abortedRequests += 1;
            reject(new Error('aborted'));
            return;
          }
          const timer = setTimeout(() => {
            resolve(new Response(new ArrayBuffer(64), { status: 200 }));
          }, 220);
          signal?.addEventListener(
            'abort',
            () => {
              clearTimeout(timer);
              abortedRequests += 1;
              reject(new Error('aborted'));
            },
            { once: true }
          );
        });
      })
    );

    const pf = new VideoPrefetcher();
    // 1) 普通暂停（horizonSeconds = 0）：正常无限预取推进
    pf.ensure({ m3u8Url: M3U8, currentTime: 300, episodeKey: 's:v:0', horizonSeconds: 0 });
    await vi.advanceTimersByTimeAsync(500);
    const beforeStop = segRequests;
    expect(beforeStop).toBeGreaterThan(0);

    // 2) 投屏成功触发 stop()：已发出的请求被取消，之后 30 秒内零新增分片请求
    pf.stop();
    expect(abortedRequests).toBeGreaterThan(0);
    const atStop = segRequests;
    await vi.advanceTimersByTimeAsync(30_000);
    expect(segRequests).toBe(atStop);
    expect(pf.getStats().state).toBe('idle');

    // 3) 投屏结束后的普通暂停（horizonSeconds = 0）：仍可恢复无限预取
    pf.ensure({ m3u8Url: M3U8, currentTime: 320, episodeKey: 's:v:0', horizonSeconds: 0 });
    await vi.advanceTimersByTimeAsync(500);
    expect(segRequests).toBeGreaterThan(atStop);
    pf.stop();
  });

  it('等待节流或缓存查询期间被重建，旧任务复核 generation 与 signal 不借用新控制器', async () => {
    const PLAYLIST_A = ['#EXTM3U', '#EXTINF:5,', 'https://media.test/old1.ts', '#EXTINF:5,', 'https://media.test/old2.ts'].join('\n');
    const PLAYLIST_B = ['#EXTM3U', '#EXTINF:5,', 'https://media.test/new1.ts'].join('\n');

    let resolveCacheCheck: ((v: Response | undefined) => void) | null = null;
    const fetchedUrls: string[] = [];
    vi.stubGlobal('caches', {
      open: vi.fn(async () => ({
        match: vi.fn((key: string | Request) => {
          const url = typeof key === 'string' ? key : key.url;
          if (url.includes('old1.ts')) {
            return new Promise<Response | undefined>((resolve) => {
              resolveCacheCheck = resolve;
            });
          }
          return Promise.resolve(undefined);
        }),
        put: vi.fn(async () => {}),
      })),
      delete: vi.fn(async () => {}),
    });

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = typeof input === 'string' ? input : (input as Request).url;
        fetchedUrls.push(url);
        if (url.endsWith('/a.m3u8')) return new Response(PLAYLIST_A, { status: 200 });
        if (url.endsWith('/b.m3u8')) return new Response(PLAYLIST_B, { status: 200 });
        return new Response(new ArrayBuffer(16), { status: 200 });
      })
    );

    const pf = new VideoPrefetcher();
    pf.ensure({ m3u8Url: 'https://media.test/a.m3u8', currentTime: 0, episodeKey: 's:v:0', concurrency: 1 });
    await vi.waitFor(() => expect(resolveCacheCheck).not.toBeNull());

    // 在旧任务阻塞于缓存查询时：先 stop 再开启新一轮任务（产生新 AbortController）
    pf.stop();
    pf.ensure({ m3u8Url: 'https://media.test/b.m3u8', currentTime: 0, episodeKey: 's:v:1', concurrency: 1 });
    await vi.waitFor(() => expect(pf.getStats().state).toBe('done'));

    // 此时放行旧任务的缓存查询，旧 worker 必须识别过期，不得借用新控制器拉取 old1.ts
    resolveCacheCheck!(undefined);
    await Promise.resolve();
    await Promise.resolve();

    expect(fetchedUrls).toContain('https://media.test/new1.ts');
    expect(fetchedUrls).not.toContain('https://media.test/old1.ts');
    expect(fetchedUrls).not.toContain('https://media.test/old2.ts');
  });

  it('等待节流挂起期间被 stop 并重开，旧 worker 唤醒后不拉取旧分片', async () => {
    const PLAYLIST_A = ['#EXTM3U', '#EXTINF:5,', 'https://media.test/throttled-old.ts'].join('\n');
    const PLAYLIST_B = ['#EXTM3U', '#EXTINF:5,', 'https://media.test/throttled-new.ts'].join('\n');
    const fetchedUrls: string[] = [];

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = typeof input === 'string' ? input : (input as Request).url;
        fetchedUrls.push(url);
        if (url.endsWith('/ta.m3u8')) return new Response(PLAYLIST_A, { status: 200 });
        if (url.endsWith('/tb.m3u8')) return new Response(PLAYLIST_B, { status: 200 });
        return new Response(new ArrayBuffer(16), { status: 200 });
      })
    );

    const pf = new VideoPrefetcher();
    pf.setThrottled(true);
    pf.ensure({ m3u8Url: 'https://media.test/ta.m3u8', currentTime: 0, episodeKey: 's:v:0', concurrency: 1 });
    await vi.waitFor(() => expect(pf.getStats().state).toBe('running'));
    expect(fetchedUrls).toEqual(['https://media.test/ta.m3u8']);

    // 停掉旧任务、解除节流并启动新任务：旧 worker 被 releaseWaiters 唤醒后不得继续拉旧分片
    pf.stop();
    pf.setThrottled(false);
    pf.ensure({ m3u8Url: 'https://media.test/tb.m3u8', currentTime: 0, episodeKey: 's:v:1', concurrency: 1 });
    await vi.waitFor(() => expect(pf.getStats().state).toBe('done'));

    expect(fetchedUrls).toContain('https://media.test/throttled-new.ts');
    expect(fetchedUrls).not.toContain('https://media.test/throttled-old.ts');
  });
});

