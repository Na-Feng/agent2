/**
 * 文档管理 API：上传（后台索引）+ 任务轮询 + 列表 + 删除。
 *
 * 上传：POST /api/docs (multipart form: file + knowledgeBase)
 *    → 解析/索引在后台任务执行（大文档 embedding 数十秒，不能阻塞请求）
 *    → 立即返回 { jobId }，前端轮询 GET /api/docs?jobId=xxx 到 done
 * 列表：GET /api/docs
 * 任务：GET /api/docs?jobId=xxx
 * 删除：DELETE /api/docs?docId=xxx
 */

import { NextRequest } from 'next/server';
import dotenv from 'dotenv';
import path from 'node:path';

dotenv.config({ path: path.join(process.cwd(), '..', '.env') });

import { SQLiteStore } from '@backend/search/sqlite-store';
import { createModelScopeEmbedder } from '@backend/search/embedder';
import { DocumentPipeline } from '@backend/pipeline';
import { Indexer } from '@backend/search/indexer';
import { createLLMContextualizer } from '@backend/search/contextualizer';
import { createProvider } from '@backend/llm/provider';
import { createJobManager, type JobManager } from '@backend/indexing/job-manager';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

// 惰性单例
let store: SQLiteStore | null = null;
let pipeline: DocumentPipeline | null = null;
let indexer: Indexer | null = null;
let jobManager: JobManager | null = null;

function getStore(): SQLiteStore {
  if (store) return store;
  const dbPath = path.join(process.cwd(), '..', 'data', 'kb.db');
  store = new SQLiteStore(dbPath);
  return store;
}

function getPipeline(): DocumentPipeline {
  if (pipeline) return pipeline;
  pipeline = new DocumentPipeline({
    llamaparseApiKey: process.env.LLAMAPARSE_API_KEY, // 可选
  });
  return pipeline;
}

function getIndexer(): Indexer {
  if (indexer) {
    return indexer;
  }
  const embedder = createModelScopeEmbedder({ apiKey: process.env.MODELSCOPE_API_KEY ?? '' });
  // 语境增强（Contextual Retrieval）：配置了 LLM 网关才启用，LLM 挂了自动降级为纯标题头
  let contextualizer;
  if (process.env.LLM_BASE_URL && process.env.LLM_MODEL) {
    const provider = createProvider({
      baseUrl: process.env.LLM_BASE_URL,
      apiKey: process.env.LLM_API_KEY ?? '',
      protocol: 'openai-chat',
    });
    contextualizer = createLLMContextualizer({ provider, model: process.env.LLM_MODEL });
  }
  indexer = new Indexer(getStore(), embedder, { contextualizer });
  return indexer;
}

function getJobManager(): JobManager {
  if (jobManager) return jobManager;
  jobManager = createJobManager(1); // 并发 1：embedding API 有批量限流
  return jobManager;
}

// ---------- 上传（后台索引） ----------
export async function POST(req: NextRequest) {
  try {
    const form = await req.formData();
    const file = form.get('file');
    const knowledgeBase = (form.get('knowledgeBase') as string) ?? '默认知识库';
    if (!(file instanceof File)) {
      return Response.json({ error: '缺少文件' }, { status: 400 });
    }

    const buffer = Buffer.from(await file.arrayBuffer());
    const fileName = file.name;
    const title = fileName.replace(/\.[^.]+$/, '');

    // 解析 + 索引进后台任务（大文档 embedding 需数十秒，不能阻塞 HTTP）
    const job = getJobManager().submit(fileName, async (j) => {
      const t0 = Date.now();
      const pl = getPipeline();
      const parsed = await pl.parseAndChunk(buffer, fileName);
      j.stages.parseMs = Date.now() - t0;
      j.result = { docId: '', chunkCount: 0, version: 1, deduped: false, warnings: [], parser: parsed.parsed.parser, format: parsed.parsed.format };

      const t1 = Date.now();
      const idx = getIndexer();
      const result = await idx.indexDocument({
        title,
        knowledgeBase,
        source: fileName,
        content: parsed.parsed.markdown,
        format: parsed.parsed.format,
        pageCount: parsed.parsed.pageCount,
      });
      j.stages.embedMs = Date.now() - t1;
      j.result = {
        docId: result.docId,
        chunkCount: result.chunkCount,
        version: result.version,
        deduped: result.deduped,
        replaced: result.replaced,
        avgChunkLength: result.avgChunkLength,
        contextualizedChunks: result.contextualizedChunks,
        warnings: result.warnings,
        parser: parsed.parsed.parser,
        format: parsed.parsed.format,
      };
    });

    return Response.json({ ok: true, jobId: job.id }, { status: 202 });
  } catch (err) {
    console.error('[upload] 失败:', err);
    return Response.json({ error: err instanceof Error ? err.message : '上传失败' }, { status: 500 });
  }
}

// ---------- 任务轮询 / 列表 / 详情 ----------
export async function GET(req: NextRequest) {
  try {
    // 后台索引任务状态轮询
    const jobId = req.nextUrl.searchParams.get('jobId');
    if (jobId) {
      const job = getJobManager().get(jobId);
      if (!job) return Response.json({ error: '任务不存在（可能已过期或服务重启）' }, { status: 404 });
      return Response.json({ job });
    }

    const docId = req.nextUrl.searchParams.get('docId');
    const s = getStore();
    if (docId) {
      const doc = s.getDocument(docId);
      if (!doc) return Response.json({ error: '文档不存在' }, { status: 404 });
      const rawChunks = s.getChunksByDoc(docId);
      // 去除 Float32Array embedding 保证轻量返回
      const chunks = rawChunks.map((c) => ({
        id: c.id,
        docId: c.docId,
        title: c.title,
        knowledgeBase: c.knowledgeBase,
        section: c.section,
        sectionPath: c.sectionPath,
        page: c.page,
        chunkIndex: c.chunkIndex,
        content: c.content,
      }));
      return Response.json({ doc, chunks });
    }
    const docs = s.listDocuments();
    return Response.json({ docs });
  } catch (err) {
    return Response.json({ error: err instanceof Error ? err.message : '查询失败' }, { status: 500 });
  }
}

// ---------- 删除 ----------
export async function DELETE(req: NextRequest) {
  try {
    const docId = req.nextUrl.searchParams.get('docId');
    if (!docId) return Response.json({ error: 'docId 必填' }, { status: 400 });
    getStore().deleteDocument(docId);
    return Response.json({ ok: true });
  } catch (err) {
    return Response.json({ error: err instanceof Error ? err.message : '删除失败' }, { status: 500 });
  }
}
