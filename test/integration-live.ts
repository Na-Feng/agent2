/**
 * 真实链路集成测试：真实 LLM + embedding + reranker + 本地 kb.db。
 * 覆盖：fast 知识库问答（引用+落日志）、多轮追问（指代消解）、常识短路、deep 模式（真实 executions）。
 * 运行：tsx test/integration-live.ts
 */
import 'dotenv/config';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createProvider } from '../src/llm/provider';
import { buildSearchQuery } from '../src/llm/agent';
import { createLoggingAgent } from '../src/llm/agent-logging';
import { ToolRegistry } from '../src/tools/registry';
import { createSearchKnowledgeTool } from '../src/tools/search-knowledge';
import { createFetchUrlTool } from '../src/tools/fetch-url';
import { SQLiteStore } from '../src/search/sqlite-store';
import { createModelScopeEmbedder } from '../src/search/embedder';
import { createSiliconFlowReranker } from '../src/search/reranker';
import { HybridSearch } from '../src/search/search';
import { EvidenceValidator } from '../src/validation/evidence';
import type { AgentStreamEvent } from '../src/llm/agent';
import type { ChatMessage } from '../src/llm/types';

function requireEnv(n: string) { const v = process.env[n]; if (!v) throw new Error(`缺 ${n}`); return v; }

