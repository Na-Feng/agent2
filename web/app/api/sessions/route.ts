/**
 * 会话管理 API：
 *   GET  /api/sessions          → 会话列表
 *   GET  /api/sessions/messages → 指定会话的历史消息
 *   DELETE /api/sessions?id=xxx → 删除会话
 */

import { NextRequest } from 'next/server';
import dotenv from 'dotenv';
import path from 'node:path';

dotenv.config({ path: path.join(process.cwd(), '..', '.env') });

import { SessionStore } from '@backend/session/session-store';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

let store: SessionStore | null = null;

function getStore(): SessionStore {
  if (store) return store;
  store = new SessionStore(path.join(process.cwd(), '..', 'data', 'sessions.db'));
  return store;
}

// 列表
export async function GET(req: NextRequest) {
  try {
    const sessionId = req.nextUrl.searchParams.get('id');
    const s = getStore();
    if (sessionId) {
      // 指定会话 → 返回历史消息
      const messages = s.getMessages(sessionId);
      return Response.json({ messages });
    }
    const limit = parseInt(req.nextUrl.searchParams.get('limit') ?? '30', 10);
    const offset = parseInt(req.nextUrl.searchParams.get('offset') ?? '0', 10);
    const search = req.nextUrl.searchParams.get('search') ?? undefined;

    const result = s.listSessions({ limit, offset, search });
    return Response.json(result);
  } catch (err) {
    return Response.json({ error: err instanceof Error ? err.message : '查询失败' }, { status: 500 });
  }
}

// 删除
export async function DELETE(req: NextRequest) {
  try {
    const sessionId = req.nextUrl.searchParams.get('id');
    if (!sessionId) return Response.json({ error: 'id 必填' }, { status: 400 });
    getStore().deleteSession(sessionId);
    return Response.json({ ok: true });
  } catch (err) {
    return Response.json({ error: err instanceof Error ? err.message : '删除失败' }, { status: 500 });
  }
}
