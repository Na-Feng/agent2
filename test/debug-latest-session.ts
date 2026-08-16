import 'dotenv/config';
import path from 'node:path';
import { SessionStore } from '../src/session/session-store';

async function main() {
  const sStore = new SessionStore(path.join(process.cwd(), 'data', 'sessions.db'));
  const { sessions } = sStore.listSessions();
  console.log(`共 ${sessions.length} 个会话:`);
  for (const s of sessions.slice(0, 3)) {
    console.log(`\n=== ${s.id} | ${s.title} | ${s.messageCount} 条 ===`);
    const msgs = sStore.getMessages(s.id);
    for (const m of msgs) {
      const content = (m.content ?? '').slice(0, 80);
      console.log(`  [${m.role}] ${content}`);
    }
  }
  sStore.close();
}
main();
