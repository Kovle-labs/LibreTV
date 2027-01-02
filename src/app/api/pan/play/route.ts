import { NextResponse } from 'next/server';
import { guardRequest } from '@/lib/api-guard';
import { extractPanCookie, getPanDriver } from '@/lib/pan';
import { getBrowserPlayableDirectExt } from '@/lib/pan/driver';
import { createPanStreamSession } from '@/lib/pan/stream-session';
import type { PanEpisodeFile } from '@/lib/types';

export const runtime = 'nodejs';

interface PanPlayBody {
  panFile?: PanEpisodeFile;
  maxTempFiles?: number;
  withWebProxy?: boolean;
}

/**
 * 网盘控制面换流接口：
 * 负责把选中分集转存到用户本人网盘固定临时目录并换取直链与多档位 HLS；
 * - 仅使用请求头 X-Pan-Cookie 中的个人账号，绝不读取全站共享 Cookie；
 * - 临时目录名由服务端固定为 LibreTV_Temp，严禁接受客户端覆盖。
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

  const cookie = extractPanCookie(req);
  if (!cookie) {
    return NextResponse.json({ error: '请先在「设置 → 源管理 → 网盘源 (4K)」中登录自己的夸克网盘账号' }, { status: 400 });
  }

  const maxTempFiles =
    typeof body.maxTempFiles === 'number' &&
    Number.isInteger(body.maxTempFiles) &&
    body.maxTempFiles >= 1 &&
    body.maxTempFiles <= 100
      ? body.maxTempFiles
      : undefined;

  try {
    const stream = await driver.resolvePlayStream(panFile, cookie, {
      maxTempFiles,
    });
    // 登记本次播放的全部清晰度 HLS 清单与原画直链，供 Web 代理切清晰度与 DLNA 投屏复用同一会话
    const variantUrls = (stream.hlsVariants || []).map((v) => v.url);
    const sessionUrls = [stream.hlsUrl, ...variantUrls, stream.directUrl].filter(
      (u): u is string => typeof u === 'string' && u.length > 0
    );
    if (sessionUrls.length > 0) {
      const token = createPanStreamSession(stream.headers, sessionUrls);
      stream.castSessionToken = token;
      if (body.withWebProxy !== false) {
        if (stream.hlsVariants && stream.hlsVariants.length > 0) {
          stream.hlsVariants = stream.hlsVariants.map((v) => ({
            ...v,
            proxyUrl: `/api/pan/stream?t=${encodeURIComponent(token)}&u=${encodeURIComponent(v.url)}`,
          }));
        }
        if (stream.hlsUrl) {
          stream.proxyHlsUrl = `/api/pan/stream?t=${encodeURIComponent(token)}&u=${encodeURIComponent(stream.hlsUrl)}`;
        }
        const directExt = getBrowserPlayableDirectExt(stream.filename);
        if (stream.directUrl && directExt) {
          stream.proxyDirectUrl = `/api/pan/stream?t=${encodeURIComponent(token)}&u=${encodeURIComponent(stream.directUrl)}&native=1&ext=${directExt}`;
        }
      }
    }

    stream.cookieSource = 'personal';

    return NextResponse.json(stream, { headers: { 'Cache-Control': 'no-store' } });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : '获取网盘播放地址失败' },
      { status: 502 }
    );
  }
}
