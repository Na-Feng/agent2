/**
 * 会话存储 + 多轮记忆测试。
 *
 * 运行：tsx test/run-session-test.ts
 */

import path from 'node:path';
import fs from 'node:fs';
import { SessionStore } from '../src/session/session-store';

let passed = 0;
let failed = 0;

function check(name: string, cond: boolean, detail?: string) {
  if (cond) {
    passed++;
    console.log(`  ✓ ${name}`);
  } else {
    failed++;
    console.log(`  ✗ ${name}${detail ? ` — ${detail}` : ''}`);
  }
}

async function main() {
  const dbPath = path.join(process.cwd(), 'data', 'test-sessions.db');
  if (fs.existsSync(dbPath)) fs.rmSync(dbPath);
  const store = new SessionStore(dbPath);

  // ---- 用例 1：创建会话 ----
  console.log('\n[用例1] 创建会话');
  {
    const id = store.createSession({ model: 'deepseek-v4-flash' });
    check('返回会话 id', id.startsWith('s_'), `id=${id}`);
    check('会话存在', store.hasSession(id));
  }

  // ---- 用例 2：追加一轮消息 ----
  console.log('\n[用例2] 追加一轮消息');
  {
    const id = store.createSession({ title: '测试' });
    store.appendTurn(id, 1, [
      { role: 'user', content: 'X200 故障 E1 是什么？' },
      { role: 'assistant', content: 'E1 是温度传感器故障。[1]', toolCalls: null, toolCallId: null, citations: [{ marker: '[1]', id: 1, title: '手册' }] },
    ]);
    const msgs = store.getMessages(id);
    check('消息 2 条', msgs.length === 2, `n=${msgs.length}`);
    check('seq 0/1', msgs[0]?.seq === 0 && msgs[1]?.seq === 1);
    check('role 正确', msgs[0]?.role === 'user' && msgs[1]?.role === 'assistant');
    check('citations 存了', msgs[1]?.citations?.length === 1);
  }

  // ---- 用例 3：追加第二轮（多轮记忆） ----
  console.log('\n[用例3] 多轮追加');
  {
    const id = store.createSession();
    store.appendTurn(id, 1, [{ role: 'user', content: '第一问' }, { role: 'assistant', content: '第一答' }]);
    store.appendTurn(id, 2, [{ role: 'user', content: '第二问' }, { role: 'assistant', content: '第二答' }]);
    const msgs = store.getMessages(id);
    check('消息 4 条', msgs.length === 4);
    check('seq 连续 0-3', msgs.every((m, i) => m.seq === i));
    check('turn 归组', msgs[0]?.turn === 1 && msgs[2]?.turn === 2);
    check('顺序正确（第一问在前）', msgs[0]?.content === '第一问');
    check('updated_at 更新', store.listSessions().sessions[0]?.id === id);
  }

  // ---- 用例 4：会话列表 ----
  console.log('\n[用例4] 会话列表');
  {
    store.createSession({ title: '会话A' });
    store.createSession({ title: '会话B' });
    const { sessions: list } = store.listSessions();
    check('列表非空', list.length >= 2, `n=${list.length}`);
    check('含消息数', list[0]?.messageCount >= 0);
    check('按时间倒序', list[0]?.updatedAt >= (list[1]?.updatedAt ?? 0));
  }

  // ---- 用例 5：删除会话（级联） ----
  console.log('\n[用例5] 删除会话');
  {
    const id = store.createSession();
    store.appendTurn(id, 1, [{ role: 'user', content: '要删的' }]);
    store.deleteSession(id);
    check('会话删除', !store.hasSession(id));
    check('消息级联删', store.getMessages(id).length === 0);
  }

  // ---- 用例 6：工具调用消息 ----
  console.log('\n[用例6] 工具调用消息');
  {
    const id = store.createSession();
    store.appendTurn(id, 1, [
      { role: 'user', content: '查故障' },
      {
        role: 'assistant',
        content: null,
        toolCalls: [{ id: 'call_1', name: 'search_knowledge', arguments: '{"query":"E1"}' }],
        toolCallId: null,
        citations: null,
      },
      { role: 'tool', content: '{"results":[]}', toolCalls: null, toolCallId: 'call_1', citations: null },
      { role: 'assistant', content: 'E1 是温度传感器故障', toolCalls: null, toolCallId: null, citations: null },
    ]);
    const msgs = store.getMessages(id);
    check('4 条消息', msgs.length === 4);
    check('tool_calls 存了', msgs[1]?.toolCalls?.[0]?.name === 'search_knowledge');
    check('tool_call_id 配对', msgs[2]?.toolCallId === 'call_1');
  }

  store.close();
  if (fs.existsSync(dbPath)) fs.rmSync(dbPath);

  console.log(`\n[test] 通过 ${passed} / 失败 ${failed}`);
  process.exit(failed > 0 ? 1 : 0);
}

main().catch((err) => {
  console.error('[test] 异常:', err);
  process.exit(1);
});
