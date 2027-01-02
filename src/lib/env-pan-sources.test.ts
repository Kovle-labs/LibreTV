import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getEnvPanSources } from './env-pan-sources';

const KEY = 'DEFAULT_PAN_SOURCES';
const original = process.env[KEY];

beforeEach(() => {
  delete process.env[KEY];
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  if (original === undefined) delete process.env[KEY];
  else process.env[KEY] = original;
  vi.restoreAllMocks();
});

describe('getEnvPanSources', () => {
  it('returns empty array when unset or blank', () => {
    expect(getEnvPanSources()).toEqual([]);
    process.env[KEY] = '   ';
    expect(getEnvPanSources()).toEqual([]);
  });

  it('parses JSON array and strips Docker env_file outer single quotes', () => {
    process.env[KEY] = `'[{"url":"https://pansou.example.com/api/search/","name":"PanSou 4K"}]'`;
    expect(getEnvPanSources()).toEqual([
      {
        key: 'pan_env_0',
        name: 'PanSou 4K',
        url: 'https://pansou.example.com/api/search',
        adapter: 'pansou',
        enabled: true,
      },
    ]);
  });

  it('parses comma-separated URLs and deduplicates', () => {
    process.env[KEY] = 'https://a.example.com/api/search, https://a.example.com/api/search/, https://b.example.com/search';
    const list = getEnvPanSources();
    expect(list).toHaveLength(2);
    expect(list[0].url).toBe('https://a.example.com/api/search');
    expect(list[1].url).toBe('https://b.example.com/search');
  });
});
