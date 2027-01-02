import type { PanEpisodeFile, PanHlsVariant, PanStreamResult, PanVerifyResult } from '../types';
import { filterAdVideos, isVideoFilename, sortPanEpisodes, type PanDriver } from './driver';

const QUARK_DRIVE_API = 'https://drive-pc.quark.cn/1/clouddrive';
const QUARK_ACCOUNT_API = 'https://pan.quark.cn/account/info?fr=pc&platform=pc';

export const QUARK_USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) quark-cloud-drive/2.5.20 Chrome/100.0.4896.160 Electron/18.3.5.4-b478491100 Safari/537.36 Channel/pckk_other_ch';
export const QUARK_REFERER = 'https://pan.quark.cn/';

const DEFAULT_TEMP_DIR = 'LibreTV_Temp';
const DEFAULT_MAX_TEMP_FILES = 10;
const MAX_SHARE_DEPTH = 3;
const MAX_SHARE_DIRS = 30;
const TASK_POLL_LIMIT = 15;
const TASK_POLL_INTERVAL_MS = 800;

interface QuarkApiEnvelope<T> {
  status?: number;
  code?: number;
  message?: string;
  data?: T;
}

interface QuarkShareFileItem {
  fid: string;
  file_name: string;
  dir?: boolean;
  size?: number;
  share_fid_token?: string;
  updated_at?: number;
}

/** 从夸克分享链接解析出 pwdId 和可选提取码（锚定官方域名，防止伪造路径） */
export function parseQuarkShareUrl(rawUrl: string): { pwdId: string; passcode?: string } | null {
  const trimmed = (rawUrl || '').trim();
  const match = trimmed.match(/^https:\/\/pan\.quark\.cn\/s\/([a-zA-Z0-9]+)/i);
  if (!match) return null;
  let passcode: string | undefined;
  try {
    const u = new URL(trimmed);
    const pwd = u.searchParams.get('pwd')?.trim();
    if (pwd) passcode = pwd;
  } catch {
    // 忽略非标准 URL（如带提取码文本）
  }
  return { pwdId: match[1], passcode };
}

function quarkHeaders(cookie: string, isJson = true): Record<string, string> {
  const h: Record<string, string> = {
    'User-Agent': QUARK_USER_AGENT,
    Referer: QUARK_REFERER,
    Origin: 'https://pan.quark.cn',
    Cookie: cookie.trim(),
    Accept: 'application/json, text/plain, */*',
  };
  if (isJson) h['Content-Type'] = 'application/json';
  return h;
}

async function quarkRequest<T>(
  url: string,
  cookie: string,
  init?: { method?: 'GET' | 'POST'; body?: unknown; timeoutMs?: number }
): Promise<T> {
  const method = init?.method ?? 'GET';
  const res = await fetch(url, {
    method,
    headers: quarkHeaders(cookie, method === 'POST'),
    body: method === 'POST' ? JSON.stringify(init?.body ?? {}) : undefined,
    signal: AbortSignal.timeout(init?.timeoutMs ?? 12_000),
  });
  if (res.status === 401 || res.status === 403) {
    throw new Error('夸克 Cookie 已过期或触发风控，请重新获取');
  }
  const text = await res.text();
  let json: QuarkApiEnvelope<T>;
  try {
    json = JSON.parse(text) as QuarkApiEnvelope<T>;
  } catch {
    throw new Error(`夸克接口返回异常 (HTTP ${res.status})`);
  }
  if (!res.ok || (json.code !== undefined && json.code !== 0)) {
    const msg = json.message || `夸克接口错误 (code=${json.code ?? res.status})`;
    if (/登录|cookie|未授权|过期/i.test(msg)) {
      throw new Error('夸克 Cookie 已过期，请在设置中重新填写');
    }
    throw new Error(msg);
  }
  if (json.data === undefined) {
    throw new Error('夸克接口未返回有效数据');
  }
  return json.data;
}

async function ensureTempDir(cookie: string, dirName: string): Promise<string> {
  const listUrl = `${QUARK_DRIVE_API}/file/sort?pr=ucpro&fr=pc&pdir_fid=0&_page=1&_size=100&_fetch_total=1&_sort=file_type:asc,updated_at:desc`;
  const data = await quarkRequest<{ list?: QuarkShareFileItem[] }>(listUrl, cookie);
  const existing = (data.list || []).find((f) => f.dir && f.file_name === dirName);
  if (existing) return existing.fid;

  const created = await quarkRequest<{ fid?: string }>(`${QUARK_DRIVE_API}/file?pr=ucpro&fr=pc`, cookie, {
    method: 'POST',
    body: {
      pdir_fid: '0',
      file_name: dirName,
      dir_path: '',
      dir_init_lock: false,
    },
  });
  if (!created.fid) throw new Error('创建夸克临时目录失败');
  return created.fid;
}

