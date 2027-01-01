import { describe, expect, it } from 'vitest';
import { parsePanSearchPayload } from './search';

const source = {
  key: 'pan_0',
  name: 'PanSou',
  url: 'https://pansou.example.com/api/search',
  enabled: true,
};

describe('parsePanSearchPayload', () => {
  it('parses PanSou merged_by_type response and deduplicates by pwdId', () => {
    const payload = {
      code: 0,
      data: {
        merged_by_type: {
          quark: [
            { url: 'https://pan.quark.cn/s/abc12345', note: '流浪地球2 4K 杜比视界', password: '1234' },
            { url: 'https://pan.quark.cn/s/abc12345#/list/share', note: '重复链接' },
            { url: 'https://pan.quark.cn/s/xyz98765', note: '流浪地球2 1080P' },
          ],
          baidu: [{ url: 'https://pan.baidu.com/s/123', note: '不支持的网盘' }],
        },
      },
    };
    const items = parsePanSearchPayload(payload, source);
    expect(items).toHaveLength(2);
    expect(items[0].vodId).toBe('quark_abc12345');
    expect(items[0].pan?.sharePwd).toBe('1234');
    expect(items[0].pan?.qualityTags).toEqual(['4K', '杜比视界']);
    expect(items[0].remarks).toBe('夸克 · 4K 杜比视界');
  });

  it('parses generic list payload', () => {
    const payload = {
      list: [{ link: 'https://pan.quark.cn/s/qwe999', title: '奥本海默 2160P HDR' }],
    };
    const items = parsePanSearchPayload(payload, source);
    expect(items).toHaveLength(1);
    expect(items[0].name).toBe('奥本海默 2160P HDR');
    expect(items[0].pan?.provider).toBe('quark');
  });
});
