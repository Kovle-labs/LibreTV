import { describe, expect, it } from 'vitest';
import type { PanEpisodeFile } from '../types';
import {
  extractEpisodeOrder,
  extractQualityTags,
  filterAdVideos,
  formatFileSize,
  formatPanEpisodeName,
  getBrowserPlayableDirectExt,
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

  it('parses bare numeric filenames and sorts mixed E01 / 13 / bonus files cleanly', () => {
    expect(extractEpisodeOrder('13.mov')).toEqual({ season: 1, episode: 13 });
    expect(extractEpisodeOrder('[05].mp4')).toEqual({ season: 1, episode: 5 });
    expect(extractEpisodeOrder('14.4K.HDR.mov')).toEqual({ season: 1, episode: 14 });
    // 年份与电影续集不应误判为集号
    expect(extractEpisodeOrder('1917.mkv')).toBeNull();
    expect(extractEpisodeOrder('2012.2160P.mkv')).toBeNull();
    expect(extractEpisodeOrder('流浪地球2 2160P.mkv')).toBeNull();

    const mixed = [
      makeFile('13.mov', 2.29e9),
      makeFile('14.mov', 2.09e9),
      makeFile('00花絮.mov', 0.5e9),
      makeFile('E02.mov', 2.24e9),
      makeFile('E01.mov', 2.77e9),
      makeFile('E12.mov', 2.1e9),
    ];
    expect(sortPanEpisodes(mixed).map((f) => f.filename)).toEqual([
      'E01.mov',
      'E02.mov',
      'E12.mov',
      '13.mov',
      '14.mov',
      '00花絮.mov',
    ]);
    expect(formatPanEpisodeName(makeFile('13.mov', 2.29 * 1024 ** 3))).toBe('第13集 · 2.29 GB');
  });

  it('identifies browser-playable direct containers', () => {
    expect(getBrowserPlayableDirectExt('E01.mov')).toBe('mov');
    expect(getBrowserPlayableDirectExt('Demo.MP4')).toBe('mp4');
    expect(getBrowserPlayableDirectExt('Clip.webm')).toBe('webm');
    expect(getBrowserPlayableDirectExt('Movie.4K.mkv')).toBeNull();
    expect(getBrowserPlayableDirectExt('Old.avi')).toBeNull();
  });
});