async function listDirFiles(cookie: string, pdirFid: string): Promise<QuarkShareFileItem[]> {
  const url = `${QUARK_DRIVE_API}/file/sort?pr=ucpro&fr=pc&pdir_fid=${encodeURIComponent(pdirFid)}&_page=1&_size=100&_fetch_total=1&_sort=updated_at:desc`;
  const data = await quarkRequest<{ list?: QuarkShareFileItem[] }>(url, cookie);
  return data.list || [];
}

async function pollTask(cookie: string, taskId: string): Promise<string> {
  for (let i = 0; i < TASK_POLL_LIMIT; i++) {
    const url = `${QUARK_DRIVE_API}/task?pr=ucpro&fr=pc&task_id=${encodeURIComponent(taskId)}&retry_index=${i}`;
    const data = await quarkRequest<{
      status?: number;
      save_as?: { save_as_top_fids?: string[] };
    }>(url, cookie);
    if (data.status === 2) {
      const fid = data.save_as?.save_as_top_fids?.[0];
      if (!fid) throw new Error('转存完成但未返回文件 ID');
      return fid;
    }
    if (data.status === 3) {
      throw new Error('夸克转存任务失败（可能是空间不足或分享已失效）');
    }
    await new Promise((r) => setTimeout(r, TASK_POLL_INTERVAL_MS));
  }
  throw new Error('夸克转存超时，请稍后重试');
}

async function cleanupOverflowFiles(
  cookie: string,
  tempDirFid: string,
  keepFid: string,
  maxFiles: number
): Promise<void> {
  // 严格校验整数上限，防止 NaN / 非法值导致 kept < NaN 恒 false 从而误删全部文件
  const limit =
    typeof maxFiles === 'number' && Number.isInteger(maxFiles) && maxFiles >= 1 && maxFiles <= 100
      ? maxFiles
      : DEFAULT_MAX_TEMP_FILES;
  const items = await listDirFiles(cookie, tempDirFid);
  const filesOnly = items.filter((it) => !it.dir);
  if (filesOnly.length <= limit) return;

  // listDirFiles 按 updated_at:desc 返回，尾部是最旧的；确保不删当前正在播的 keepFid
  const sorted = [...filesOnly].sort((a, b) => (b.updated_at || 0) - (a.updated_at || 0));
  const toDelete: string[] = [];
  let kept = 0;
  for (const item of sorted) {
    if (item.fid === keepFid || kept < limit) {
      kept++;
    } else {
      toDelete.push(item.fid);
    }
  }
  if (toDelete.length === 0) return;

  await quarkRequest(`${QUARK_DRIVE_API}/file/delete?pr=ucpro&fr=pc`, cookie, {
    method: 'POST',
    body: { action_type: 2, filelist: toDelete, exclude_fids: [] },
  });
}

const RESOLUTION_RANK: Record<string, number> = {
  '4k': 60,
  '2k': 50,
  super: 40,
  high: 30,
  low: 20,
  normal: 10,
};

function formatResolutionLabel(resolution?: string, height?: number): string {
  const res = (resolution || '').toLowerCase();
  if ((height && height >= 2160) || res === '4k') return '4K';
  if ((height && height >= 1440) || res === '2k') return '2K';
  if ((height && height >= 1080) || res === 'super') return '1080P';
  if ((height && height >= 720) || res === 'high') return '720P';
  if ((height && height >= 480) || res === 'low') return '480P';
  if (height && height > 0) return `${height}P`;
  if (res === 'normal') return '流畅';
  return res ? res.toUpperCase() : '默认';
}

