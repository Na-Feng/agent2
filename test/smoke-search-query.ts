import { buildSearchQuery } from '../src/llm/agent';
import type { ChatMessage } from '../src/llm/types';

const hist: ChatMessage[] = [
  { role: 'user', content: '差旅报销的上限是多少' },
  { role: 'assistant', content: '差旅报销上限为每人每天 600 元…' },
];

const cases: { input: string; expected: string }[] = [
  // 指代词/承接词 → 拼接上文
  { input: '那出差的呢', expected: '差旅报销的上限是多少 那出差的呢' },
  { input: '这个怎么处理', expected: '差旅报销的上限是多少 这个怎么处理' },
  { input: '它能报销吗', expected: '差旅报销的上限是多少 它能报销吗' },
  // 短省略问 → 拼接
  { input: '怎么办', expected: '差旅报销的上限是多少 怎么办' },
  // 语义完整的新问题 → 不拼接（避免噪声）
  { input: '年假应该怎么申请', expected: '年假应该怎么申请' },
  { input: '公司的入职流程是什么样的，需要准备哪些材料', expected: '公司的入职流程是什么样的，需要准备哪些材料' },
  // 无历史 → 原样
  { input: '报销上限是多少', expected: '报销上限是多少' },
];

let fail = 0;
for (const c of cases) {
  const got = buildSearchQuery(c.input, c.input === '报销上限是多少' ? undefined : hist);
  const ok = got === c.expected;
  if (!ok) fail++;
  console.log(`${ok ? '✓' : '✗'} "${c.input}" → "${got}"${ok ? '' : ` (期望 "${c.expected}")`}`);
}
if (fail) { console.error(`${fail} 个用例失败`); process.exit(1); }
console.log('全部通过');
