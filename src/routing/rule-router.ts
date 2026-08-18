/**
 * Tier 1: 规则路由器（Rule Router）
 *
 * 目标：在 <1ms 内对高确定性意图进行零成本短路，避免无意义调用小模型。
 *
 * 处理范围：
 *   1. 纯闲聊/问候/极简计算/通用写作（若不含内部词）→ 直接 short-circuit 为 chat
 *   2. 明显企业内部知识问题（且无多轮指代特征）→ 直接 short-circuit 为 knowledge
 *   3. 明显外部实时数据问题（天气/汇率/股价/新闻）→ 直接 short-circuit 为 web
 *   4. 明显结构化动作指令（查询订单/执行操作）→ 直接 short-circuit 为 tool
 *   5. 未命中或疑似多轮指代时 → 返回 null，由下级 Small LLM Router 接管
 */

import type { QueryRouteDecision } from './types';

const CHAT_GREETINGS = /^(你好|您好|嗨|hello|hi|hey|早安|早上好|晚安|在吗|在么|谢谢|多谢|感谢|thanks|thank you|再见|拜拜|哈哈|呵呵|哦哦|好的|收到|ok|okay)[!！~。.]*$/i;
const SIMPLE_CALC = /^\s*(\d+(\.\d+)?)\s*[\+\-\*\/]\s*(\d+(\.\d+)?)\s*(=|等于几|等于多少|是多少|等于)?\s*[?？]?\s*$/;

// 强企业知识库信号
const STRONG_KB_KEYWORDS = /公司|本公司|制度|考勤|报销|年假|公积金|手册|售后|保修|故障|请假|差旅|员工|流程|规定|规程|绩效|调休|发票|审批|底薪|薪资|职级|试用期/;

// 纯外部实时信号
const PURE_REALTIME_KEYWORDS = /(天气|气温|下雨吗|降雨|台风|实时汇率|今天股票|今日股价|当日新闻|今日头条|新闻|大新闻|最新资讯|热搜|行情)/;

// 业务工具动作信号
const TOOL_ACTION_PATTERNS = [
  /^(请|帮我|麻烦)?\s*(查询|查看|查一下|获取|检索|重置)\s*(订单|工单|运单|快递单号|流水号|账号|用户)/i,
  /^(请|帮我|麻烦)?\s*(创建|新增|删除|修改|更新|执行|触发|重启|重置)\s*(用户|订单|工单|任务|流水线|服务|容器|账号)/i,
  /^(查询|查看|获取)?\s*(订单|工单|运单|流水号)\s*[A-Za-z0-9_-]{4,}/i,
];

// 多轮依赖指代特征（不可直接由单句规则短路，必须交给 LLM 上下文改写）
const FOLLOWUP_PRONOUNS = /^(那|这个|那个|这些|那些|为什么|怎么|如果|要是|超过|不足|不满|按照刚才|接着刚才|还有呢|补充一下)/;

// 混合任务或包含二次加工/动作的复合句（放行给 LLM 判断 hybrid / creative）
const COMPOSITE_SIGNALS = /(对比|比较|核算|并提交|并执行|并创建|并发送|写成|写一首|编一个|翻译成|转为|润色)/;

export class RuleRouter {
  /** 尝试通过确定性规则进行路由短路。未命中时返回 null */
  route(query: string, hasHistory = false): QueryRouteDecision | null {
    const q = query.trim();
    if (!q) {
      return {
        intent: 'chat',
        confidence: 1.0,
        requiresRetrieval: false,
        requiresWeb: false,
        requiresTool: false,
        rewrittenQuery: q,
        source: 'rule',
        reason: 'empty_query',
      };
    }

    // 1. 纯问候与礼貌短语（无论是否有历史）
    if (CHAT_GREETINGS.test(q)) {
      return {
        intent: 'chat',
        confidence: 0.99,
        requiresRetrieval: false,
        requiresWeb: false,
        requiresTool: false,
        rewrittenQuery: q,
        source: 'rule',
        reason: 'rule_greeting',
      };
    }

    // 2. 极简计算题
    if (SIMPLE_CALC.test(q)) {
      return {
        intent: 'chat',
        confidence: 0.99,
        requiresRetrieval: false,
        requiresWeb: false,
        requiresTool: false,
        rewrittenQuery: q,
        source: 'rule',
        reason: 'rule_simple_calc',
      };
    }

    // 3. 若有历史上下文且含有明显的指代词（如“那试用期呢？”），必须由 LLM 做指代消解
    if (hasHistory && FOLLOWUP_PRONOUNS.test(q)) {
      return null;
    }

    // 4. 复合句/混合任务/二次创作放行给 LLM
    if (COMPOSITE_SIGNALS.test(q)) {
      return null;
    }

    // 5. 业务工具操作规则
    for (const pattern of TOOL_ACTION_PATTERNS) {
      if (pattern.test(q)) {
        return {
          intent: 'tool',
          confidence: 0.95,
          requiresRetrieval: false,
          requiresWeb: false,
          requiresTool: true,
          rewrittenQuery: q,
          source: 'rule',
          reason: 'rule_business_tool',
        };
      }
    }

    // 6. 纯实时外部信息规则（且不含公司知识词）
    if (PURE_REALTIME_KEYWORDS.test(q) && !STRONG_KB_KEYWORDS.test(q)) {
      return {
        intent: 'web',
        confidence: 0.95,
        requiresRetrieval: false,
        requiresWeb: true,
        requiresTool: false,
        rewrittenQuery: q,
        source: 'rule',
        reason: 'rule_realtime_weather_news',
      };
    }

    // 7. 纯短语式知识库关键词（如"公司年假"、"报销制度"）
    if (!hasHistory && STRONG_KB_KEYWORDS.test(q) && q.length <= 8 && !q.includes('？') && !q.includes('?')) {
      return {
        intent: 'knowledge',
        confidence: 0.95,
        requiresRetrieval: true,
        requiresWeb: false,
        requiresTool: false,
        rewrittenQuery: q,
        source: 'rule',
        reason: 'rule_strong_knowledge_keyword',
      };
    }

    // 无法 100% 确定，放行给小模型
    return null;
  }
}
