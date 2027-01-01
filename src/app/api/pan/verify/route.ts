import { NextResponse } from 'next/server';
import { guardRequest } from '@/lib/api-guard';
import { extractPanCookie, getPanDriver } from '@/lib/pan';
import type { PanProvider } from '@/lib/types';

export const runtime = 'nodejs';

interface VerifyBody {
  provider?: PanProvider;
}

/** 验证用户手动填写的网盘 Cookie 是否有效，并返回账号昵称、VIP 状态与可用空间 */
export async function POST(req: Request) {
  const guarded = guardRequest(req);
  if (guarded) return guarded;

  let body: VerifyBody = {};
  try {
    body = (await req.json()) as VerifyBody;
  } catch {
    return NextResponse.json({ error: '请求格式错误' }, { status: 400 });
  }

  const provider = body.provider || 'quark';
  const driver = getPanDriver(provider);
  if (!driver) {
    return NextResponse.json({ error: `暂不支持该网盘类型：${provider}` }, { status: 400 });
  }

  const cookie = extractPanCookie(req);
  if (!cookie) {
    return NextResponse.json({ ok: false, error: '请先填写网盘 Cookie' }, { status: 400 });
  }

  const result = await driver.verifyAccount(cookie);
  return NextResponse.json(result, {
    status: result.ok ? 200 : 400,
    headers: { 'Cache-Control': 'no-store' },
  });
}
