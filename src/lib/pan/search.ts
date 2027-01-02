import { fetchUpstream } from '../fetch-utils';
import { checkUpstreamAllowed } from '../ssrf';
import type { PanProvider, PanSearchSource, SearchResultItem, SourceSearchOutcome } from '../types';
import { extractQualityTags } from './driver';
import { parseQuarkShareUrl } from './quark';

const PAN_SEARCH_TIMEOUT_MS = 10_000;
const SUPPORTED_PROVIDERS = new Set<PanProvider>(['quark']);

interface RawPanRecord {
  url?: string;
  link?: string;
  share_url?: string;
  note?: string;
  title?: string;
  name?: string;
  password?: string;
  pwd?: string;
  datetime?: string;
  time?: string;
  images?: string[];
  pic?: string;
}

function detectProviderFromUrl(url: string): PanProvider | null {
  if (/^https:\/\/pan\.quark\.cn\/s\/[a-zA-Z0-9]+/i.test(url)) return 'quark';
  if (/^https:\/\/drive\.uc\.cn\/s\/[a-zA-Z0-9]+/i.test(url)) return 'uc';
  if (/^https:\/\/(?:115|anxia|115cdn)\.com\/s\/[a-zA-Z0-9]+/i.test(url)) return '115';
  return null;
}

function normalizeRecord(
  rec: RawPanRecord,
  source: PanSearchSource,
  fallbackProvider?: PanProvider
): SearchResultItem | null {
  const shareUrl = (rec.url || rec.link || rec.share_url || '').trim();
  if (!shareUrl || !/^https?:\/\//.test(shareUrl)) return null;

  const provider = detectProviderFromUrl(shareUrl) || fallbackProvider;
  if (!provider || !SUPPORTED_PROVIDERS.has(provider)) return null;

  let vodId: string;
  let sharePwd = (rec.password || rec.pwd || '').trim() || undefined;
  if (provider === 'quark') {
    const parsed = parseQuarkShareUrl(shareUrl);
    if (!parsed) return null;
    vodId = `quark_${parsed.pwdId}`;
    if (!sharePwd && parsed.passcode) sharePwd = parsed.passcode;
  } else {
    vodId = `${provider}_${Buffer.from(shareUrl).toString('base64url').slice(0, 24)}`;
  }

  const rawTitle = (rec.note || rec.title || rec.name || '').trim();
  if (!rawTitle) return null;

  const qualityTags = extractQualityTags(rawTitle);
  const remarks = qualityTags.length > 0 ? `夸克 · ${qualityTags.join(' ')}` : '夸克网盘';
  const pic =
    (typeof rec.pic === 'string' && /^https?:\/\//.test(rec.pic) ? rec.pic : undefined) ||
    (Array.isArray(rec.images) ? rec.images.find((u) => typeof u === 'string' && /^https?:\/\//.test(u)) : undefined);

  return {
    sourceKey: source.key,
    sourceName: source.name,
    vodId,
    name: rawTitle,
    pic,
    typeName: '网盘 4K',
    remarks,
    pan: {
      provider,
      shareUrl,
      sharePwd,
      qualityTags,
    },
  };
}

/**
 * 解析 PanSou / 通用盘搜接口响应。
 * 兼容：
 * 1. PanSou: `{ data: { merged_by_type: { quark: [...] } } }`
 * 2. 常见列表格式: `{ data: { list: [...] } }` / `{ list: [...] }` / `{ data: [...] }` / 裸数组
 */
export function parsePanSearchPayload(payload: unknown, source: PanSearchSource): SearchResultItem[] {
  const items: SearchResultItem[] = [];
  const seen = new Set<string>();

  const push = (rec: RawPanRecord, fallbackProvider?: PanProvider) => {
    const item = normalizeRecord(rec, source, fallbackProvider);
    if (!item || seen.has(item.vodId)) return;
    seen.add(item.vodId);
    items.push(item);
  };

  if (Array.isArray(payload)) {
    for (const r of payload) {
      if (r && typeof r === 'object') push(r as RawPanRecord);
    }
    return items;
  }

  if (!payload || typeof payload !== 'object') return items;
  const root = payload as Record<string, unknown>;
  const data = (root.data && typeof root.data === 'object' ? root.data : root) as Record<string, unknown>;

  // 1) PanSou merged_by_type
  const merged = data.merged_by_type;
  if (merged && typeof merged === 'object') {
    const byType = merged as Record<string, unknown>;
    for (const [key, arr] of Object.entries(byType)) {
      if (!Array.isArray(arr)) continue;
      const p = key.toLowerCase() as PanProvider;
      for (const r of arr) {
        if (r && typeof r === 'object') push(r as RawPanRecord, SUPPORTED_PROVIDERS.has(p) ? p : undefined);
      }
    }
    if (items.length > 0) return items;
  }

  // 2) data.list / root.list / data as array
  const listCandidate = Array.isArray(root.data)
    ? root.data
    : Array.isArray(data.list)
      ? data.list
      : Array.isArray(root.list)
        ? root.list
        : Array.isArray(data.results)
          ? data.results
          : [];

  for (const r of listCandidate) {
    if (r && typeof r === 'object') push(r as RawPanRecord);
  }

  return items;
}

/** 查询单个盘搜源并转换为统一 SourceSearchOutcome（与 CMS 源并行聚合） */
export async function searchPanSource(source: PanSearchSource, wd: string): Promise<SourceSearchOutcome> {
  const start = Date.now();
  const finish = (outcome: Omit<SourceSearchOutcome, 'ms'>): SourceSearchOutcome => ({
    ...outcome,
    ms: Date.now() - start,
  });

  if (!/^https?:\/\//.test(source.url || '')) {
    return finish({ sourceKey: source.key, ok: false, list: [], error: '无效的盘搜地址' });
  }
  const verdict = await checkUpstreamAllowed(source.url);
  if (!verdict.ok) {
    return finish({ sourceKey: source.key, ok: false, list: [], error: verdict.reason });
  }

  try {
    const base = source.url.trim().replace(/\/+$/, '');
    const sep = base.includes('?') ? '&' : '?';
    const url = `${base}${sep}kw=${encodeURIComponent(wd)}&cloud_types=quark`;
    const res = await fetchUpstream(url, {
      timeoutMs: PAN_SEARCH_TIMEOUT_MS,
      headers: { Accept: 'application/json' },
    });
    if (!res.ok) {
      return finish({ sourceKey: source.key, ok: false, list: [], error: `HTTP ${res.status}` });
    }
    const json = (await res.json()) as unknown;
    const list = parsePanSearchPayload(json, source);
    return finish({ sourceKey: source.key, ok: true, list });
  } catch (err) {
    const timedOut =
      err instanceof Error &&
      (err.name === 'TimeoutError' ||
        err.name === 'AbortError' ||
        (err.cause instanceof Error && (err.cause.name === 'TimeoutError' || err.cause.name === 'AbortError')));
    return finish({
      sourceKey: source.key,
      ok: false,
      list: [],
      error: err instanceof Error ? err.message : '盘搜请求失败',
      timedOut,
    });
  }
}
