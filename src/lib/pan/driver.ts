import type { PanEpisodeFile, PanProvider, PanStreamResult, PanVerifyResult } from '../types';

/** 识别为视频的常见扩展名（小写，不含点） */
const VIDEO_EXTENSIONS = new Set([
  'mkv',
  'mp4',
  'ts',
  'm2ts',
  'mov',
  'avi',
  'flv',
  'webm',
  'rmvb',
  'wmv',
  'm4v',
  'mpg',
  'mpeg',
]);

/** 过滤广告/宣传片的默认最小体积（20 MB） */
const MIN_VIDEO_BYTES = 20 * 1024 * 1024;

export interface PanDriver {
  readonly provider: PanProvider;
  verifyAccount(cookie: string): Promise<PanVerifyResult>;
  listShareFiles(
    shareUrl: string,
    cookie: string,
    sharePwd?: string
  ): Promise<{ title: string; files: PanEpisodeFile[] }>;
  resolvePlayStream(
    file: PanEpisodeFile,
    cookie: string,
    opts?: { tempDirName?: string; maxTempFiles?: number }
  ): Promise<PanStreamResult>;
}

/** 判断文件名是否为视频文件 */
export function isVideoFilename(filename: string): boolean {
  const idx = filename.lastIndexOf('.');
  if (idx < 0 || idx === filename.length - 1) return false;
  return VIDEO_EXTENSIONS.has(filename.slice(idx + 1).toLowerCase());
}

/**
 * 过滤掉疑似广告/宣传片的极小视频文件（< 20MB）。
 * 若所有视频都小于阈值（如短视频合集），则全部保留。
 */
export function filterAdVideos(files: PanEpisodeFile[]): PanEpisodeFile[] {
  const large = files.filter((f) => !f.size || f.size >= MIN_VIDEO_BYTES);
  return large.length > 0 ? large : files;
}

/** 从文件名或标题提取高画质标签（4K / 2160P / HDR / 杜比 / REMUX / 1080P） */
export function extractQualityTags(text: string): string[] {
  const upper = text.toUpperCase();
  const tags: string[] = [];
  if (/\b4K\b|2160P|UHD/i.test(upper)) tags.push('4K');
  else if (/1080P|FHD/i.test(upper)) tags.push('1080P');
  if (/DV|DOLBY\s*VISION|杜比视界/i.test(upper)) tags.push('杜比视界');
  else if (/HDR10\+?|HDR/i.test(upper)) tags.push('HDR');
  if (/REMUX|原盘|蓝光原盘/i.test(upper)) tags.push('原盘');
  if (/60FPS|高帧率/i.test(upper)) tags.push('60FPS');
  return tags;
}

/**
 * 从文件名提取用于自然排序的 (季号, 集号)。
 * 优先识别 S01E02、第02集、EP02 / E02，其次回退到末尾数字。
 */
export function extractEpisodeOrder(filename: string): { season: number; episode: number } | null {
  const base = filename.replace(/\.[^.]+$/, '');
  const se = base.match(/S(\d{1,2})\s*E(\d{1,4})/i);
  if (se) return { season: parseInt(se[1], 10), episode: parseInt(se[2], 10) };

  const cn = base.match(/第\s*(\d{1,4})\s*[集话話期回]/);
  if (cn) return { season: 1, episode: parseInt(cn[1], 10) };

  const ep = base.match(/(?:^|[\s._\-[])(?:EP|E)(\d{1,4})(?:$|[\s._\-\]])/i);
  if (ep) return { season: 1, episode: parseInt(ep[1], 10) };

  return null;
}

/** 按季号、集号自然排序网盘视频文件 */
export function sortPanEpisodes(files: PanEpisodeFile[]): PanEpisodeFile[] {
  return [...files].sort((a, b) => {
    const oa = extractEpisodeOrder(a.filename);
    const ob = extractEpisodeOrder(b.filename);
    if (oa && ob) {
      if (oa.season !== ob.season) return oa.season - ob.season;
      if (oa.episode !== ob.episode) return oa.episode - ob.episode;
    }
    return a.filename.localeCompare(b.filename, 'zh-Hans-CN', { numeric: true, sensitivity: 'base' });
  });
}

/** 将文件字节数格式化为易读字符串（如 6.4 GB / 850 MB） */
export function formatFileSize(bytes?: number): string {
  if (!bytes || !Number.isFinite(bytes) || bytes <= 0) return '';
  const gb = bytes / (1024 * 1024 * 1024);
  if (gb >= 1) return `${gb.toFixed(gb >= 10 ? 1 : 2)} GB`;
  const mb = bytes / (1024 * 1024);
  return `${Math.round(mb)} MB`;
}

/** 构造友好的分集显示名称（如「第 01 集 · 6.4 GB」或清洗后的文件名） */
export function formatPanEpisodeName(file: PanEpisodeFile): string {
  const order = extractEpisodeOrder(file.filename);
  const size = formatFileSize(file.size);
  let label: string;
  if (order) {
    const epStr = String(order.episode).padStart(2, '0');
    label = order.season > 1 ? `S${String(order.season).padStart(2, '0')}E${epStr}` : `第${epStr}集`;
  } else {
    label = file.filename.replace(/\.[^.]+$/, '').slice(0, 48);
  }
  return size ? `${label} · ${size}` : label;
}
