import { NextResponse } from 'next/server';
import { guardRequest } from '@/lib/api-guard';

export const runtime = 'nodejs';

const DISABLED_MSG = '全站共享网盘已停用，请在「设置 → 源管理 → 网盘源 (4K)」登录个人网盘账号';

/** 全站共享网盘已停用：始终返回空状态，兼容旧版客户端轮询 */
export async function GET(req: Request) {
  const guarded = guardRequest(req);
  if (guarded) return guarded;
  return NextResponse.json({ panShared: {} }, { headers: { 'Cache-Control': 'no-store' } });
}

export async function POST(req: Request) {
  const guarded = guardRequest(req);
  if (guarded) return guarded;
  return NextResponse.json({ error: DISABLED_MSG }, { status: 410 });
}

export async function DELETE(req: Request) {
  const guarded = guardRequest(req);
  if (guarded) return guarded;
  return NextResponse.json({ ok: true, panShared: {} }, { headers: { 'Cache-Control': 'no-store' } });
}
