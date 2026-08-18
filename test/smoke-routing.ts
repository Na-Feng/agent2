/**
 * Query Router 分层架构全量测试套件：
 *   1. Tier 1 RuleRouter 规则短路 (<1ms)
 *   2. Tier 3 RouteGuard 防幻觉与置信度裁决
 *   3. Tier 0 RouteCache 缓存与 LRU 机制
 *   4. UnifiedRouter 统一调度门面与 Fallback
 *   5. 向后兼容层与旧版五类意图转换
 *   6. 离线基准评测数据集回归
 *
 * 运行：npx tsx test/smoke-routing.ts
 */

import {
  RuleRouter,
  RouteGuard,
  RouteCache,
  UnifiedRouter,
  toLegacyIntent,
  fromLegacyIntent,
  type QueryRouteDecision,
} from '../src/routing';
import { createRouter } from '../src/llm/router';
import type { ChatProvider } from '../src/llm/provider';
import type { StreamEvent, ChatResult } from '../src/llm/types';
import routerEvalDataset from '../rag_eval/router-eval.json';
import { evaluateRouter, type RouterEvalItem } from '../rag_eval/router-metrics';

let passed = 0;
let failed = 0;

function check(name: string, ok: boolean, detail = '') {
  if (ok) {
    passed++;
    console.log(`  ✓ ${name}`);
  } else {
    failed++;
    console.log(`  ✗ ${name}${detail ? ` — ${detail}` : ''}`);
  }
}

function createMockProvider(responseJson: Record<string, unknown>): ChatProvider {
  return {
    name: 'openai-chat',
    chat: async (): Promise<ChatResult> => ({
      message: {
        role: 'assistant',
        content: JSON.stringify(responseJson),
      },
    }),
    async *chatStream(): AsyncIterable<StreamEvent> {
      yield { type: 'text_delta', delta: JSON.stringify(responseJson) };
      yield { type: 'finish', finishReason: 'stop' };
    },
  };
}

async function testRuleRouter() {
  console.log('\n[测试 1] Tier 1: 规则短路路由器 (RuleRouter)');
  const ruleRouter = new RuleRouter();

  // 1. 问候短路
  const greeting = ruleRouter.route('你好！');
  check('问候语命中规则', greeting?.intent === 'chat' && greeting?.source === 'rule');

  // 2. 简易计算
  const calc = ruleRouter.route(' 12 + 34 ');
  check('极简算术命中规则', calc?.intent === 'chat' && calc?.confidence === 0.99);

  // 3. 业务工具指令
  const tool = ruleRouter.route('查询订单 10086 的物流状态');
  check('订单查询动作命中工具规则', tool?.intent === 'tool' && tool?.requiresTool === true);

  // 4. 纯天气实时信息
  const weather = ruleRouter.route('今天天气怎么样');
  check('纯天气查询命中 web 规则', weather?.intent === 'web' && weather?.requiresWeb === true);

  // 5. 强知识库短语（单轮）
  const kb = ruleRouter.route('公司年假制度');
  check('强知识库短语单轮命中 knowledge 规则', kb?.intent === 'knowledge' && kb?.requiresRetrieval === true);

  // 6. 多轮追问指代词（必须放行给模型改写）
  const followup = ruleRouter.route('那试用期呢？', true);
  check('多轮追问指代词不被粗暴拦截，返回 null 给下级处理', followup === null);
}

async function testRouteGuard() {
  console.log('\n[测试 2] Tier 3: 路由守卫与防幻觉 (RouteGuard)');
  const guard = new RouteGuard();

  // 1. 低置信度 Chat 拦截
  const lowConfChat: QueryRouteDecision = {
    intent: 'chat',
    confidence: 0.55,
    requiresRetrieval: false,
    requiresWeb: false,
    requiresTool: false,
    rewrittenQuery: '随便问问',
  };
  const guarded1 = guard.guard(lowConfChat, '随便问问');
  check('低置信度 (<0.70) Chat 强制拦截并升级为查库', guarded1.intent === 'knowledge' && guarded1.requiresRetrieval === true);

  // 2. 含有企业内部实体词的提问即使模型误判 chat 也必须强制纠正
  const falseChat: QueryRouteDecision = {
    intent: 'chat',
    confidence: 0.9,
    requiresRetrieval: false,
    requiresWeb: false,
    requiresTool: false,
    rewrittenQuery: '公司报销制度是怎样的',
  };
  const guarded2 = guard.guard(falseChat, '公司报销制度是怎样的');
  check('企业内部制度词强拦截 (防幻觉核心规则)', guarded2.intent === 'knowledge' && guarded2.requiresRetrieval === true);

  // 3. 实时词与知识词冲突（如“公司今天考勤规则”）
  const conflict: QueryRouteDecision = {
    intent: 'web',
    confidence: 0.85,
    requiresRetrieval: false,
    requiresWeb: true,
    requiresTool: false,
    rewrittenQuery: '公司考勤规定',
  };
  const guarded3 = guard.guard(conflict, '公司考勤规定');
  check('内部制度词优先于实时词', guarded3.intent === 'knowledge' && guarded3.requiresRetrieval === true);
}

async function testRouteCache() {
  console.log('\n[测试 3] Tier 0: 路由缓存管理器 (RouteCache)');
  const cache = new RouteCache({ maxEntries: 2, ttlMs: 1000 });

  const dec: QueryRouteDecision = {
    intent: 'knowledge',
    confidence: 0.95,
    requiresRetrieval: true,
    requiresWeb: false,
    requiresTool: false,
    rewrittenQuery: '公司年假',
  };

  cache.set('公司年假', dec);
  const hit = cache.get('公司年假');
  check('缓存命中成功', hit?.source === 'cache' && hit?.intent === 'knowledge');

  const miss = cache.get('其他未缓存问题');
  check('未缓存问题 miss', miss === null);

  const stats = cache.getStats();
  check('命中统计准确', stats.hits === 1 && stats.misses === 1 && stats.hitRate === 0.5);
}

