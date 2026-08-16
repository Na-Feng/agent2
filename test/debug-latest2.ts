/**
 * Debug: 查看最新会话（含工具调用轨迹），定位"慢/空回答/没结果"。
 */
import 'dotenv/config';
import path from 'node:path';
import { SessionStore } from '../src/session/session-store';

async function main() {
  const sStore = new SessionStore(path.join(process.cwd(), 'data', 'sessions.db'));
  const { sessions } = sStore.listSessions({ limit: 3 });
  for (const s of sessions) {
    console.log(`\n=== ${s.id} | ${s.title} | ${s.messageCount} 条 | ${new Date(s.updatedAt).toLocaleString()} ===`);
    const msgs = sStore.getMessages(s.id);
    for (const m of msgs) {
      const content = (m.content ?? '').slice(0, 150);
      const toolInfo = m.toolCalls
        ? ` [tool_calls=${JSON.stringify(m.toolCalls).slice(0, 100)}]`
        : m.toolCallId
          ? ` [tool_result=${m.toolCallId}]`
          : '';
      console.log(`  [${m.role}] ${content}${toolInfo}`);
    }
  }
  sStore.close();
}
main();
