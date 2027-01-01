import type { PanSearchSource } from './types';

/**
 * 部署者通过 DEFAULT_PAN_SOURCES 环境变量预置的网盘搜索源（如 PanSou）。
 * 支持两种格式：
 * 1. JSON 数组：["https://pansou.example.com/api/search", {"url":"...","name":"PanSou 4K"}]
 * 2. 逗号分隔 URL：https://pansou.example.com/api/search
 *
 * 未设置或解析失败时返回空数组，不内置任何第三方或私人地址。
 */
export function getEnvPanSources(): PanSearchSource[] {
  const raw = process.env.DEFAULT_PAN_SOURCES;
  if (!raw || !raw.trim()) return [];

  let trimmed = raw.trim();
  // Docker env_file 不会剥离外层单/双引号，这里宽容剥离一次
  if (
    (trimmed.startsWith("'") && trimmed.endsWith("'")) ||
    (trimmed.startsWith('"') && trimmed.endsWith('"'))
  ) {
    trimmed = trimmed.slice(1, -1).trim();
  }
  const seen = new Set<string>();
  const list: PanSearchSource[] = [];

  const push = (rawUrl: string, name?: string, adapter?: 'pansou' | 'generic') => {
    const cleaned = rawUrl.trim().replace(/\/+$/, '');
    if (!/^https?:\/\/.+/.test(cleaned) || seen.has(cleaned)) return;
    seen.add(cleaned);
    list.push({
      key: `pan_env_${list.length}`,
      name: (name || '').trim() || 'PanSou 4K',
      url: cleaned,
      adapter: adapter === 'generic' ? 'generic' : 'pansou',
      enabled: true,
    });
  };

  if (trimmed.startsWith('[')) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (!Array.isArray(parsed)) return [];
      for (const item of parsed) {
        if (typeof item === 'string') {
          push(item);
        } else if (item && typeof item === 'object') {
          const rec = item as Record<string, unknown>;
          if (typeof rec.url === 'string') {
            push(
              rec.url,
              typeof rec.name === 'string' ? rec.name : undefined,
              rec.adapter === 'generic' ? 'generic' : 'pansou'
            );
          }
        }
      }
      return list;
    } catch (err) {
      console.warn('[LibreTV] DEFAULT_PAN_SOURCES 解析失败，已忽略：', err instanceof Error ? err.message : err);
      return [];
    }
  }

  for (const part of trimmed.split(',')) {
    push(part);
  }
  return list;
}