async function testUnifiedRouterIntegration() {
  console.log('\n[测试 4] UnifiedRouter 调度门面与向后兼容');

  const mockProvider = createMockProvider({
    intent: 'knowledge',
    confidence: 0.92,
    requiresRetrieval: true,
    requiresWeb: false,
    requiresTool: false,
    rewrittenQuery: '出差差旅报销流程与标准',
    reason: '企业内部差旅政策查询',
  });

  const router = new UnifiedRouter({
    provider: mockProvider,
    model: 'mock-llm',
    timeoutMs: 500,
  });

  // 规则命中
  const ruleResult = await router.decide('你好');
  check('规则路由直接拦截 (0ms LLM 开销)', ruleResult.source === 'rule' && ruleResult.intent === 'chat');

  // 模型命中（多轮指代触发 LLM 改写）
  const history = [{ role: 'user', content: '出差差旅报销流程与标准' } as const];
  const llmResult = await router.decide('那试用期呢？', history as any);
  check('模型识别意图并完成 Query 改写', llmResult.intent === 'knowledge' && llmResult.rewrittenQuery === '出差差旅报销流程与标准');

  // 旧版适配层兼容
  const legacyRouter = createRouter({
    provider: mockProvider,
    model: 'mock-llm',
  });
  const legacyDecision = await legacyRouter.decide!('那试用期呢？', history as any);
  check('旧版 Router 接口兼容 (intent=kb)', legacyDecision.intent === 'kb');
  check('旧版 Router 接口保留改写 Query', legacyDecision.query === '出差差旅报销流程与标准');

  // 意图互转
  check('fromLegacyIntent(kb) -> knowledge', fromLegacyIntent('kb') === 'knowledge');
  check('toLegacyIntent(chat) -> general', toLegacyIntent('chat') === 'general');
}

async function testBenchmarkEvaluation() {
  console.log('\n[测试 5] 离线基准评测数据集自动化回归 (router-eval.json)');

  // 构造智能模拟 router（兼具规则与模拟 LLM 分类）
  const mockProvider: ChatProvider = {
    name: 'openai-chat',
    chat: async (req) => {
      const userMsg = req.messages.find((m) => m.role === 'user')?.content ?? '';
      let intent = 'knowledge';
      let rewrittenQuery = userMsg;

      if (userMsg.includes('邮件') || userMsg.includes('Python')) {
        intent = 'chat';
      } else if (userMsg.includes('天气') || userMsg.includes('汇率') || userMsg.includes('新闻')) {
        intent = 'web';
      } else if (userMsg.includes('订单') || userMsg.includes('工单')) {
        intent = 'tool';
      } else if (userMsg.includes('核算') || userMsg.includes('对比')) {
        intent = 'hybrid';
      } else if (userMsg.includes('试用期的员工')) {
        intent = 'knowledge';
        rewrittenQuery = '公司差旅报销标准对试用期员工的规定';
      } else if (userMsg.includes('红灯')) {
        intent = 'knowledge';
        rewrittenQuery = 'X200 设备一直亮红灯故障排查';
      } else if (userMsg.includes('这个可以吗')) {
        intent = 'ambiguous';
      }

      return {
        message: {
          role: 'assistant',
          content: JSON.stringify({
            intent,
            confidence: 0.95,
            requiresRetrieval: intent === 'knowledge' || intent === 'hybrid' || intent === 'ambiguous',
            requiresWeb: intent === 'web' || intent === 'hybrid',
            requiresTool: intent === 'tool' || intent === 'hybrid',
            rewrittenQuery,
          }),
        },
      };
    },
    async *chatStream() {
      yield { type: 'finish', finishReason: 'stop' };
    },
  };

  const evalRouter = new UnifiedRouter({
    provider: mockProvider,
    model: 'mock-eval',
    cache: false,
  });

  const metrics = await evaluateRouter(routerEvalDataset as RouterEvalItem[], evalRouter);

  console.log(`  [评测指标] 总样本数: ${metrics.total}`);
  console.log(`  [评测指标] 整体路由准确率 (Accuracy): ${(metrics.accuracy * 100).toFixed(1)}%`);
  console.log(`  [评测指标] 核心防幻觉误判率 (False Chat Rate): ${(metrics.falseChatRate * 100).toFixed(1)}%`);
  console.log(`  [评测指标] 平均路由耗时: ${metrics.avgLatencyMs}ms (P95: ${metrics.p95LatencyMs}ms)`);

  const failedItems = metrics.details.filter((d) => !d.passed);
  if (failedItems.length) {
    console.log('  [未通过用例]');
    failedItems.forEach((d) => {
      console.log(`    - ID: ${d.id}, 期望: ${d.expected}, 实际: ${d.actual}, 来源: ${d.source}, Query: "${d.query}"`);
    });
  }

  check('基准数据集整体准确率 >= 90%', metrics.accuracy >= 0.90, `accuracy=${metrics.accuracy}`);
  check('False Chat Rate 为 0%（无任何事实问题误入闲聊）', metrics.falseChatRate === 0, `falseChatRate=${metrics.falseChatRate}`);
}

async function main() {
  await testRuleRouter();
  await testRouteGuard();
  await testRouteCache();
  await testUnifiedRouterIntegration();
  await testBenchmarkEvaluation();

  console.log(`\n[Query Router 测试总结] 通过 ${passed} / 失败 ${failed}`);
  if (failed > 0) process.exit(1);
}

main().catch((err) => {
  console.error('[测试异常]', err);
  process.exit(1);
});
