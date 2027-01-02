import { NextResponse } from 'next/server';
import { guardRequest } from '@/lib/api-guard';
import { extractPanCookie, getPanDriver, resolvePanCookie } from '@/lib/pan';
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
 * 负责把选中分集转存到用户网盘固定临时目录并换取直链/HLS；
 * - 共享 Cookie 模式下，响应体中严禁返回 Cookie 原文（仅留存于服务端短时 stream-session）；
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

  const personalCookie = extractPanCookie(req);
  const usingSharedCookie = !personalCookie;
  const cookie = resolvePanCookie(req, panFile.provider);
  if (!cookie) {
    return NextResponse.json({ error: '请先在「源管理 → 网盘源 (4K)」中扫码登录或填写夸克网盘 Cookie' }, { status: 400 });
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
    // 登记本次播放的精确 URL（HLS 清单与原画直链），供 Web 代理与 DLNA 投屏复用短时会话
    const sessionUrls = [stream.hlsUrl, stream.directUrl].filter(
      (u): u is string => typeof u === 'string' && u.length > 0
    );
    if (sessionUrls.length > 0) {
      const token = createPanStreamSession(stream.headers, sessionUrls);
      stream.castSessionToken = token;
      if (body.withWebProxy !== false && stream.hlsUrl) {
        stream.proxyHlsUrl = `/api/pan/stream?t=${encodeURIComponent(token)}&u=${encodeURIComponent(stream.hlsUrl)}`;
      }
    }

    stream.cookieSource = usingSharedCookie ? 'shared' : 'personal';

    // 关键安全边界（C1）：全站共享模式下绝不向前端响应体暴露共享账号的 Cookie 原文
    if (usingSharedCookie) {
      const safeHeaders: Record<string, string> = {};
      for (const [k, v] of Object.entries(stream.headers)) {
        if (k.toLowerCase() !== 'cookie') safeHeaders[k] = v;
      }
      stream.headers = safeHeaders;
    }

    return NextResponse.json(stream, { headers: { 'Cache-Control': 'no-store' } });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : '获取网盘播放地址失败' },
      { status: 502 }
    );
  }
}