async function fetchHlsVariants(cookie: string, fid: string): Promise<PanHlsVariant[]> {
  try {
    const data = await quarkRequest<{
      video_list?: Array<{
        resolution?: string;
        video_info?: { url?: string; width?: number; height?: number };
      }>;
    }>(`${QUARK_DRIVE_API}/file/v2/play?pr=ucpro&fr=pc`, cookie, {
      method: 'POST',
      body: {
        fid,
        resolutions: 'normal,low,high,super,2k,4k',
        supports: 'fmp4,m3u8',
      },
      timeoutMs: 8_000,
    });
    const raw = (data.video_list || []).filter((v) => Boolean(v.video_info?.url));
    if (raw.length === 0) return [];
    // 按分辨率高度与清晰度权重从高到低排序，并按 url/label 去重
    raw.sort((a, b) => {
      const hDiff = (b.video_info?.height || 0) - (a.video_info?.height || 0);
      if (hDiff !== 0) return hDiff;
      return (
        (RESOLUTION_RANK[(b.resolution || '').toLowerCase()] || 0) -
        (RESOLUTION_RANK[(a.resolution || '').toLowerCase()] || 0)
      );
    });
    const variants: PanHlsVariant[] = [];
    const seenUrls = new Set<string>();
    const seenLabels = new Set<string>();
    for (const item of raw) {
      const url = item.video_info?.url?.trim();
      if (!url || seenUrls.has(url)) continue;
      const height = item.video_info?.height;
      const width = item.video_info?.width;
      const resolution = (item.resolution || '').toLowerCase() || (height ? `${height}p` : 'default');
      const label = formatResolutionLabel(resolution, height);
      if (seenLabels.has(label)) continue;
      seenUrls.add(url);
      seenLabels.add(label);
      variants.push({ resolution, label, width, height, url });
    }
    return variants;
  } catch {
    return [];
  }
}

