/**
 * 上下文压缩测试：验证压力触发、工具配对平衡、溢出恢复。
 *
 * 运行：tsx test/run-compaction-test.ts
 */

import { createCompactionEngine, findCompressRange, estimateMessagesTokens } from '../src/llm/compaction';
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

function makeLongMessages(n: number): ChatMessage[] {
  const msgs: ChatMessage[] = [{ role: 'system', content: '你是助手。' }];
  for (let i = 0; i < n; i++) {
    msgs.push({ role: 'user', content: `用户问题 ${i}：这是一个很长的内容用于撑大上下文窗口。${'填充内容'.repeat(200)}` });
    msgs.push({ role: 'assistant', content: `回答 ${i}：这是对应回答。${'回答内容'.repeat(200)}` });
  }
  return msgs;
}

/** 构造带工具调用的消息（配对） */
function makeToolMessages(): ChatMessage[] {
  return [
    { role: 'system', content: '你是助手。' },
    { role: 'user', content: '查一下故障代码。' },
    {
      role: 'assistant',
      content: null,
      toolCalls: [{ id: 'call_1', name: 'search_knowledge', arguments: '{"query":"E1"}' }],
    },
    { role: 'tool', toolCallId: 'call_1', name: 'search_knowledge', content: '{"results":[{"content":"E1 是温度传感器故障"}]}' },
    { role: 'assistant', content: 'E1 是温度传感器故障，请断电重启。[1]' },
    { role: 'user', content: '那保修呢？' },
    { role: 'assistant', content: '保修 24 个月。[1]' },
  ];
}

async function main() {
  // ---- 用例 1：findCompressRange 基本 ----
  console.log('\n[用例1] findCompressRange');
  {
    const msgs = makeLongMessages(5);
    const range = findCompressRange(msgs, 1000);
    check('找到压缩区间', range !== null, `range=${JSON.stringify(range)}`);
    check('区间从 1 开始', range?.start === 1);
    check('区间结束 < 总长', (range?.end ?? 0) < msgs.length, `end=${range?.end} len=${msgs.length}`);
  }

  // ---- 用例 2：工具配对平衡 ----
  console.log('\n[用例2] 工具配对平衡');
  {
    const msgs = makeToolMessages();
    // 小 retainTokens 强制压缩到接近开头
    const range = findCompressRange(msgs, 10);
    if (range) {
      // 检查区间内：如果有 tool 消息，它的 tool_call 必须在区间内
      for (let i = range.start; i < range.end; i++) {
        const msg = msgs[i];
        if (msg.role === 'tool' && msg.toolCallId) {
          // 找 tool_call 在区间内
          const callInRange = msgs.slice(range.start, range.end).some(
            (m) => m.role === 'assistant' && m.toolCalls?.some((tc) => tc.id === msg.toolCallId),
          );
          check(`tool 消息 ${msg.toolCallId} 的 tool_call 配对在区间内`, callInRange);
        }
      }
    } else {
      check('消息太少不压缩（跳过）', true);
    }
  }

  // ---- 用例 3：maybeCompress 压力触发 ----
  console.log('\n[用例3] 压力触发压缩');
  {
    const msgs = makeLongMessages(10); // 大消息
    const engine = createCompactionEngine({ contextWindow: 8000, thresholdRatio: 0.5, retainTokens: 500 });
    const result = await engine.maybeCompress(msgs);
    // 无 provider → 用截断摘要
    const before = estimateMessagesTokens(msgs);
    const after = estimateMessagesTokens(result.messages);
    check('发生压缩', result.compacted);
    check('压缩后 token 减小', after < before, `before=${before} after=${after}`);
    check('移除消息数 > 0', result.removedCount > 0, `removed=${result.removedCount}`);
    check('保留 system', result.messages[0]?.role === 'system');
    check('有摘要消息', result.messages.some((m) => m.content?.includes('摘要')));
  }

  // ---- 用例 4：不超阈值不压缩 ----
  console.log('\n[用例4] 小上下文不压缩');
  {
    const msgs = makeLongMessages(2); // 小
    const engine = createCompactionEngine({ contextWindow: 8000, thresholdRatio: 0.9 });
    const result = await engine.maybeCompress(msgs);
    check('未压缩', !result.compacted);
    check('消息不变', result.messages.length === msgs.length);
  }

  // ---- 用例 5：forceCompress ----
  console.log('\n[用例5] 强制压缩');
  {
    const msgs = makeLongMessages(8);
    const engine = createCompactionEngine({ retainTokens: 300 });
    const result = await engine.forceCompress(msgs);
    check('强制压缩发生', result.compacted);
    check('消息数减少', result.messages.length < msgs.length, `len=${result.messages.length}`);
  }

  console.log(`\n[test] 通过 ${passed} / 失败 ${failed}`);
  process.exit(failed > 0 ? 1 : 0);
}

main().catch((err) => {
  console.error('[test] 异常:', err);
  process.exit(1);
});
