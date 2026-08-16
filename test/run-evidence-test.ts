/**
 * 引用验证测试：验证回答中的结构化引用 [1][2] 是否被证据支持。
 *
 * 流程：
 *   1. agent 带证据验证器运行（回答含 [1][2] 引用）
 *   2. 验证器用 Reranker 判断引用 ↔ 证据片段的相关性
 *   3. 输出 verdict（supported/partial/unsupported）
 *
 * 前置：
 *   - .env 配置 LLM_*（网关）、MODELSCOPE_API_KEY、SILICONFLOW_API_KEY
 *   - data/kb.db 已索引
 *
 * 运行：tsx test/run-evidence-test.ts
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

  // 检索组件
  const store = new SQLiteStore(path.join(process.cwd(), 'data', 'kb.db'));
  const embedder = createModelScopeEmbedder({ apiKey: MS_KEY });
  const reranker = createSiliconFlowReranker({ apiKey: SF_KEY });
  const search = new HybridSearch(store, (t) => embedder.embed([t]).then((v) => v[0]), reranker);

  // agent + 证据验证器
  const provider = createProvider({ baseUrl: BASE, apiKey: KEY, protocol: 'openai-chat' });
  const registry = new ToolRegistry();
  registry.register(createSearchKnowledgeTool({ search }));
  const agent = createAgent({
    provider,
    model: MODEL,
    tools: registry,
    evidenceValidator: new EvidenceValidator(reranker),
    systemPrompt:
      '你是企业知识库助手。回答必须基于检索到的资料，不要编造。\n' +
      '回答时在引用证据的句子末尾标注来源，格式如 [1]、[2]，对应检索结果的顺序。\n' +
      '每个检索到的片段都要编号：第一个片段 [1]，第二个 [2]，以此类推。\n' +
      '如果某个信息在检索结果中找不到，明确说明"知识库中未找到"，不要编造。',
  });

  // ---- 用例 1：回答含 [1][2] 引用，验证 verdict ----
  console.log('\n[用例1] 故障代码 E1（应含引用 + supported）');
  {
    const r = await agent.run('X200 显示故障代码 E1 是什么问题？怎么处理？');
    console.log(`  [回答] ${r.finalMessage.content}`);
    if (r.citationVerdicts?.length) {
      console.log('  [引用验证]');
      r.citationVerdicts.forEach((v) => {
        console.log(`    ${v.marker} ${v.verdict} (${v.score.toFixed(3)}) — ${v.title ?? ''} ${v.sectionPath?.join(' > ') ?? ''}`);
      });
    }
    check('回答含 [1] 引用', r.finalMessage.content?.includes('[1]') ? true : false);
    check('验证结果非空', r.citationVerdicts && r.citationVerdicts.length > 0 ? true : false);
    check('至少一个 supported', r.citationVerdicts?.some((v) => v.verdict === 'supported') ? true : false);
  }

  // ---- 用例 2：验证器单元（直接构造引用验证） ----
  console.log('\n[用例2] 验证器单元测试（直接调用）');
  {
    const validator = new EvidenceValidator(reranker);
    // 支持：回答内容与证据高度相关
    const supported = await validator.validate(
      '故障代码 E1 表示温度传感器故障，请断电重启设备。 [1]',
      [{ marker: '[1]', evidenceText: '故障代码 E1：温度传感器故障。请断电重启设备，若仍显示 E1，需更换传感器。' }],
    );
    check('高度相关 → supported', supported[0]?.verdict === 'supported', `v=${supported[0]?.verdict} s=${supported[0]?.score}`);
    // 不支持：回答内容与证据无关
    const unsupported = await validator.validate(
      '员工年假有 15 天。 [1]',
      [{ marker: '[1]', evidenceText: '故障代码 E1：温度传感器故障，请断电重启。' }],
    );
    check('无关 → unsupported', unsupported[0]?.verdict === 'unsupported', `v=${unsupported[0]?.verdict} s=${unsupported[0]?.score}`);
  }

  console.log(`\n[test] 通过 ${passed} / 失败 ${failed}`);
  store.close();
  process.exit(failed > 0 ? 1 : 0);
}

main().catch((err) => {
  console.error('[test] 异常:', err);
  process.exit(1);
});
