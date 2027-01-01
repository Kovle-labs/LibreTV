import { NextResponse } from 'next/server';
import { guardRequest } from '@/lib/api-guard';
import { getPanDriver, resolvePanCookie } from '@/lib/pan';
import { formatPanEpisodeName } from '@/lib/pan/driver';
import type { PanProvider, VideoDetail } from '@/lib/types';

export const runtime = 'nodejs';

interface PanDetailBody {
  provider?: PanProvider;
  shareUrl?: string;
  sharePwd?: string;
  sourceKey?: string;
  sourceName?: string;
  title?: string;
}

/** 解析网盘分享链接，返回标准 VideoDetail（每集附带 panFile 引用，不触碰视频流） */
export async function POST(req: Request) {
  const guarded = guardRequest(req);
  if (guarded) return guarded;

  let body: PanDetailBody;
  try {
    body = (await req.json()) as PanDetailBody;
  } catch {
    return NextResponse.json({ error: '请求格式错误' }, { status: 400 });
  }

  const provider = body.provider || 'quark';
  const shareUrl = (body.shareUrl || '').trim();
  if (!shareUrl || !/^https?:\/\//.test(shareUrl)) {
    return NextResponse.json({ error: '无效的网盘分享链接' }, { status: 400 });
  }

  const driver = getPanDriver(provider);
  if (!driver) {
    return NextResponse.json({ error: `暂不支持该网盘类型：${provider}` }, { status: 400 });
  }

  const cookie = resolvePanCookie(req, provider);
  if (!cookie) {
    return NextResponse.json({ error: '请先在「源管理 → 网盘源 (4K)」中扫码登录或填写夸克网盘 Cookie' }, { status: 400 });
  }

  try {
    const { title, files } = await driver.listShareFiles(shareUrl, cookie, body.sharePwd);
    if (files.length === 0) {
      return NextResponse.json({ error: '该分享链接中未找到可播放的视频文件' }, { status: 404 });
    }

    const episodeItems = files.map((file) => ({
      url: '',
      name: formatPanEpisodeName(file),
      panFile: file,
    }));

    const detail: VideoDetail = {
      episodes: episodeItems.map((e) => e.url),
      episodeItems,
      videoInfo: {
        title: (body.title || title || '网盘资源').trim(),
        typeName: '网盘 4K',
        sourceKey: body.sourceKey || `pan_${provider}`,
        sourceName: body.sourceName || '夸克网盘',
      },
    };

    return NextResponse.json(detail, { headers: { 'Cache-Control': 'no-store' } });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : '解析网盘分享失败' },
      { status: 502 }
    );
  }
}
