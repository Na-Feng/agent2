import 'dotenv/config';
import path from 'node:path';
import { SessionStore } from '../src/session/session-store';

async function main() {
  const sStore = new SessionStore(path.join(process.cwd(), 'data', 'sessions.db'));
  const msgs = sStore.getMessages('s_msuc8psbas7y');
  // 看完整消息（不截断）+ turn/seq
  for (const m of msgs) {
    console.log(`[turn=${m.turn} seq=${m.seq} role=${m.role}] ${(m.content ?? '').slice(0, 150)}`);
  }
  sStore.close();
}
main();
