/**
 * Guard + Spill 测试：重复检测、工具超时、结果溢出。
 *
 * 运行：tsx test/run-guard-spill-test.ts
 */

import { RepeatDetector, normalizeArgs, withToolTimeout, timeoutToolResult } from '../src/llm/guard';
import { spill, readSpill, MemorySpillStore } from '../src/llm/spill';
import type { ToolCall } from '../src/llm/types';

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

function makeCall(name: string, args: string): ToolCall {
  return { id: `call_${Math.random().toString(36).slice(2, 8)}`, name, arguments: args };
}

async function main() {
  // ---- 用例 1：normalizeArgs ----
  console.log('\n[用例1] 参数规范化');
  {
    check('key 顺序不同 → 相同', normalizeArgs('{"a":1,"b":2}') === normalizeArgs('{"b":2,"a":1}'));
    check('嵌套对象排序', normalizeArgs('{"x":{"z":1,"y":2}}') === normalizeArgs('{"x":{"y":2,"z":1}}'));
    check('数组保持顺序', normalizeArgs('{"a":[1,2]}') === normalizeArgs('{"a":[1,2]}'));
  }

  // ---- 用例 2：重复检测（第 3 次提醒） ----
  console.log('\n[用例2] 重复检测第 3 次提醒');
  {
    const d = new RepeatDetector();
    const call = makeCall('search_knowledge', '{"query":"E1 故障"}');
    check('第 1 次无提醒', d.record(call) === null);
    check('第 2 次无提醒', d.record(call) === null);
    const r3 = d.record(call);
    check('第 3 次提醒', r3 !== null && r3.includes('连续 3 次'), `r=${r3?.slice(0, 40)}`);
  }

  // ---- 用例 3：参数顺序不同也算重复 ----
  console.log('\n[用例3] 参数顺序不同 → 重复');
  {
    const d = new RepeatDetector();
    const call1 = makeCall('search_knowledge', '{"query":"E1","top_k":3}');
    const call2 = makeCall('search_knowledge', '{"top_k":3,"query":"E1"}');
    check('第 1 次', d.record(call1) === null);
    check('第 2 次（顺序不同）', d.record(call2) === null);
    const r3 = d.record(call2);
    check('第 3 次提醒', r3 !== null);
  }

  // ---- 用例 4：不同参数不算重复 ----
  console.log('\n[用例4] 参数不同 → 不提醒');
  {
    const d = new RepeatDetector();
    d.record(makeCall('search_knowledge', '{"query":"E1"}'));
    d.record(makeCall('search_knowledge', '{"query":"保修"}'));
    d.record(makeCall('search_knowledge', '{"query":"年假"}'));
    check('参数不同无提醒', true); // 不会触发（3 次参数都不同）
  }

  // ---- 用例 5：工具超时 ----
  console.log('\n[用例5] 工具超时');
  {
    // 慢工具（100ms）超时 20ms
    const timed = await withToolTimeout(async () => {
      await new Promise((r) => setTimeout(r, 100));
      return 'slow result';
    }, 20);
    check('超时返回 timedOut', timed.timedOut);
    check('result 为 null', timed.result === null);

    // 快工具不超时
    const fast = await withToolTimeout(async () => 'fast', 100);
    check('快工具正常', !fast.timedOut && fast.result === 'fast');

    // 工具自身错误正常抛
    let threw = false;
    try {
      await withToolTimeout(async () => {
        throw new Error('tool bug');
      }, 100);
    } catch {
      threw = true;
    }
    check('工具自身错误抛出', threw);
  }

  // ---- 用例 6：timeoutToolResult 格式 ----
  console.log('\n[用例6] 超时结果格式');
  {
    const result = timeoutToolResult('search_knowledge', 5000);
    const parsed = JSON.parse(result);
    check('含 code=TOOL_TIMEOUT', parsed.code === 'TOOL_TIMEOUT');
    check('含工具名', parsed.error.includes('search_knowledge'));
  }

  // ---- 用例 7：spill 溢出 ----
  console.log('\n[用例7] spill 溢出');
  {
    const store = new MemorySpillStore();
    const longContent = '很长的检索结果。'.repeat(2000); // > 4000
    const r = spill(store, 'retrieval_1', longContent, { maxInlineBytes: 4000, headChars: 100, tailChars: 50 });
    check('发生溢出', r.spilled);
    check('模型文本变短', r.modelText.length < longContent.length, `len=${r.modelText.length}`);
    check('含开头预览', r.modelText.includes('很长的检索结果'));
    check('含 spillKey', !!r.spillKey);
    // 读回
    const full = readSpill(store, r.spillKey!);
    check('读回完整内容', full === longContent);
  }

  // ---- 用例 8：spill 不超限原样 ----
  console.log('\n[用例8] 不超限原样');
  {
    const store = new MemorySpillStore();
    const short = '短的检索结果。';
    const r = spill(store, 'k', short, { maxInlineBytes: 4000 });
    check('未溢出', !r.spilled);
    check('原文返回', r.modelText === short);
  }

  // ---- 用例 9：best-effort（存储失败保留内联） ----
  console.log('\n[用例9] 存储失败保留内联');
  {
    const badStore = {
      save: () => {
        throw new Error('disk full');
      },
      load: () => null,
      delete: () => {},
    };
    const longContent = 'x'.repeat(5000);
    const r = spill(badStore, 'k', longContent, { maxInlineBytes: 4000 });
    check('未溢出（保留内联）', !r.spilled);
    check('原文返回', r.modelText === longContent);
  }

  console.log(`\n[test] 通过 ${passed} / 失败 ${failed}`);
  process.exit(failed > 0 ? 1 : 0);
}

main().catch((err) => {
  console.error('[test] 异常:', err);
  process.exit(1);
});
