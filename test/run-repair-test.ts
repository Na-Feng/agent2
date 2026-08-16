/**
 * 崩溃恢复测试：repairSession 合成 TOOL_OUTCOME_UNKNOWN。
 *
 * 运行：tsx test/run-repair-test.ts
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
  const dbPath = path.join(process.cwd(), 'data', 'test-repair.db');
  if (fs.existsSync(dbPath)) fs.rmSync(dbPath);
  const store = new SessionStore(dbPath);

  // ---- 用例 1：正常会话（工具已闭合）→ 无需修复 ----
  console.log('\n[用例1] 正常会话无需修复');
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
    store.repairSession(id);
    const msgs = store.getMessages(id);
    check('消息数不变（无未闭合）', msgs.length === 4, `n=${msgs.length}`);
    check('无 TOOL_OUTCOME_UNKNOWN', !msgs.some((m) => m.content?.includes('TOOL_OUTCOME_UNKNOWN')));
  }

  // ---- 用例 2：崩溃会话（工具未闭合）→ 合成结果 ----
  console.log('\n[用例2] 崩溃会话合成 TOOL_OUTCOME_UNKNOWN');
  {
    const id = store.createSession();
    store.appendTurn(id, 1, [
      { role: 'user', content: '查故障' },
      {
        role: 'assistant',
        content: null,
        toolCalls: [{ id: 'call_9', name: 'fetch_url', arguments: '{"url":"https://x.com"}' }],
        toolCallId: null,
        citations: null,
      },
      // 模拟崩溃：没有 tool 结果，直接结束
    ]);
    store.repairSession(id);
    const msgs = store.getMessages(id);
    check('合成 1 条 tool 消息', msgs.length === 3, `n=${msgs.length}`);
    const toolMsg = msgs[2];
    check('role=tool', toolMsg?.role === 'tool' ? true : false);
    check('toolCallId=call_9', toolMsg?.toolCallId === 'call_9' ? true : false);
    check('含 TOOL_OUTCOME_UNKNOWN', toolMsg?.content?.includes('TOOL_OUTCOME_UNKNOWN') ? true : false, `content=${toolMsg?.content?.slice(0, 60)}`);
    check('含决策指引', (toolMsg?.content?.includes('只读') || toolMsg?.content?.includes('幂等')) ? true : false);
  }

  // ---- 用例 3：多个未闭合调用 ----
  console.log('\n[用例3] 多个未闭合调用');
  {
    const id = store.createSession();
    store.appendTurn(id, 1, [
      { role: 'user', content: '查两个' },
      {
        role: 'assistant',
        content: null,
        toolCalls: [
          { id: 'call_a', name: 'search_knowledge', arguments: '{"query":"A"}' },
          { id: 'call_b', name: 'fetch_url', arguments: '{"url":"https://b.com"}' },
        ],
        toolCallId: null,
        citations: null,
      },
    ]);
    store.repairSession(id);
    const msgs = store.getMessages(id);
    const unknowns = msgs.filter((m) => m.content?.includes('TOOL_OUTCOME_UNKNOWN'));
    check('合成 2 条', unknowns.length === 2, `n=${unknowns.length}`);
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
