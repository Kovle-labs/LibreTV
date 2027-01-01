import fs from 'node:fs';
import path from 'node:path';
import type { PanProvider, PanSharedSummary } from '../types';

interface StoredSharedEntry {
  cookie: string;
  nickname?: string;
  isVip?: boolean;
  updatedAt: number;
}

type StoredSharedFile = Partial<Record<PanProvider, StoredSharedEntry>>;

function dataFilePath(): string {
  const dir = process.env.PAN_DATA_DIR?.trim() || path.join(process.cwd(), '.libretv-data');
  return path.join(dir, 'pan-shared.json');
}

function readSharedFile(): StoredSharedFile {
  const filePath = dataFilePath();
  try {
    if (!fs.existsSync(filePath)) return {};
    const raw = fs.readFileSync(filePath, 'utf-8');
    const parsed = JSON.parse(raw) as StoredSharedFile;
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function writeSharedFile(data: StoredSharedFile): void {
  const filePath = dataFilePath();
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2), { encoding: 'utf-8', mode: 0o600 });
  fs.renameSync(tmpPath, filePath);
}

/** 读取服务端共享网盘 Cookie（优先本地共享存储，其次环境变量 QUARK_COOKIE 兜底） */
export function getSharedPanCookie(provider: PanProvider): string {
  const stored = readSharedFile()[provider]?.cookie?.trim();
  if (stored) return stored;
  if (provider === 'quark') {
    return (process.env.QUARK_COOKIE || '').trim();
  }
  return '';
}

/** 返回给前端展示的共享状态摘要（绝对不包含 Cookie 原文） */
export function getSharedPanSummary(): Partial<Record<PanProvider, PanSharedSummary>> {
  const fileData = readSharedFile();
  const summary: Partial<Record<PanProvider, PanSharedSummary>> = {};

  const quarkEntry = fileData.quark;
  if (quarkEntry?.cookie?.trim()) {
    summary.quark = {
      configured: true,
      nickname: quarkEntry.nickname,
      isVip: quarkEntry.isVip,
      updatedAt: quarkEntry.updatedAt,
    };
  } else if ((process.env.QUARK_COOKIE || '').trim()) {
    summary.quark = {
      configured: true,
      nickname: '环境变量共享账号',
    };
  }

  return summary;
}

export function setSharedPanCookie(
  provider: PanProvider,
  cookie: string,
  meta?: { nickname?: string; isVip?: boolean }
): PanSharedSummary {
  const cleaned = cookie.trim();
  const data = readSharedFile();
  const entry: StoredSharedEntry = {
    cookie: cleaned,
    nickname: meta?.nickname,
    isVip: meta?.isVip,
    updatedAt: Date.now(),
  };
  data[provider] = entry;
  writeSharedFile(data);
  return {
    configured: true,
    nickname: entry.nickname,
    isVip: entry.isVip,
    updatedAt: entry.updatedAt,
  };
}

export function clearSharedPanCookie(provider: PanProvider): void {
  const data = readSharedFile();
  if (data[provider]) {
    delete data[provider];
    writeSharedFile(data);
  }
}
