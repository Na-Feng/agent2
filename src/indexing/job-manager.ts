/**
 * 索引后台任务管理器：把"解析 + embedding + 入库"移出 HTTP 请求。
 *
 * 大文档 embedding 需要数十秒，同步做在请求里必超时。这里提供进程内任务队列：
 *   - submit() 立即返回 jobId，任务在后台按序执行（并发 1，避免打爆 embedding 限流）
 *   - get() 轮询任务状态（pending → running → done/error）
 *   - 完成的任务保留最近 100 条，进程内 Map 存储（重启即失，重启时 pending 任务丢失可接受——上传方轮询不到会重传，内容 hash 去重兜底）
 *
 * 单进程部署（node server）适用；上 serverless/多实例时需换持久队列（Redis/DB）。
 */

export interface IndexJob {
  id: string;
  /** 展示名（文件名） */
  name: string;
  status: 'pending' | 'running' | 'done' | 'error';
  /** 各阶段耗时 */
  stages: { parseMs?: number; embedMs?: number; totalMs?: number };
  /** 完成后的结果 */
  result?: {
    docId: string;
    chunkCount: number;
    version: number;
    deduped: boolean;
    replaced?: boolean;
    avgChunkLength?: number;
    contextualizedChunks?: number;
    warnings: string[];
    parser?: string;
    format?: string;
  };
  error?: string;
  createdAt: number;
  startedAt?: number;
  endedAt?: number;
}

export function createJobManager(concurrency = 1) {
  const jobs = new Map<string, IndexJob>();
  let running = 0;
  const queue: (() => void)[] = [];

  function trim() {
    if (jobs.size <= 100) return;
    // 按创建时间淘汰最老的已完成任务
    const finished = [...jobs.values()]
      .filter((j) => j.status === 'done' || j.status === 'error')
      .sort((a, b) => a.createdAt - b.createdAt);
    for (const j of finished) {
      if (jobs.size <= 100) break;
      jobs.delete(j.id);
    }
  }

  async function pump() {
    while (running < concurrency && queue.length) {
      const next = queue.shift();
      if (!next) break;
      running++;
      next();
    }
  }

  /** 提交后台任务，立即返回任务句柄 */
  function submit(
    name: string,
    fn: (job: IndexJob) => Promise<void>,
  ): IndexJob {
    const job: IndexJob = { id: `job_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`, name, status: 'pending', stages: {}, createdAt: Date.now() };
    jobs.set(job.id, job);
    queue.push(() => {
      void (async () => {
        job.status = 'running';
        job.startedAt = Date.now();
        try {
          await fn(job);
          job.status = 'done';
        } catch (err) {
          job.status = 'error';
          job.error = err instanceof Error ? err.message : String(err);
        } finally {
          job.endedAt = Date.now();
          job.stages.totalMs = job.endedAt - job.startedAt;
          running--;
          trim();
          void pump();
        }
      })();
    });
    void pump();
    return job;
  }

  function get(jobId: string): IndexJob | undefined {
    return jobs.get(jobId);
  }

  return { submit, get };
}

export type JobManager = ReturnType<typeof createJobManager>;
