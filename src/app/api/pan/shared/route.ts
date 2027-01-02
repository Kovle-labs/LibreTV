import { NextResponse } from 'next/server';
import { guardRequest } from '@/lib/api-guard';
import { extractPanCookie, getPanDriver } from '@/lib/pan';
import { clearSharedPanCookie, getSharedPanSummary, setSharedPanCookie } from '@/lib/pan/shared-cookie';
import type { PanProvider } from '@/lib/types';

export const runtime = 'nodejs';

/** 查询当前全站共享网盘状态（不返回 Cookie 原文） */
export async function GET(req: Request) {
  const guarded = guardRequest(req);
  if (guarded) return guarded;
  return NextResponse.json(
    { panShared: getSharedPanSummary() },
    { headers: { 'Cache-Control': 'no-store' } }
  );
}

/** 将请求头 X-Pan-Cookie 验证后保存为全站共享 Cookie，所有已登录用户无需再扫码即可观看 4K */
export async function POST(req: Request) {
  const guarded = guardRequest(req);
  if (guarded) return guarded;

  let provider: PanProvider = 'quark';
  try {
    const body = (await req.json()) as { provider?: PanProvider };
    if (body?.provider) provider = body.provider;
  } catch {
    // 允许空 body，默认 quark
  }

  const driver = getPanDriver(provider);
  if (!driver) {
    return NextResponse.json({ error: `暂不支持该网盘类型：${provider}` }, { status: 400 });
  }

  const cookie = extractPanCookie(req);
  if (!cookie) {
    return NextResponse.json({ error: '缺少网盘 Cookie' }, { status: 400 });
  }

  const verified = await driver.verifyAccount(cookie);
  if (!verified.ok) {
    return NextResponse.json({ error: verified.error || 'Cookie 校验失败，未写入共享配置' }, { status: 400 });
  }

  const summary = setSharedPanCookie(provider, cookie, {
    nickname: verified.nickname,
    isVip: verified.isVip,
  });

  return NextResponse.json(
    { ok: true, summary, panShared: getSharedPanSummary() },
    { headers: { 'Cache-Control': 'no-store' } }
  );
}

/** 取消全站共享 Cookie */
export async function DELETE(req: Request) {
  const guarded = guardRequest(req);
  if (guarded) return guarded;

  const sp = new URL(req.url).searchParams;
  const provider = (sp.get('provider') || 'quark') as PanProvider;
  if (!getPanDriver(provider)) {
    return NextResponse.json({ error: `暂不支持该网盘类型：${provider}` }, { status: 400 });
  }
  clearSharedPanCookie(provider);
  return NextResponse.json(
    { ok: true, panShared: getSharedPanSummary() },
    { headers: { 'Cache-Control': 'no-store' } }
  );
}
