/**
 * RAG 评估集：格式定义 + LLM 反向生成器 + 手工样例。
 *
 * 评估集是自动化评估的地基。每条包含：
 *   - question        用户问题
 *   - answer          参考答案（理想回答）
 *   - relevant_doc_ids 相关文档（算 Recall@k 用）
 *   - expected_keywords 关键信息词（算 Accuracy 用，检查回答是否覆盖）
 *
 * 数据来源：
 *   1. LLM 反向生成（从文档生成问题+答案）—— 冷启动主力
 *   2. 手工构造 —— 早期核心场景
 *   3. 真实使用日志 —— 上线后回流（后续）
 */

import type { SQLiteStore } from '../src/search/sqlite-store';
import type { ChatProvider } from '../src/llm/provider';

export interface EvalItem {
  question: string;
  /** 参考答案 */
  answer: string;
  /** 相关文档 ID（Recall@k 的 ground truth） */
  relevant_doc_ids: string[];
  /** 回答必须包含的关键词（Accuracy 的关键词覆盖判定） */
  expected_keywords: string[];
}

/** 从文档反向生成评估条目的 prompt */
const GENERATE_PROMPT = `你是评估数据集生成器。基于下面的文档内容，生成 5 条高质量的问答对。

要求：
1. 问题必须是用户可能真实提出的自然问题（中文）
2. 答案必须能完全从文档内容中回答（不要引入文档外的知识）
3. 每条答案列出 3~5 个关键信息词（必须是文档原文出现的关键词）
4. 问题要覆盖文档的不同部分（不要集中在开头）
5. 返回 JSON 数组，格式：
[
  {"question": "...", "answer": "...", "expected_keywords": ["关键词1", "关键词2"]}
]

文档内容：
{content}
`;

export interface GenerateEvalOptions {
  provider: ChatProvider;
  model: string;
  /** 每个文档生成的条数 */
  perDoc?: number; // 默认 5
}

/** LLM 反向生成评估集（从文档生成问题+答案） */
export async function generateEvalItemsFromDocs(
  store: SQLiteStore,
  opts: GenerateEvalOptions,
): Promise<EvalItem[]> {
  const docs = store.listDocuments();
  const items: EvalItem[] = [];

  for (const doc of docs) {
    // 取文档全部 chunk 内容（拼前 2000 字，够生成）
    const chunks = store.getChunksByDoc(doc.id);
    const content = chunks.map((c) => c.content).join('\n').slice(0, 2000);

    const result = await opts.provider.chat({
      model: opts.model,
      messages: [
        { role: 'system', content: '你是评估数据集生成器，只输出 JSON 数组。' },
        { role: 'user', content: GENERATE_PROMPT.replace('{content}', content) },
      ],
      temperature: 0.7,
      maxTokens: 2000,
    });

    const text = result.message.content ?? '';
    // 提取 JSON（可能被 markdown 包裹）
    const jsonMatch = text.match(/\[[\s\S]*\]/);
    if (!jsonMatch) {
      console.warn(`[eval] 文档 ${doc.title} 生成失败（无 JSON），跳过`);
      continue;
    }
    try {
      const parsed = JSON.parse(jsonMatch[0]) as { question?: string; answer?: string; expected_keywords?: string[] }[];
      const valid = parsed
        .filter((p) => p.question && p.answer && p.expected_keywords?.length)
        .slice(0, opts.perDoc ?? 5)
        .map((p) => ({
          question: p.question!,
          answer: p.answer!,
          relevant_doc_ids: [doc.id],
          expected_keywords: p.expected_keywords!,
        }));
      items.push(...valid);
      console.log(`[eval] ${doc.title}: 生成 ${valid.length} 条`);
    } catch (err) {
      console.warn(`[eval] 文档 ${doc.title} JSON 解析失败: ${(err as Error).message}`);
    }
  }

  return items;
}

/** 手工构造的评估集（核心场景，冷启动用）
 * relevant_doc_ids 用"标题关键词"，run-eval.ts 会解析成真实文档 ID。
 */
export function manualEvalItems(): EvalItem[] {
  return [
    {
      question: 'X200 故障代码 E1 是什么问题？怎么处理？',
      answer: 'E1 是温度传感器故障，先断电重启，仍显示则更换传感器。',
      relevant_doc_ids: ['X200 智能温控器'],
      expected_keywords: ['温度传感器', '断电', '重启', 'E1'],
    },
    {
      question: 'X200 的保修期是多久？',
      answer: '自购买之日起 24 个月。',
      relevant_doc_ids: ['X200 智能温控器'],
      expected_keywords: ['24', '保修'],
    },
    {
      question: '年假有多少天？',
      answer: '入职满 1 年 5 天，满 3 年 10 天，满 10 年 15 天。',
      relevant_doc_ids: ['员工手册'],
      expected_keywords: ['年假', '5', '10', '15'],
    },
    {
      question: '出差去一线城市住宿报销标准是多少？',
      answer: '一线城市每晚 500 元，二三线 350 元。',
      relevant_doc_ids: ['员工手册'],
      expected_keywords: ['500', '一线', '报销'],
    },
    {
      question: '维修需要多长时间？',
      answer: '标准维修 3-5 个工作日，返厂 7-10 个工作日。',
      relevant_doc_ids: ['售后'],
      expected_keywords: ['3', '5', '维修'],
    },
    {
      question: '公积金缴纳比例是多少？',
      answer: '按工资的 12% 缴纳，个人和单位各 6%。',
      relevant_doc_ids: ['公积金'],
      expected_keywords: ['12%', '6%', '公积金'],
    },
    {
      question: 'X200 的 Wi-Fi 支持 5GHz 吗？',
      answer: '不支持，只支持 2.4GHz。',
      relevant_doc_ids: ['X200 智能温控器'],
      expected_keywords: ['2.4GHz', '5GHz'],
    },
    {
      question: '请假需要提前多久提交？',
      answer: '提前一天在 OA 系统提交，紧急情况电话报备后补交。',
      relevant_doc_ids: ['员工手册'],
      expected_keywords: ['提前', 'OA', '一天'],
    },
  ];
}
