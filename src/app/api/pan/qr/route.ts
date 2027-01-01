import { NextResponse } from 'next/server';
import { guardRequest } from '@/lib/api-guard';
import { pollQuarkQrLogin, startQuarkQrLogin } from '@/lib/pan/quark-qr';
import type { PanProvider } from '@/lib/types';

export const runtime = 'nodejs';

interface QrBody {
  provider?: PanProvider;
  action?: 'start' | 'poll';
  token?: string;
}

/**
 * 夸克网盘扫码登录代理：
 * - action=start：向夸克 CAS 申请二维码 token，并在本机生成二维码 DataURL 返回前端；
 * - action=poll：轮询扫码状态；确认后换取 Cookie 直接返回给前端保存至本机 localStorage（服务端不落盘、不缓存）。
 */
export async function POST(req: Request) {
  const guarded = guardRequest(req);
  if (guarded) return guarded;

  let body: QrBody;
  try {
    body = (await req.json()) as QrBody;
  } catch {
    return NextResponse.json({ error: '请求格式错误' }, { status: 400 });
  }

  const provider = body.provider || 'quark';
  if (provider !== 'quark') {
    return NextResponse.json({ error: `暂不支持 ${provider} 扫码登录` }, { status: 400 });
  }

  try {
    if (body.action === 'start') {
      const result = await startQuarkQrLogin();
      return NextResponse.json(result, { headers: { 'Cache-Control': 'no-store' } });
    }
    if (body.action === 'poll') {
      if (!body.token) {
        return NextResponse.json({ error: '缺少 token' }, { status: 400 });
      }
      const result = await pollQuarkQrLogin(body.token);
      return NextResponse.json(result, { headers: { 'Cache-Control': 'no-store' } });
    }
    return NextResponse.json({ error: '无效的 action（仅支持 start / poll）' }, { status: 400 });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : '扫码登录失败' },
      { status: 502 }
    );
  }
}
