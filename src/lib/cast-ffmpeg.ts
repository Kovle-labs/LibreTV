import { execFileSync, spawn, type ChildProcessByStdio } from 'node:child_process';
import { Readable } from 'node:stream';

/**
 * HLS → MPEG-TS 转封装（投屏给只支持 DLNA 的电视用）。
 *
 * 只做 `-c copy`（不重新编码）：CPU 开销低，画质无损；
 * 若源是电视不支持的编码（如 HEVC/AC3），需要另行转码，不在本期范围。
 */

export const FFMPEG_FIRST_CHUNK_TIMEOUT_MS = 15_000;

const hlsExtraFlagsCache = new Map<string, string[]>();

/**
 * 探测当前 ffmpeg 版本支持的 HLS 扩展名放行参数（每个 ffmpeg 路径只探测一次）：
 * - FFmpeg 7.1+/8.x（Alpine 镜像）新增了 -allowed_segment_extensions，未放行会拒绝对
 *   /api/cast/stream?token=... 分片的拉取；
 * - 部分版本有 -extension_picky，关闭后可兼容无后缀或伪装后缀（如 .jpg 分片）的片源；
 * - 旧版 ffmpeg 不认识这些选项，不能盲目传参，必须按 -h demuxer=hls 输出按需启用。
 */
export function parseHlsExtraFlags(helpOutput: string): string[] {
  const flags: string[] = [];
  if (helpOutput.includes('-allowed_segment_extensions')) {
    flags.push('-allowed_segment_extensions', 'ALL');
  }
  if (helpOutput.includes('-extension_picky')) {
    flags.push('-extension_picky', '0');
  }
  return flags;
}

