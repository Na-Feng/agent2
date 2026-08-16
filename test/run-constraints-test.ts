/**
 * 超时与止损测试。
 *
 * 运行：tsx test/run-constraints-test.ts
 */

import { withAgentTimeout, FailureTracker } from '../src/llm/constraints';
import type { AgentStreamEvent } from '../src/llm/agent';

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
  // ---- 用例 1：withAgentTimeout 超时中断 ----
  console.log('\n[用例1] 全局超时中断');
  {
    const events: string[] = [];
    await withAgentTimeout(200, (ev: AgentStreamEvent) => {
      events.push(ev.type === 'error' ? `error:${ev.message.slice(0, 20)}` : ev.type);
    }, async () => {
      // 模拟慢操作（300ms > 超时 200ms）
      await new Promise((r) => setTimeout(r, 300));
    });
    check('超时返回 error 事件', events.some((e) => e.startsWith('error:响应超时')), `events=${events.join(',')}`);
  }

  // ---- 用例 2：withAgentTimeout 正常完成不中断 ----
  console.log('\n[用例2] 正常完成不中断');
  {
    let completed = false;
    await withAgentTimeout(2000, () => {}, async () => {
      await new Promise((r) => setTimeout(r, 50));
      completed = true;
    });
    check('正常完成', completed);
  }

  // ---- 用例 3：FailureTracker 连续失败止损 ----
  console.log('\n[用例3] 连续失败止损');
  {
    const tracker = new FailureTracker(3);
    check('第 1 次失败不触发', !tracker.record(false));
    check('第 2 次失败不触发', !tracker.record(false));
    check('第 3 次失败触发', tracker.record(false));
    check('止损提示含"停止"', tracker.stopPrompt().includes('停止'));
  }

  // ---- 用例 4：成功重置失败计数 ----
  console.log('\n[用例4] 成功重置计数');
  {
    const tracker = new FailureTracker(3);
    tracker.record(false);
    tracker.record(false);
    check('成功后重置', !tracker.record(true)); // 成功重置，不触发
    tracker.record(false);
    tracker.record(false);
    check('重置后重新累计到阈值', tracker.record(false)); // 2 次失败 + 这次 = 3
  }

  console.log(`\n[test] 通过 ${passed} / 失败 ${failed}`);
  process.exit(failed > 0 ? 1 : 0);
}

main().catch((err) => {
  console.error('[test] 异常:', err);
  process.exit(1);
});