export const quarkDriver: PanDriver = {
  provider: 'quark',

  async verifyAccount(cookie: string): Promise<PanVerifyResult> {
    const cleaned = (cookie || '').trim();
    if (!cleaned) return { ok: false, error: '请填写夸克网盘 Cookie' };
    try {
      const [accountRes, member] = await Promise.all([
        fetch(QUARK_ACCOUNT_API, {
          headers: quarkHeaders(cleaned, false),
          signal: AbortSignal.timeout(8_000),
        }).then(async (r) => {
          if (!r.ok) return null;
          return (await r.json()) as { data?: { nickname?: string } };
        }),
        quarkRequest<{
          member_type?: string;
          total_capacity?: number;
          use_capacity?: number;
        }>(
          `${QUARK_DRIVE_API}/member?pr=ucpro&fr=pc&fetch_subscribe=true&fetch_identity=true`,
          cleaned,
          { timeoutMs: 8_000 }
        ),
      ]);
      const totalBytes = member.total_capacity || 0;
      const usedBytes = member.use_capacity || 0;
      const freeBytes = Math.max(0, totalBytes - usedBytes);
      const memberType = (member.member_type || '').toUpperCase();
      const isVip = Boolean(memberType && memberType !== 'NORMAL' && memberType !== 'FREE');
      return {
        ok: true,
        nickname: accountRes?.data?.nickname || '夸克用户',
        isVip,
        totalBytes,
        usedBytes,
        freeBytes,
      };
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : '验证失败',
      };
    }
  },

  async listShareFiles(shareUrl: string, cookie: string, sharePwd?: string) {
    const parsed = parseQuarkShareUrl(shareUrl);
    if (!parsed) throw new Error('无效的夸克分享链接');
    const cleaned = (cookie || '').trim();
    if (!cleaned) throw new Error('请先在设置中填写夸克网盘 Cookie');

    const passcode = (sharePwd || parsed.passcode || '').trim();
    const tokenData = await quarkRequest<{ stoken?: string; title?: string }>(
      `${QUARK_DRIVE_API}/share/sharepage/token?pr=ucpro&fr=pc`,
      cleaned,
      {
        method: 'POST',
        body: { pwd_id: parsed.pwdId, passcode },
      }
    );
    const stoken = tokenData.stoken;
    if (!stoken) throw new Error('无法获取分享凭证，链接可能已失效或需要提取码');

    const collected: PanEpisodeFile[] = [];
    let visitedDirs = 0;

    const walk = async (pdirFid: string, depth: number): Promise<void> => {
      if (depth > MAX_SHARE_DEPTH || visitedDirs >= MAX_SHARE_DIRS) return;
      visitedDirs++;
      const url =
        `${QUARK_DRIVE_API}/share/sharepage/detail?pr=ucpro&fr=pc` +
        `&pwd_id=${encodeURIComponent(parsed.pwdId)}` +
        `&stoken=${encodeURIComponent(stoken)}` +
        `&pdir_fid=${encodeURIComponent(pdirFid)}` +
        `&force=0&_page=1&_size=100&_fetch_banner=0&_fetch_share=0&_fetch_total=1&_sort=file_type:asc,updated_at:desc`;
      const data = await quarkRequest<{ list?: QuarkShareFileItem[] }>(url, cleaned);
      const list = data.list || [];
      const subDirs: string[] = [];
      for (const item of list) {
        if (item.dir) {
          subDirs.push(item.fid);
        } else if (item.file_name && isVideoFilename(item.file_name) && item.share_fid_token) {
          collected.push({
            provider: 'quark',
            pwdId: parsed.pwdId,
            stoken,
            fid: item.fid,
            shareFidToken: item.share_fid_token,
            filename: item.file_name,
            size: item.size,
          });
        }
      }
      for (const dirFid of subDirs) {
        await walk(dirFid, depth + 1);
      }
    };

    await walk('0', 0);
    const filtered = sortPanEpisodes(filterAdVideos(collected));
    return {
      title: tokenData.title || '夸克网盘资源',
      files: filtered,
    };
  },

  async resolvePlayStream(file, cookie, opts): Promise<PanStreamResult> {
    const cleaned = (cookie || '').trim();
    if (!cleaned) throw new Error('请先在设置中填写夸克网盘 Cookie');

    // 强制固定临时目录为 LibreTV_Temp，严禁信任客户端传入目录名（防止误删账号其他根目录）
    const tempDirName = DEFAULT_TEMP_DIR;
    const rawMax = opts?.maxTempFiles;
    const maxTempFiles =
      typeof rawMax === 'number' && Number.isInteger(rawMax) && rawMax >= 1 && rawMax <= 100
        ? rawMax
        : DEFAULT_MAX_TEMP_FILES;

    // 1. 确保临时目录存在，并检查是否已存在同名且同体积文件（幂等复用，必须校验 size）
    const tempDirFid = await ensureTempDir(cleaned, tempDirName);
    const existingList = await listDirFiles(cleaned, tempDirFid);
    const matched =
      typeof file.size === 'number' && file.size > 0
        ? existingList.find((it) => !it.dir && it.file_name === file.filename && it.size === file.size)
        : undefined;

    let savedFid: string;
    if (matched) {
      savedFid = matched.fid;
    } else {
      const saveRes = await quarkRequest<{ task_id?: string; finish?: boolean; save_as?: { save_as_top_fids?: string[] } }>(
        `${QUARK_DRIVE_API}/share/sharepage/save?pr=ucpro&fr=pc`,
        cleaned,
        {
          method: 'POST',
          body: {
            fid_list: [file.fid],
            fid_token_list: [file.shareFidToken],
            to_pdir_fid: tempDirFid,
            pwd_id: file.pwdId,
            stoken: file.stoken,
            pdir_fid: '0',
            scene: 'link',
          },
        }
      );
      if (saveRes.finish && saveRes.save_as?.save_as_top_fids?.[0]) {
        savedFid = saveRes.save_as.save_as_top_fids[0];
      } else if (saveRes.task_id) {
        savedFid = await pollTask(cleaned, saveRes.task_id);
      } else {
        throw new Error('夸克转存未返回任务 ID');
      }
    }

    // 2. 并行获取原画直链与全部可用在线 HLS 清晰度
    const [dlData, hlsVariants] = await Promise.all([
      quarkRequest<Array<{ download_url?: string }>>(
        `${QUARK_DRIVE_API}/file/download?pr=ucpro&fr=pc`,
        cleaned,
        {
          method: 'POST',
          body: { fids: [savedFid] },
        }
      ),
      fetchHlsVariants(cleaned, savedFid),
    ]);
    const hlsUrl = hlsVariants[0]?.url;

    const directUrl = dlData?.[0]?.download_url;
    if (!directUrl) {
      throw new Error('未能获取夸克原画直链（可能触发风控或需要重新登录）');
    }

    // 3. 异步清理超出上限的旧临时文件（不阻塞播放响应）
    void cleanupOverflowFiles(cleaned, tempDirFid, savedFid, maxTempFiles).catch(() => {
      // 清理失败不影响本次播放
    });

    return {
      provider: 'quark',
      filename: file.filename,
      directUrl,
      hlsUrl,
      ...(hlsVariants.length > 0 ? { hlsVariants } : {}),
      headers: {
        'User-Agent': QUARK_USER_AGENT,
        Cookie: cleaned,
        Referer: QUARK_REFERER,
      },
      // 夸克直链有效期通常 2~4 小时，保守按 2 小时标记
      expiresAt: Date.now() + 2 * 60 * 60 * 1000,
    };
  },
};
