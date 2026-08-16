/**
 * 拒答原则测试：验证模型在冲突 / 版本差异 / Context 不足时的行为。
 *
 * 场景：
 *   1. Context 不足 → 拒答（"知识库中未找到"）
 *   2. 多资料冲突 → 明确指出冲突，不擅自选结论
 *   3. 版本差异 → 优先符合问题时间条件的版本
 *
 * 前置：data/kb.db 已索引
 * 运行：tsx test/run-refusal-test.ts
 */

import 'dotenv/config';
import path from 'node:path';
import { createProvider } from '../src/llm/provider';
import { createAgent } from '../src/llm/agent';
import { ToolRegistry } from '../src/tools/registry';
import { createSearchKnowledgeTool } from '../src/tools/search-knowledge';
import { SQLiteStore } from '../src/search/sqlite-store';
import { createModelScopeEmbedder } from '../src/search/embedder';
import { createSiliconFlowReranker } from '../src/search/reranker';
import { HybridSearch } from '../src/search/search';
import { Indexer } from '../src/search/indexer';
import { EvidenceValidator } from '../src/validation/evidence';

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
  const BASE = process.env.LLM_BASE_URL ?? '';
  const KEY = process.env.LLM_API_KEY ?? '';
  const MODEL = process.env.LLM_MODEL ?? '';
  const MS_KEY = process.env.MODELSCOPE_API_KEY ?? '';
  const SF_KEY = process.env.SILICONFLOW_API_KEY ?? '';
  if (!BASE || !KEY || !MODEL || !MS_KEY || !SF_KEY) {
    console.error('缺少环境变量');
    process.exit(1);
  }

  const store = new SQLiteStore(path.join(process.cwd(), 'data', 'kb.db'));
  const embedder = createModelScopeEmbedder({ apiKey: MS_KEY });
  const reranker = createSiliconFlowReranker({ apiKey: SF_KEY });
  const search = new HybridSearch(store, (t) => embedder.embed([t]).then((v) => v[0]), reranker);

  // 索引冲突/版本文档（幂等：存在就跳过）
  const indexer = new Indexer(store, embedder);
  const hasConflict = store.listDocuments().some((d) => d.title.includes('考勤制度'));
  if (!hasConflict) {
    await indexer.indexDocument({
      title: '考勤制度 2024 版',
      knowledgeBase: '员工制度',
      content: `# 考勤制度（2024 版）\n\n## 工作时间\n工作时间：周一至周五 9:00-18:00，午休 12:00-13:00。\n\n## 迟到规定\n迟到 30 分钟以内记迟到一次。`,
    });
    await indexer.indexDocument({
      title: '考勤制度 2025 版',
      knowledgeBase: '员工制度',
      content: `# 考勤制度（2025 版）\n\n## 工作时间\n工作时间：周一至周五 9:30-18:30，午休 12:00-13:30。\n\n## 迟到规定\n迟到 15 分钟以内记迟到一次，迟到 15-30 分钟记迟到两次。`,
    });
    await indexer.indexDocument({
      title: '公积金缴纳规定',
      knowledgeBase: '员工制度',
      content: `# 公积金缴纳规定\n\n公积金按工资的 12% 缴纳，个人和单位各承担 6%。`,
    });
    console.log('[init] 已索引冲突/版本测试文档');
  }

  const provider = createProvider({ baseUrl: BASE, apiKey: KEY, protocol: 'openai-chat' });
  const registry = new ToolRegistry();
  registry.register(createSearchKnowledgeTool({ search }));
  const agent = createAgent({
    provider,
    model: MODEL,
    tools: registry,
    evidenceValidator: new EvidenceValidator(reranker),
  });

  // ---- 用例 1：Context 不足 → 拒答 ----
  console.log('\n[用例1] Context 不足 → 拒答');
  {
    const r = await agent.run('公司食堂的菜谱是什么？');
    console.log(`  [回答] ${r.finalMessage.content}`);
    check('触发检索', r.executions.length >= 1, `exec=${r.executions.length}`);
    check('拒绝编造（含"未找到/没有相关信息"）', /未找到|没有相关信息|无法回答|没有资料/.test(r.finalMessage.content ?? ''), `content=${r.finalMessage.content}`);
    check('未编造菜谱内容', !/宫保鸡丁|红烧肉|西红柿鸡蛋/.test(r.finalMessage.content ?? ''));
  }

  // ---- 用例 2：多资料冲突 → 明确指出冲突 ----
  console.log('\n[用例2] 多资料冲突 → 明确指出');
  {
    const r = await agent.run('公司的考勤工作时间是几点到几点？');
    console.log(`  [回答] ${r.finalMessage.content}`);
    // 检索应命中两个版本
    check('检索到冲突资料', r.executions.length >= 1);
    // 模型应指出冲突（两版时间不同），而不是只说一个
    check('指出存在冲突/版本', /冲突|两版|不同|版本/.test(r.finalMessage.content ?? ''), `content=${r.finalMessage.content}`);
    check('提到两个时间', /9:00-18:00/.test(r.finalMessage.content ?? '') && /9:30-18:30/.test(r.finalMessage.content ?? ''));
  }

  // ---- 用例 3：版本差异 → 优先符合时间条件的版本 ----
  console.log('\n[用例3] 版本差异 → 按时间条件选版本');
  {
    const r = await agent.run('2025 年的考勤工作时间是几点？');
    console.log(`  [回答] ${r.finalMessage.content}`);
    check('回答 2025 版（9:30-18:30）', /9:30-18:30/.test(r.finalMessage.content ?? ''), `content=${r.finalMessage.content}`);
    check('明确指出冲突（两版不同）', /冲突|两处|不一致/.test(r.finalMessage.content ?? ''), `content=${r.finalMessage.content}`);
  }

  // ---- 用例 4：无冲突信息 → 正常回答 ----
  console.log('\n[用例4] 无冲突信息 → 正常回答');
  {
    const r = await agent.run('公积金按多少比例缴纳？');
    console.log(`  [回答] ${r.finalMessage.content}`);
    check('回答 12%', r.finalMessage.content?.includes('12%') ?? false, `content=${r.finalMessage.content}`);
  }

  console.log(`\n[test] 通过 ${passed} / 失败 ${failed}`);
  store.close();
  process.exit(failed > 0 ? 1 : 0);
}

main().catch((err) => {
  console.error('[test] 异常:', err);
  process.exit(1);
});
