/**
 * search_knowledge 工具：agent 的知识检索能力。
 *
 * 方案 B（自主多轮检索）：模型判断需要信息时调用本工具，可多次调用、
 * 换 query/knowledge_base 重查，直到认为信息足够。
 *
 * 返回带引用元数据的结果（title/section/page），供模型回答时引用溯源。
 */

import type { Tool } from './registry';
import type { HybridSearch } from '../search/search';

export interface SearchKnowledgeToolConfig {
  search: HybridSearch;
  /** 可选：限制可检索的知识库列表（权限过滤入口） */
  allowedKnowledgeBases?: string[];
}

export function createSearchKnowledgeTool(config: SearchKnowledgeToolConfig): Tool {
  const { search, allowedKnowledgeBases } = config;

  return {
    definition: {
      type: 'function',
      name: 'search_knowledge',
      description:
        '在企业知识库中检索与问题相关的资料片段。返回多个带来源的片段（标题、章节路径、页码）。' +
        '当用户的问题需要知识库信息时调用；一次检索不充分可换关键词、指定知识库或指定章节再次调用。' +
        '若用户明确提到某个章节（如"第三章 财务制度"），可用 section 参数定向过滤。',
      parameters: {
        type: 'object',
        properties: {
          query: {
            type: 'string',
            description: '检索词，用自然语言描述想查的内容，越具体越好',
          },
          knowledge_base: {
            type: 'string',
            description: '指定知识库名称（可选，缺省检索全部）',
          },
          section: {
            type: 'string',
            description: '按章节过滤（可选）。填章节标题或其一部分，如 "第三章 财务制度" 或 "差旅报销"',
          },
          top_k: {
            type: 'integer',
            description: '返回片段数（可选，默认 5）',
            minimum: 1,
            maximum: 10,
          },
        },
        required: ['query'],
      },
    },

    async execute(args) {
      const query = String(args.query ?? '');
      if (!query.trim()) throw new Error('search_knowledge 需要 query 参数');

      let knowledgeBase = typeof args.knowledge_base === 'string' ? args.knowledge_base : undefined;
      // 权限过滤：如果指定了不允许的库，忽略（不报错，检索全部）
      if (knowledgeBase && allowedKnowledgeBases && !allowedKnowledgeBases.includes(knowledgeBase)) {
        knowledgeBase = undefined;
      }

      const section = typeof args.section === 'string' && args.section.trim() ? args.section.trim() : undefined;
      const topK = Math.min(Math.max(Number(args.top_k ?? 5) || 5, 1), 10);

      const results = await search.search({
        query,
        knowledgeBase,
        section,
        topK,
      });

      return {
        query,
        knowledge_base: knowledgeBase ?? 'all',
        section_filter: section ?? null,
        total: results.length,
        results: results.map((r) => ({
          doc_id: r.docId,
          title: r.title,
          knowledge_base: r.knowledgeBase,
          section: r.section,
          section_path: r.sectionPath,
          section_display: r.sectionPath?.length ? r.sectionPath.join(' > ') : r.section,
          page: r.page,
          content: r.content,
          score: r.score,
        })),
      };
    },
  };
}