async function main() {
  const store = new SQLiteStore(path.join(process.cwd(), 'data', 'kb.db'));
  const embedder = createModelScopeEmbedder({ apiKey: requireEnv('MODELSCOPE_API_KEY') });
  const reranker = createSiliconFlowReranker({ apiKey: requireEnv('SILICONFLOW_API_KEY') });
  const search = new HybridSearch(store, (t) => embedder.embed([t]).then((v) => v[0]), reranker);

  const registry = new ToolRegistry();
  registry.register(createSearchKnowledgeTool({ search }));
  registry.register(createFetchUrlTool());
  const provider = createProvider({ baseUrl: requireEnv('LLM_BASE_URL'), apiKey: requireEnv('LLM_API_KEY'), protocol: 'openai-chat' });

  const tmpLog = path.join(os.tmpdir(), `integration-live-${Date.now()}.ndjson`);
  const logging = createLoggingAgent({
    provider,
    model: requireEnv('LLM_MODEL'),
    tools: registry,
    evidenceValidator: new EvidenceValidator(createSiliconFlowReranker({ apiKey: requireEnv('SILICONFLOW_API_KEY') })),
    logFilePath: tmpLog,
  });
  const { fastRagWithLog, runWithLogStream } = logging;

  const retrieve = async (q: string) => {
    const results = await search.search({ query: q, topK: 5 });
    return results.map((r) => ({ content: r.content, docId: r.docId, title: r.title, sectionPath: r.sectionPath, score: r.score }));
  };

  // ---------- 用例 1：fast 知识库问答 ----------
  console.log('\n===== 用例 1：fast 模式知识库问答 =====');
  let t0 = Date.now();
  let answer = '';
  let citations: unknown = null;
  let sawToolStart = false;
  await fastRagWithLog('X200 显示 E1 故障代码，怎么处理？', {
    retrieve, retrievalThreshold: 0.3, allowedTools: ['fetch_url'],
  }, (ev: AgentStreamEvent) => {
    if (ev.type === 'text_delta') answer += ev.delta;
    if (ev.type === 'citations') citations = ev.citations;
    if (ev.type === 'tool_start') sawToolStart = true;
  });
  console.log(`[1] ${Date.now() - t0}ms，回答 ${answer.length} 字`);
  console.log(`[1] 回答: ${answer.slice(0, 180)}${answer.length > 180 ? '…' : ''}`);
  const cits = (citations as { marker: string; title: string; verdict?: string }[]) ?? [];
  console.log(`[1] citations: ${cits.map((c) => `${c.marker}《${c.title}》verdict=${c.verdict ?? '-'}`).join(' | ') || '无'}`);
  console.log(`[1] 检索事件(tool_start): ${sawToolStart ? '有' : '无'}`);

  // ---------- 用例 2：多轮追问（指代消解） ----------
  console.log('\n===== 用例 2：多轮追问 =====');
  const history: ChatMessage[] = [
    { role: 'user', content: '公司的考勤制度里迟到怎么处理？' },
    { role: 'assistant', content: '根据《考勤制度 2025 版》，迟到 30 分钟以内…（上轮回答）' },
  ];
  console.log(`[2] buildSearchQuery("那远程办公的呢") → "${buildSearchQuery('那远程办公的呢', history)}"`);
  console.log(`[2] buildSearchQuery("公积金缴纳比例是多少") → "${buildSearchQuery('公积金缴纳比例是多少', history)}"`);
  t0 = Date.now();
  answer = ''; citations = null;
  await fastRagWithLog('那远程办公的呢', {
    retrieve, retrievalThreshold: 0.3, allowedTools: ['fetch_url'],
  }, (ev: AgentStreamEvent) => {
    if (ev.type === 'text_delta') answer += ev.delta;
    if (ev.type === 'citations') citations = ev.citations;
  }, history);
  console.log(`[2] ${Date.now() - t0}ms，回答: ${answer.slice(0, 160)}${answer.length > 160 ? '…' : ''}`);
  const cits2 = (citations as { marker: string; title: string }[]) ?? [];
  console.log(`[2] citations: ${cits2.map((c) => `${c.marker}《${c.title}》`).join(' | ') || '无'}`);
  const mentionRemote = /远程|居家/.test(answer);
  console.log(`[2] 回答是否切到远程办公主题: ${mentionRemote ? '是 ✓' : '否 ✗'}`);

  // ---------- 用例 3：常识短路 ----------
  console.log('\n===== 用例 3：常识短路（你好） =====');
  t0 = Date.now();
  answer = ''; sawToolStart = false;
  await fastRagWithLog('你好', {
    retrieve: async () => { console.log('[3] ✗ 不应触发检索'); return await retrieve('你好'); },
    allowedTools: ['fetch_url'],
  }, (ev: AgentStreamEvent) => {
    if (ev.type === 'text_delta') answer += ev.delta;
    if (ev.type === 'tool_start') sawToolStart = true;
  });
  console.log(`[3] ${Date.now() - t0}ms，检索事件: ${sawToolStart ? '有(✗ 预期无)' : '无 ✓'}`);
  console.log(`[3] 回答: ${answer.slice(0, 100)}`);

  // ---------- 用例 4：deep 模式（真实 executions） ----------
  console.log('\n===== 用例 4：deep 模式 =====');
  t0 = Date.now();
  const events: AgentStreamEvent[] = [];
  const result = await runWithLogStream('2025 版考勤制度和 2024 版有什么区别？', (ev) => {
    events.push(ev);
  });
  answer = events.filter((e): e is { type: 'text_delta'; delta: string } => e.type === 'text_delta').map((e) => e.delta).join('');
  const toolStarts = events.filter((e) => e.type === 'tool_start');
  console.log(`[4] ${Date.now() - t0}ms，回答 ${answer.length} 字`);
  console.log(`[4] 工具调用: ${toolStarts.map((e) => (e as { name: string }).name).join(', ') || '无'}`);
  console.log(`[4] result.executions=${result.executions.length} iterations=${result.iterations} messages=${result.messages.length} queryId=${result.queryId}`);
  console.log(`[4] citations: ${result.citations?.map((c) => `${c.marker}《${c.title}》${c.verdict ? '/' + c.verdict : ''}`).join(' | ') || '无'}`);
  console.log(`[4] 回答片段: ${answer.slice(0, 160)}…`);

  // ---------- 日志核对 ----------
  console.log('\n===== 日志核对 =====');
  const lines = fs.readFileSync(tmpLog, 'utf-8').trim().split('\n').filter(Boolean);
  console.log(`共 ${lines.length} 条日志：`);
  for (const line of lines) {
    const r = JSON.parse(line);
    console.log(`  query="${r.query.slice(0, 30)}" retrieved=${r.retrieved?.length ?? 0}条 citations=${r.citations?.length ?? 0}个 took=${r.took_ms}ms${r.error ? ` error=${r.error}` : ''}`);
  }
  fs.rmSync(tmpLog, { force: true });
  store.close();
}

main().catch((err) => { console.error('集成测试失败:', err); process.exit(1); });