function detectHlsExtraFlags(ffmpegPath: string): string[] {
  const cached = hlsExtraFlagsCache.get(ffmpegPath);
  if (cached) return cached;
  try {
    const out = execFileSync(ffmpegPath, ['-hide_banner', '-h', 'demuxer=hls'], {
      encoding: 'utf8',
      timeout: 3000,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const flags = parseHlsExtraFlags(out);
    hlsExtraFlagsCache.set(ffmpegPath, flags);
    return flags;
  } catch {
    return [];
  }
}

export interface FfmpegRemuxArgsOptions {
  /** 直播流模式：不限速（上游已是实时流，加 -readrate 会导致时间戳抖动卡顿/延迟累积），也不传 -ss */
  live?: boolean;
}

export function buildFfmpegRemuxArgs(
  inputUrl: string,
  extraHlsFlags: string[] = [],
  startSeconds = 0,
  options: FfmpegRemuxArgsOptions = {}
): string[] {
  const live = Boolean(options.live);
  const safeStart =
    !live && Number.isFinite(startSeconds) && startSeconds > 0
      ? Math.min(Math.floor(startSeconds), 86_400)
      : 0;
  const args: string[] = [
    '-hide_banner',
    '-loglevel', 'error',
    '-nostdin',
  ];
  if (!live) {
    // 点播：先突发输出 25 秒填满电视解码缓冲，随后按最高 2.5x 速率供给（配合 TCP 背压），
    // 既避免无上限拉爆上游/中转内存，又保证公网抖动后电视能快速回血不至于卡在 1x 反复缓冲
    args.push('-readrate', '2.5', '-readrate_initial_burst', '25');
  }
  args.push(
    // 纵深防御：即使清单里混入未重写的 URL，也禁止 ffmpeg 走 file/https 等协议
    '-protocol_whitelist', 'http,tcp,crypto',
    // 站内重写后的分片与 AES-128 密钥地址均为 /api/cast/stream?token=...（无 .ts/.key 后缀），
    // ffmpeg HLS 解复用器默认会按扩展名拦截，需显式放行（上游安全由站内代理的 SSRF 校验保证）
    '-allowed_extensions', 'ALL',
    ...extraHlsFlags,
    // 上游分片静默卡死时让 ffmpeg 超时退出，避免进程无限挂起
    '-rw_timeout', '15000000',
  );
  if (safeStart > 0) {
    // 放在 -i 之前：HLS 解复用器会直接跳到目标分片，无需下载前面已看过的内容
    args.push('-ss', String(safeStart));
  }
  args.push(
    '-i', inputUrl,
    '-c', 'copy',
    '-f', 'mpegts',
    'pipe:1',
  );
  return args;
}

export type FfmpegRemuxProcess = ChildProcessByStdio<null, Readable, Readable>;

export function spawnFfmpegRemux(
  inputUrl: string,
  ffmpegPath = process.env.CAST_FFMPEG_PATH?.trim() || 'ffmpeg',
  startSeconds = 0,
  options: FfmpegRemuxArgsOptions = {}
): FfmpegRemuxProcess {
  const extraFlags = detectHlsExtraFlags(ffmpegPath);
  return spawn(ffmpegPath, buildFfmpegRemuxArgs(inputUrl, extraFlags, startSeconds, options), {
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

export type OpenRemuxResult =
  | { ok: true; stream: ReadableStream<Uint8Array>; kill: () => void }
  | { ok: false; status: number; message: string };

interface OpenRemuxOptions {
  timeoutMs?: number;
  spawnFn?: (inputUrl: string, startSeconds?: number, options?: FfmpegRemuxArgsOptions) => FfmpegRemuxProcess;
  signal?: AbortSignal;
  startSeconds?: number;
  live?: boolean;
}

/**
 * 启动 ffmpeg 并等到首块输出（或启动失败）再返回，保证调用方能给出正确的 HTTP 状态码。
 * 拿到首块后交回 ReadableStream（带背压），客户端取消 / 请求中断时 kill 子进程。
 */
export async function openFfmpegRemux(
  inputUrl: string,
  options: OpenRemuxOptions = {}
): Promise<OpenRemuxResult> {
  const timeoutMs = options.timeoutMs ?? FFMPEG_FIRST_CHUNK_TIMEOUT_MS;
  const live = Boolean(options.live);
  const startSeconds = live ? 0 : (options.startSeconds ?? 0);
  const spawnFn =
    options.spawnFn ??
    ((url: string, start?: number, argsOpts?: FfmpegRemuxArgsOptions) =>
      spawnFfmpegRemux(url, undefined, start ?? 0, argsOpts));
  const child = spawnFn(inputUrl, startSeconds, { live });

  let stderr = '';
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk: string) => {
    stderr = (stderr + chunk).slice(-4000);
  });

  let killed = false;
  const kill = () => {
    if (killed) return;
    killed = true;
    try {
      child.kill('SIGKILL');
    } catch {
      /* 进程可能已退出 */
    }
  };

  const first = await new Promise<
    { ok: true; chunk: Buffer } | { ok: false; status: number; message: string }
  >((resolve) => {
    let settled = false;
    const finish = (
      value: { ok: true; chunk: Buffer } | { ok: false; status: number; message: string }
    ) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };
    const timer = setTimeout(() => {
      kill();
      finish({ ok: false, status: 504, message: 'ffmpeg 启动超时（未输出数据）' });
    }, timeoutMs);

    // 客户端提前断开时立即终止 ffmpeg（拿到首块后该监听仍然有效，继续负责后续中断）
    const signal = options.signal;
    if (signal) {
      if (signal.aborted) {
        kill();
        finish({ ok: false, status: 499, message: '请求已取消' });
      } else {
        signal.addEventListener('abort', () => {
          kill();
          finish({ ok: false, status: 499, message: '请求已取消' });
        }, { once: true });
      }
    }

    child.stdout.once('data', (chunk: Buffer) => {
      // 暂停流出，稍后 unshift 回缓冲区并交给 Readable.toWeb 消费（保留背压）
      child.stdout.pause();
      finish({ ok: true, chunk });
    });
    child.once('error', (err: NodeJS.ErrnoException) => {
      const notFound = err.code === 'ENOENT';
      finish({
        ok: false,
        status: notFound ? 503 : 502,
        message: notFound ? '服务器未安装 ffmpeg，无法投屏 HLS 源' : `ffmpeg 启动失败: ${err.message}`,
      });
    });
    child.once('exit', (code, signal) => {
      const detail = stderr.trim();
      finish({
        ok: false,
        status: 502,
        message: `ffmpeg 退出（${code ?? signal ?? 'unknown'}）${detail ? `: ${detail}` : ''}`,
      });
    });
  });

  if (!first.ok) {
    kill();
    return first;
  }

  child.stdout.unshift(first.chunk);
  const stream = Readable.toWeb(child.stdout) as unknown as ReadableStream<Uint8Array>;
  child.stdout.once('close', kill);
  return { ok: true, stream, kill };
}
