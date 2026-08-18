/**
 * Tier 3: 路由守卫与防幻觉防护（Route Guard）
 *
 * 核心设计目标：
 *   “Router 是路径优化器，不是事实真伪裁判。”
 *   防止小模型低置信度误判直接导致企业事实问题绕过知识库，进而引发严重幻觉。
 *
 * 守卫规则：
 *   1. 内部实体/领域词硬保护：若提问包含企业内部领域词，即使模型判为 chat，强制拦截并转入 knowledge。
 *   2. 低置信度 Chat 拦截：若判为 chat 但置信度 < 0.70，严禁直接放行自由生成，转入 knowledge 或 ambiguous 进行检索兜底。
 *   3. 实时词与内部词冲突修正：如“公司今日考勤制度”，内部词优先于实时词，归入 knowledge。
 *   4. 一致性约束：强制 intent 与 requiresRetrieval / requiresWeb / requiresTool 状态联动。
 */

import type { QueryRouteDecision } from './types';

// 强企业知识库信号
const STRONG_KB_KEYWORDS = /公司|本公司|制度|考勤|报销|年假|公积金|手册|售后|保修|故障|请假|差旅|员工|流程|规定|规程|绩效|调休|发票|审批|底薪|薪资|职级|试用期|极光科技/;

// 纯外部实时信号
const PURE_REALTIME_KEYWORDS = /天气|气温|下雨吗|降雨|台风|实时汇率|今天股票|今日股价|当日新闻|今日头条|新闻|大新闻|最新资讯|热搜|行情/;

// 多轮短位置/确认类表达
const FOLLOWUP_SHORT_AFFIRMATIONS = /^(我在|我住|我家在|我是)[^\s，。]{1,15}$|^(是的|对|对的|好的|嗯|没错|不是)$/;

export class RouteGuard {
  /** 对小模型输出进行服务端安全修正与一致性校验 */
  guard(decision: QueryRouteDecision, rawQuery: string, hasHistory = false): QueryRouteDecision {
    const q = rawQuery.trim();
    let current = { ...decision };

    // 0. 置信度数值范围约束
    current.confidence = Number.isFinite(current.confidence)
      ? Math.max(0, Math.min(1, current.confidence))
      : 0.5;

    // 1. 多轮短确认/位置修正（如“我在天津”有历史时应保留查库/上下文）
    if (hasHistory && FOLLOWUP_SHORT_AFFIRMATIONS.test(q)) {
      current.intent = 'knowledge';
      current.requiresRetrieval = true;
      current.confidence = Math.max(0.85, current.confidence);
      current.source = 'guard';
      current.reason = 'guard_short_followup_affirmation';
      return enforceConsistency(current);
    }

    // 2. 强企业知识库关键词拦截（最高优先级防幻觉规则）
    if (STRONG_KB_KEYWORDS.test(q) || (current.rewrittenQuery && STRONG_KB_KEYWORDS.test(current.rewrittenQuery))) {
      if (current.intent === 'chat' || current.intent === 'web' || current.intent === 'ambiguous') {
        current.intent = 'knowledge';
        current.requiresRetrieval = true;
        current.confidence = Math.max(0.85, current.confidence);
        current.source = 'guard';
        current.reason = 'guard_strong_kb_keyword_intercept';
        return enforceConsistency(current);
      }
    }

    // 3. 低置信度 Chat 拦截：confidence < 0.70 时绝不允许放行 Chat 直答
    if (current.intent === 'chat' && current.confidence < 0.70) {
      current.intent = 'knowledge';
      current.requiresRetrieval = true;
      current.source = 'guard';
      current.reason = 'guard_low_confidence_chat_to_knowledge';
      return enforceConsistency(current);
    }

    // 4. 实时与内部知识冲突消解：如“极光科技今天天气” vs “公司考勤时间”
    if (current.intent === 'web' && !PURE_REALTIME_KEYWORDS.test(q) && !STRONG_KB_KEYWORDS.test(q)) {
      // 判为 web 但没有任何明确的实时词汇，保守转为 knowledge 查库
      current.intent = 'knowledge';
      current.requiresRetrieval = true;
      current.requiresWeb = false;
      current.source = 'guard';
      current.reason = 'guard_unclear_web_to_knowledge';
      return enforceConsistency(current);
    }

    return enforceConsistency(current);
  }
}

/** 强制意图与检索/工具布尔开关的一致性 */
function enforceConsistency(decision: QueryRouteDecision): QueryRouteDecision {
  const res = { ...decision };
  switch (res.intent) {
    case 'knowledge':
      res.requiresRetrieval = true;
      res.requiresWeb = false;
      break;
    case 'chat':
      res.requiresRetrieval = false;
      res.requiresWeb = false;
      res.requiresTool = false;
      break;
    case 'web':
      res.requiresWeb = true;
      res.requiresRetrieval = false;
      break;
    case 'tool':
      res.requiresTool = true;
      res.requiresRetrieval = false;
      break;
    case 'hybrid':
      res.requiresRetrieval = true;
      res.requiresTool = true;
      break;
    case 'ambiguous':
      // 不确定状态默认允许检索验证
      res.requiresRetrieval = true;
      break;
  }
  return res;
}
