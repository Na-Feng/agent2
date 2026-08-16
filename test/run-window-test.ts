/**
 * 上下文窗口保护测试：checkWindow 三态（ok/compress/reject）。
 *
 * 运行：tsx test/run-window-test.ts
 */

import { createCompactionEngine } from '../src/llm/compaction';
import type { ChatMessage } from '../src/llm/types';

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

function makeMsgs(n: number, fillLen = 100): ChatMessage[] {
  const msgs: ChatMessage[] = [{ role: 'system', content: '你是助手。' }];
  for (let i = 0; i < n; i++) {
    msgs.push({ role: 'user', content: `问题 ${i}：${'填充'.repeat(fillLen)}` });
    msgs.push({ role: 'assistant', content: `回答 ${i}：${'内容'.repeat(fillLen)}` });
  }
  return msgs;
}

async function main() {
  // ---- 用例 1：小上下文 → ok ----
  console.log('\n[用例1] 小上下文 → ok');
  {
    const engine = createCompactionEngine({ contextWindow: 8000, thresholdRatio: 0.8 });
    const msgs = makeMsgs(2); // ~400 token
    const win = engine.checkWindow(msgs);
    check('status=ok', win.status === 'ok', `status=${win.status} used=${win.usedTokens}`);
  }

  // ---- 用例 2：中上下文 → compress ----
  console.log('\n[用例2] 中上下文 → compress');
  {
    const engine = createCompactionEngine({ contextWindow: 2000, thresholdRatio: 0.5 }); // 阈值 1000
    const msgs = makeMsgs(6, 100); // ~1200 token > 1000
    const win = engine.checkWindow(msgs);
    check('status=compress', win.status === 'compress', `status=${win.status} used=${win.usedTokens}`);
  }

  // ---- 用例 3：大上下文 → reject ----
  console.log('\n[用例3] 大上下文 → reject');
  {
    const engine = createCompactionEngine({ contextWindow: 1000, thresholdRatio: 0.8 }); // 阈值 800，拒绝 950
    const msgs = makeMsgs(6, 200); // ~2400 token > 950
    const win = engine.checkWindow(msgs);
    check('status=reject', win.status === 'reject', `status=${win.status} used=${win.usedTokens}`);
  }

  // ---- 用例 4：边界（compress 但未 reject） ----
  console.log('\n[用例4] 边界：compress 不 reject');
  {
    const engine = createCompactionEngine({ contextWindow: 1000, thresholdRatio: 0.5 }); // 阈值 500，拒绝 950
    const msgs = makeMsgs(4, 60); // ~650 token > 500 但 < 950
    const win = engine.checkWindow(msgs);
    check('status=compress（非 reject）', win.status === 'compress', `status=${win.status} used=${win.usedTokens}`);
  }

  console.log(`\n[test] 通过 ${passed} / 失败 ${failed}`);
  process.exit(failed > 0 ? 1 : 0);
}

main().catch((err) => {
  console.error('[test] 异常:', err);
  process.exit(1);
});
