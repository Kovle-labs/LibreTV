import { describe, expect, it } from 'vitest';
import type { PanEpisodeFile } from '../types';
import {
  extractEpisodeOrder,
  extractQualityTags,
  filterAdVideos,
  formatFileSize,
  formatPanEpisodeName,
  isVideoFilename,
  sortPanEpisodes,
} from './driver';

function makeFile(filename: string, size?: number): PanEpisodeFile {
  return {
    provider: 'quark',
    pwdId: 'abc',
    stoken: 'tok',
    fid: filename,
    shareFidToken: 'ftok',
    filename,
    size,
  };
}

describe('pan driver helpers', () => {
  it('identifies video filenames', () => {
    expect(isVideoFilename('Movie.2025.2160p.HEVC.mkv')).toBe(true);
    expect(isVideoFilename('S01E01.MP4')).toBe(true);
    expect(isVideoFilename('readme.txt')).toBe(false);
    expect(isVideoFilename('cover.jpg')).toBe(false);
    expect(isVideoFilename('noext')).toBe(false);
  });

  it('filters small ad clips while preserving short-clip-only folders', () => {
    const mixed = [makeFile('promo.mp4', 5 * 1024 * 1024), makeFile('ep1.mkv', 3 * 1024 * 1024 * 1024)];
    expect(filterAdVideos(mixed).map((f) => f.filename)).toEqual(['ep1.mkv']);

    const allSmall = [makeFile('clip1.mp4', 4 * 1024 * 1024), makeFile('clip2.mp4', 6 * 1024 * 1024)];
    expect(filterAdVideos(allSmall)).toHaveLength(2);
  });

  it('extracts 4K / HDR / Dolby Vision quality tags', () => {
    expect(extractQualityTags('流浪地球2 2160P 杜比视界 60fps')).toEqual(['4K', '杜比视界', '60FPS']);
    expect(extractQualityTags('奥本海默 4K HDR10 REMUX')).toEqual(['4K', 'HDR', '原盘']);
    expect(extractQualityTags('普通1080p剧集')).toEqual(['1080P']);
  });

  it('sorts episodes naturally by season and episode number', () => {
    const unsorted = [
      makeFile('Show.S01E10.2160p.mkv'),
      makeFile('Show.S01E2.2160p.mkv'),
      makeFile('Show.S02E01.2160p.mkv'),
      makeFile('Show.S01E01.2160p.mkv'),
    ];
    expect(sortPanEpisodes(unsorted).map((f) => f.filename)).toEqual([
      'Show.S01E01.2160p.mkv',
      'Show.S01E2.2160p.mkv',
      'Show.S01E10.2160p.mkv',
      'Show.S02E01.2160p.mkv',
    ]);
  });

  it('parses Chinese episode markers and formats readable labels', () => {
    expect(extractEpisodeOrder('三体 第03集 4K.mkv')).toEqual({ season: 1, episode: 3 });
    expect(formatFileSize(6.42 * 1024 * 1024 * 1024)).toBe('6.42 GB');
    expect(formatPanEpisodeName(makeFile('三体 第3集 4K.mkv', 4.5 * 1024 * 1024 * 1024))).toBe('第03集 · 4.50 GB');
  });
});
