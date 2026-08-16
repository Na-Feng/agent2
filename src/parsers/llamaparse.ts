/**
 * LlamaParse 重解析通道：云 API 解析复杂文档（扫描件/复杂表格/图表）。
 *
 * 用 LLM 逐页理解版式并重建结构，质量天花板高，但按页计费、较慢。
 * 配置了 LLAMAPARSE_API_KEY 才启用，作为复杂文档的 fallback。
 *
 * 流程（LlamaParse 官方 API）：
 *   1. POST /api/v1/parse/upload 上传文件 → 拿 job_id
 *   2. 轮询 GET /api/v1/parse/{job_id} 直到 status=SUCCESS
 *   3. GET /api/v1/parse/{job_id}/result/markdown 拿结构化 markdown
 */

import path from 'node:path';
import type { DocumentParser, ParsedDocument } from './parser';

export const LLAMAPARSE_EXTENSIONS = ['.pdf', '.docx', '.doc', '.pptx', '.ppt', '.xlsx', '.png', '.jpg', '.jpeg'];

export interface LlamaParseConfig {
  apiKey: string;
  baseUrl?: string; // 默认 https://api.cloud.llamaindex.ai
  timeoutMs?: number; // 单次请求超时
  maxPollMs?: number; // 轮询总超时，默认 10 分钟
  pollIntervalMs?: number; // 默认 5s
}

interface UploadResponse {
  id: string;
  status?: string;
  error?: string;
}

interface JobResponse {
  id: string;
  status: 'PENDING' | 'SUCCESS' | 'FAILED' | 'ERROR';
  error?: string;
  message?: string;
}

class LlamaParseParser implements DocumentParser {
  readonly kind = 'llamaparse' as const;
  private config: LlamaParseConfig;

  constructor(config: LlamaParseConfig) {
    if (!config.apiKey) throw new Error('LlamaParse 需要 LLAMAPARSE_API_KEY');
    this.config = config;
  }

  supportedExtensions(): string[] {
    return LLAMAPARSE_EXTENSIONS;
  }

  async parse(buffer: Buffer, fileName: string): Promise<ParsedDocument> {
    const base = (this.config.baseUrl ?? 'https://api.cloud.llamaindex.ai').replace(/\/+$/, '');
    const fileNameBase = path.basename(fileName);

    // 1. 上传
    const form = new FormData();
    // Node Buffer → Uint8Array（兼容 DOM BlobPart 类型）
    const bytes = new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength);
    const blob = new Blob([bytes as unknown as BlobPart], { type: mimeFor(fileName) });
    form.append('file', blob, fileNameBase);
    form.append('parsing_instruction', '保留文档原始结构，包括标题层级、表格、代码块。');
    form.append('do_not_unroll_columns', 'true'); // 表格列保持原样

    const uploadResp = await fetch(`${base}/api/v1/parse/upload`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${this.config.apiKey}` },
      body: form,
      signal: AbortSignal.timeout(this.config.timeoutMs ?? 60_000),
    });
    if (!uploadResp.ok) {
      const text = await uploadResp.text().catch(() => '');
      throw new Error(`LlamaParse 上传失败 ${uploadResp.status}: ${text.slice(0, 200)}`);
    }
    const uploaded = (await uploadResp.json()) as UploadResponse;
    if (!uploaded.id) throw new Error(`LlamaParse 上传响应缺少 id: ${JSON.stringify(uploaded)}`);
    const jobId = uploaded.id;

    // 2. 轮询状态
    const maxPollMs = this.config.maxPollMs ?? 10 * 60_000;
    const pollInterval = this.config.pollIntervalMs ?? 5_000;
    const started = Date.now();
    let job: JobResponse | null = null;
    while (Date.now() - started < maxPollMs) {
      const statusResp = await fetch(`${base}/api/v1/parse/${jobId}`, {
        headers: { Authorization: `Bearer ${this.config.apiKey}` },
        signal: AbortSignal.timeout(this.config.timeoutMs ?? 60_000),
      });
      if (!statusResp.ok) {
        const text = await statusResp.text().catch(() => '');
        throw new Error(`LlamaParse 状态查询失败 ${statusResp.status}: ${text.slice(0, 200)}`);
      }
      job = (await statusResp.json()) as JobResponse;
      if (job.status === 'SUCCESS') break;
      if (job.status === 'FAILED' || job.status === 'ERROR') {
        throw new Error(`LlamaParse 解析失败: ${job.error ?? job.message ?? '未知错误'}`);
      }
      await new Promise((r) => setTimeout(r, pollInterval));
    }
    if (!job || job.status !== 'SUCCESS') {
      throw new Error(`LlamaParse 解析超时（${maxPollMs / 1000}s）`);
    }

    // 3. 取 markdown 结果
    const resultResp = await fetch(`${base}/api/v1/parse/${jobId}/result/markdown`, {
      headers: { Authorization: `Bearer ${this.config.apiKey}` },
      signal: AbortSignal.timeout(this.config.timeoutMs ?? 60_000),
    });
    if (!resultResp.ok) {
      const text = await resultResp.text().catch(() => '');
      throw new Error(`LlamaParse 取结果失败 ${resultResp.status}: ${text.slice(0, 200)}`);
    }
    const markdown = await resultResp.text();

    return {
      markdown,
      format: 'markdown',
      parser: 'llamaparse',
      pageCount: null,
    };
  }
}

function mimeFor(fileName: string): string {
  const ext = path.extname(fileName).toLowerCase();
  const map: Record<string, string> = {
    '.pdf': 'application/pdf',
    '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    '.doc': 'application/msword',
    '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    '.ppt': 'application/vnd.ms-powerpoint',
    '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
  };
  return map[ext] ?? 'application/octet-stream';
}

export function createLlamaParseParser(config: LlamaParseConfig): DocumentParser {
  return new LlamaParseParser(config);
}
