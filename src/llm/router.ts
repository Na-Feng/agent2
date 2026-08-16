/**
 * 意图分类 Router：判断用户问题意图（多类）。
 *
 * 用便宜快的模型（Qwen3-8B，关思考 + JSON 结构化输出）分类，
 * 每次 ~1s，成本可忽略。
 *
 * 输出 intent 五类：
 *   kb        —— 需要查企业知识库（制度/产品/内部资料）
 *   general   —— 常识/闲聊/通用知识
 *   followup  —— 补充信息或对前文的简短回应（"我在天津"/"是的"/"那怎么处理"）
 *   realtime  —— 需要实时数据（天气/新闻/股价）
 *   unknown   —— 不确定
 *
 * 注意：LLM 分类有噪声，调用方需结合规则修正（如"考勤/制度"归 kb）。
 */

import type { ChatProvider } from './provider';
import type { ChatMessage } from './types';

export type Intent = 'kb' | 'general' | 'followup' | 'realtime' | 'unknown';

export interface Router {
  /** 判断用户问题意图（可带历史上下文） */
  classify(question: string, history?: ChatMessage[]): Promise<Intent>;
}

export interface RouterConfig {
  provider: ChatProvider;
  model: string;
}

const ROUTER_SYSTEM_PROMPT = `你是意图分类器。判断用户问题的意图，输出 JSON：{"intent": "kb"|"general"|"followup"|"realtime"|"unknown"}
- kb: 需要查企业知识库（公司制度、产品手册、售后政策、内部资料）
- general: 常识/闲聊/通用知识（数学、问候、天气常识、百科）
- followup: 补充信息或对前文的简短回应（如"我在天津"、"是的"、"那怎么处理"）
- realtime: 需要实时数据（当天天气、新闻、股价、汇率）
- unknown: 无法确定

只输出 JSON，不要其他内容。`;

/** 规则修正：LLM 分类噪声大，用关键词修正边界情况 */
export function refineIntent(intent: Intent, question: string, hasHistory: boolean): Intent {
  const q = question;
  // 知识库强信号（即使 LLM 判 realtime/unknown 也归 kb）
  const kbKeywords = /考勤|制度|报销|年假|公积金|手册|售后|保修|故障代码|请假|差旅|报销|员工|流程|规定/;
  // 实时强信号
  const realtimeKeywords = /天气|气温|新闻|股价|汇率|实时|温度|降雨|台风/;
  // 补充信息强信号（短位置/确认，如"我在天津"/"是的"）
  const followupKeywords = /^(我在|我住|我家在|我是)[^\s，。]{1,15}$|^(是的|对|对的|好的|嗯|没错)$/;

  // 补充信息信号优先（有历史时"我在天津"是 followup，即使 LLM 判 kb）
  if (hasHistory && followupKeywords.test(q)) return 'followup';

  switch (intent) {
    case 'followup':
      // followup 但无历史 → 不是补充（可能是误判），降级 general
      if (!hasHistory) return 'general';
      return 'followup';
    case 'realtime':
      // realtime 但含知识库强信号（"考勤时间"）→ 归 kb
      if (kbKeywords.test(q)) return 'kb';
      // realtime 且含实时信号 → 保持
      if (realtimeKeywords.test(q)) return 'realtime';
      // realtime 但无实时信号 → 可能误判，保守归 kb（查一下）
      return 'kb';
    case 'kb':
      // kb 但含实时强信号且无知识库信号 → realtime
      if (realtimeKeywords.test(q) && !kbKeywords.test(q)) return 'realtime';
      return 'kb';
    case 'unknown':
      // unknown → 知识库词归 kb，实时词归 realtime，否则 general
      if (kbKeywords.test(q)) return 'kb';
      if (realtimeKeywords.test(q)) return 'realtime';
      return 'general';
    default:
      return intent;
  }
}

export function createRouter(config: RouterConfig): Router {
  const { provider, model } = config;

  async function classify(question: string, history?: ChatMessage[]): Promise<Intent> {
    try {
      // 带历史上下文（followup 判断需要）
      let userContent = question;
      if (history?.length) {
        const lastFew = history.slice(-4);
        const historyText = lastFew
          .map((m) => `${m.role === 'user' ? '用户' : '助手'}: ${(m.content ?? '').slice(0, 100)}`)
          .join('\n');
        userContent = `【对话历史】\n${historyText}\n\n【当前问题】\n${question}`;
      }
      const result = await provider.chat({
        model,
        messages: [
          { role: 'system', content: ROUTER_SYSTEM_PROMPT },
          { role: 'user', content: userContent },
        ],
        maxTokens: 50,
        temperature: 0,
      });
      const content = result.message.content ?? '';
      // 解析 JSON（容错：可能带前后缀）
      const match = content.match(/\{"intent"\s*:\s*"(\w+)"\}/);
      const raw = match ? (match[1] as Intent) : 'unknown';
      // 规则修正
      return refineIntent(raw, question, !!history?.length);
    } catch (err) {
      // Router 失败：保守按 kb（宁可多检索不错过）
      console.warn(`[router] 分类失败，按 kb 处理: ${(err as Error).message}`);
      return 'kb';
    }
  }

  return { classify };
}
