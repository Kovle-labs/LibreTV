import { NextResponse } from 'next/server';
import { guardRequest } from '@/lib/api-guard';
import { getPanDriver, resolvePanCookie } from '@/lib/pan';
import { createPanStreamSession } from '@/lib/pan/stream-session';
import type { PanEpisodeFile } from '@/lib/types';

export const runtime = 'nodejs';

interface PanPlayBody {
  panFile?: PanEpisodeFile;
  tempDirName?: string;
  maxTempFiles?: number;
  withWebProxy?: boolean;
}

/**
 * 网盘控制面换流接口：
 * 负责把选中分集转存到用户网盘临时目录并换取直链/HLS；
 * 仅当 withWebProxy !== false 且存在 HLS 流时创建短时内存代理会话供浏览器播放。
 */
export async function POST(req: Request) {
  const guarded = guardRequest(req);
  if (guarded) return guarded;

  let body: PanPlayBody;
  try {
    body = (await req.json()) as PanPlayBody;
  } catch {
    return NextResponse.json({ error: '请求格式错误' }, { status: 400 });
  }

  const panFile = body.panFile;
  if (!panFile || !panFile.provider || !panFile.fid || !panFile.pwdId || !panFile.stoken || !panFile.shareFidToken) {
    return NextResponse.json({ error: '缺少有效的网盘分集参数' }, { status: 400 });
  }

  const driver = getPanDriver(panFile.provider);
  if (!driver) {
    return NextResponse.json({ error: `暂不支持该网盘类型：${panFile.provider}` }, { status: 400 });
  }

  const cookie = resolvePanCookie(req, panFile.provider);
  if (!cookie) {
    return NextResponse.json({ error: '请先在「源管理 → 网盘源 (4K)」中扫码登录或填写夸克网盘 Cookie' }, { status: 400 });
  }

  try {
    const stream = await driver.resolvePlayStream(panFile, cookie, {
      tempDirName: body.tempDirName,
      maxTempFiles: body.maxTempFiles,
    });
    if (body.withWebProxy !== false && stream.hlsUrl) {
      const token = createPanStreamSession(stream.headers, [stream.hlsUrl, stream.directUrl]);
      stream.proxyHlsUrl = `/api/pan/stream?t=${encodeURIComponent(token)}&u=${encodeURIComponent(stream.hlsUrl)}`;
    }
    return NextResponse.json(stream, { headers: { 'Cache-Control': 'no-store' } });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : '获取网盘播放地址失败' },
      { status: 502 }
    );
  }
}
