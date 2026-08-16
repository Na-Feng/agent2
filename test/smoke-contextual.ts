/**
 * 语境增强（Contextual Retrieval）冒烟：假 provider 离线验证。
 * 覆盖：批量生成与拼接入块、坏输出降级、超时降级、attachContext 拼接位置、parseContextArray 容错。
 * 运行：tsx test/smoke-contextual.ts
 */
import { createLLMContextualizer, attachContext, parseContextArray } from '../src/search/contextualizer';
import type { ChatProvider, ProtocolName } from '../src/llm/provider';
import type { ChatOptions, ChatResult } from '../src/llm/types';

let failed = 0;
function check(name: string, ok: boolean, detail = '') {
  console.log(`${ok ? '✓' : '✗'} ${name}${detail ? ' — ' + detail : ''}`);
  if (!ok) failed++;
}

function fakeProvider(reply: (prompt: string) => string, opts: { delayMs?: number } = {}): ChatProvider {
  return {
    name: 'openai-chat' as ProtocolName,
    async chat(o: ChatOptions): Promise<ChatResult> {
      if (opts.delayMs) await new Promise((r) => setTimeout(r, opts.delayMs));
      const prompt = (o.messages[0]?.content ?? '') as string;
      return { message: { role: 'assistant', content: reply(prompt) } };
    },
    async *chatStream() {
      yield { type: 'text_delta', delta: '' } as never;
    },
  };
}

async function main() {
  // 1. 正常批量：按批请求数返回 JSON 数组
  const calls: string[] = [];
  const ctx = createLLMContextualizer({
    provider: fakeProvider((prompt) => {
      calls.push(prompt);
      const n = (prompt.match(/【片段\d+】/g) ?? []).length;
      return JSON.stringify(Array.from({ length: n }, (_, i) => `第${i + 1}块的主题定位`));
    }),
    model: 'm',
    batchSize: 4,
  });
  const chunks = Array.from({ length: 10 }, (_, i) => ({ content: `内容${i}`.repeat(50), sectionPath: ['章节A'] }));
  const out = await ctx.contextualize(chunks, '测试手册');
  check('返回与输入等长', out.length === 10);
  check('全部生成语境', out.every((c) => c !== null));
  check('批量请求数 = ceil(10/4) = 3', calls.length === 3, `${calls.length} 次`);
  check('批内块数不超上限', calls.every((c) => (c.match(/【片段\d+】/g) ?? []).length <= 4));

  // 2. 坏输出降级：LLM 返回非 JSON → 该批 null，不抛错
  const bad = createLLMContextualizer({
    provider: fakeProvider(() => '我认为这些片段都很不错'),
    model: 'm',
    batchSize: 8,
  });
  const out2 = await bad.contextualize(chunks.slice(0, 3), '测试手册');
  check('坏输出降级为 null', out2.every((c) => c === null));

  // 3. 超时降级
  const slow = createLLMContextualizer({
    provider: fakeProvider(() => '["ok"]', { delayMs: 500 }),
    model: 'm',
    timeoutMs: 50,
  });
  const out3 = await slow.contextualize(chunks.slice(0, 2), '测试手册');
  check('超时降级为 null', out3.every((c) => c === null));

  // 4. 部分成功保留：LLM 少给了一条 → 已有的保留，缺的为 null
  const mismatch = createLLMContextualizer({
    provider: fakeProvider(() => '["只有一条"]'),
    model: 'm',
  });
  const out4 = await mismatch.contextualize(chunks.slice(0, 3), '测试手册');
  check('部分成功按位保留', JSON.stringify(out4) === JSON.stringify(['只有一条', null, null]));

  // 4b. 对象数组变体（实测网关会出现）→ 取对象内的字符串值
  const objArr = createLLMContextualizer({
    provider: fakeProvider(() => '[{"片段1":"对象语境一"},{"片段2":"对象语境二"}]'),
    model: 'm',
  });
  const out4b = await objArr.contextualize(chunks.slice(0, 2), '测试手册');
  check('对象数组按位还原', JSON.stringify(out4b) === JSON.stringify(['对象语境一', '对象语境二']));

  // 5. attachContext 拼接位置
  const withHeader = '# 手册 > 第五章\n\n正文内容';
  check('语境插在标题头之后', attachContext(withHeader, '讲保修政策') === '# 手册 > 第五章\n（语境：讲保修政策）\n\n正文内容');
  check('无标题头则前置', attachContext('纯文本', '定位') === '（语境：定位）\n\n纯文本');
  check('null 语境原样返回', attachContext(withHeader, null) === withHeader);

  // 6. parseContextArray 容错
  check('容忍 ```json 包裹', (parseContextArray('```json\n["a","b"]\n```') ?? []).length === 2);
  check('容忍前后杂文', parseContextArray('好的，结果如下：["a"] 以上。')?.[0] === 'a');
  check('非数组返回 null', parseContextArray('没有数组') === null);
  check('全 null 数组返回 null', parseContextArray('[123, 456]') === null);

  if (failed) {
    console.error(`\n${failed} 个用例失败`);
    process.exit(1);
  }
  console.log('\n全部通过');
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
