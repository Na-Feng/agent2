/**
 * 埋点日志测试：验证 agent 回答后日志落盘 + 用户行为更新。
 *
 * 前置：.env 配置 + data/kb.db 已索引（网关可用时跑真实 agent；
 *       网关不可用时只测 logger 单元）
 *
 * 运行：tsx test/run-logging-test.ts
 */

import 'dotenv/config';
import path from 'node:path';
import fs from 'node:fs';
import { QueryLogger } from '../src/logging/query-log';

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
  const logPath = path.join(process.cwd(), 'rag_eval', 'logs', 'test-queries.ndjson');

  // ---- 用例 1：logger 单元（不依赖 LLM） ----
  console.log('\n[用例1] QueryLogger 单元测试');
  {
    // 清理旧文件
    if (fs.existsSync(logPath)) fs.rmSync(logPath);

    const logger = new QueryLogger({ filePath: logPath });

    // 1. 记录一条查询
    const qid = await logger.logQuery({
      query: 'X200 故障代码 E1 怎么处理',
      retrieved: [
        { docId: 'doc_a', title: 'X200 手册', score: 0.9 },
        { docId: 'doc_b', title: '售后 FAQ', score: 0.8 },
      ],
      citations: [
        { marker: '[1]', id: 1, title: 'X200 手册', sectionPath: ['第四章 故障排查'], page: null, verdict: 'supported', score: 0.99 },
      ],
      verdicts: [
        { marker: '[1]', verdict: 'supported', score: 0.99, title: 'X200 手册', sectionPath: ['第四章 故障排查'], page: null },
      ],
      took_ms: 1234,
    });
    check('logQuery 返回 queryId', qid.startsWith('q_'), `id=${qid}`);

    // 2. 日志落盘
    const all = await logger.readAll();
    check('日志落盘 1 条', all.length === 1, `n=${all.length}`);
    check('含 query', all[0]?.query.includes('E1'));
    check('含 retrieved', all[0]?.retrieved.length === 2);
    check('含 citations', all[0]?.citations?.length === 1);
    check('含 took_ms', all[0]?.took_ms === 1234);

    // 3. 用户行为更新（点击 + 点赞）
    await logger.updateFeedback(qid, { clicked: '[1]', feedback: 'up' });
    const updated = await logger.readAll();
    check('更新后 clicked=[1]', updated[0]?.clicked === '[1]');
    check('更新后 feedback=up', updated[0]?.feedback === 'up');
    check('更新不丢原字段', updated[0]?.retrieved?.length === 2);
  }

  // ---- 用例 2：不存在的 queryId 更新（追加独立行为记录） ----
  console.log('\n[用例2] 未知 queryId 更新');
  {
    const logger = new QueryLogger({ filePath: logPath });
    await logger.updateFeedback('q_unknown', { feedback: 'down' });
    const all = await logger.readAll();
    const orphan = all.find((r) => r.query_id === 'q_unknown');
    check('追加独立行为记录', !!orphan && orphan.feedback === 'down');
  }

  // ---- 用例 3：真实 agent + 埋点（网关可用时） ----
  console.log('\n[用例3] 真实 agent + 埋点（网关可用时）');
  {
    const hasLLM = process.env.LLM_BASE_URL && process.env.LLM_API_KEY && process.env.LLM_MODEL;
    if (hasLLM) {
      const { createLoggingAgent } = await import('../src/llm/agent-logging.js');
      const { createProvider } = await import('../src/llm/provider.js');
      const { ToolRegistry } = await import('../src/tools/registry.js');
      const { createSearchKnowledgeTool } = await import('../src/tools/search-knowledge.js');
      const { SQLiteStore } = await import('../src/search/sqlite-store.js');
      const { createModelScopeEmbedder } = await import('../src/search/embedder.js');
      const { createSiliconFlowReranker } = await import('../src/search/reranker.js');
      const { HybridSearch } = await import('../src/search/search.js');
      const { EvidenceValidator } = await import('../src/validation/evidence.js');

      const store = new SQLiteStore(path.join(process.cwd(), 'data', 'kb.db'));
      const embedder = createModelScopeEmbedder({ apiKey: process.env.MODELSCOPE_API_KEY ?? '' });
      const reranker = createSiliconFlowReranker({ apiKey: process.env.SILICONFLOW_API_KEY ?? '' });
      const search = new HybridSearch(store, (t) => embedder.embed([t]).then((v) => v[0]), reranker);
      const registry = new ToolRegistry();
      registry.register(createSearchKnowledgeTool({ search }));
      const provider = createProvider({
        baseUrl: process.env.LLM_BASE_URL!,
        apiKey: process.env.LLM_API_KEY!,
        protocol: 'openai-chat',
      });

      const { runWithLog, updateFeedback } = createLoggingAgent({
        provider,
        model: process.env.LLM_MODEL!,
        tools: registry,
        evidenceValidator: new EvidenceValidator(reranker),
        logFilePath: logPath,
      });

      const result = await runWithLog('X200 故障代码 E1 怎么处理？');
      check('agent 回答成功', !!result.finalMessage.content);
      check('queryId 生成', result.queryId.startsWith('q_'));
      const all = await new QueryLogger({ filePath: logPath }).readAll();
      const myLog = all.find((r) => r.query_id === result.queryId);
      check('日志含本次查询', !!myLog);
      check('日志含 retrieved', (myLog && myLog.retrieved.length > 0) ? true : false);
      check('日志含 citations', (myLog && myLog.citations.length > 0) ? true : false);
      check('日志含 verdicts', (myLog && myLog.verdicts.length > 0) ? true : false);
      check('日志含 took_ms', (myLog && myLog.took_ms > 0) ? true : false);

      await updateFeedback(result.queryId, { feedback: 'up' });
      const after = (await new QueryLogger({ filePath: logPath }).readAll()).find((r) => r.query_id === result.queryId);
      check('用户反馈更新成功', after?.feedback === 'up');
      store.close();
    } else {
      console.log('  （未配置 LLM，跳过真实 agent 测试）');
      check('跳过（无 LLM 配置）', true);
    }
  }

  console.log(`\n[test] 通过 ${passed} / 失败 ${failed}`);
  process.exit(failed > 0 ? 1 : 0);
}

main().catch((err) => {
  console.error('[test] 异常:', err);
  process.exit(1);
});
