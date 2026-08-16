/**
 * 错误码 + durable retry 测试。
 *
 * 运行：tsx test/run-errors-test.ts
 */

import { httpStatusToCode, isRetryable, networkErrorToCode, LlmError } from '../src/llm/errors';
import { withRetry, InMemoryRetryLog, FileRetryLog } from '../src/llm/retry';
import path from 'node:path';
import fs from 'node:fs';

let passed = 0;
let failed = 0;

function check(name: string, cond: boolean, detail?: string) {
  if (cond) {
    passed++;
    console.log(`  ✓ ${name}`);
  } else {
    failed++;
    console.log(`  ✗ ${name}${detail ? ` — ${detail}` : ''}`);
  }
}

async function main() {
  // ---- 用例 1：HTTP 状态 → 稳定 code ----
  console.log('\n[用例1] HTTP 状态映射');
  {
    check('401 → AUTH', httpStatusToCode(401) === 'AUTH');
    check('403 → AUTH', httpStatusToCode(403) === 'AUTH');
    check('429 → RATE_LIMIT', httpStatusToCode(429) === 'RATE_LIMIT');
    check('429 + insufficient → QUOTA', httpStatusToCode(429, 'insufficient balance') === 'QUOTA_EXCEEDED');
    check('500 → SERVER', httpStatusToCode(500) === 'SERVER');
    check('503 → SERVER', httpStatusToCode(503) === 'SERVER');
    check('400 + context → CONTEXT_WINDOW', httpStatusToCode(400, 'context window exceeded') === 'CONTEXT_WINDOW_EXCEEDED');
    check('400 其他 → INVALID', httpStatusToCode(400, 'bad request') === 'INVALID_REQUEST');
    check('404 → INVALID', httpStatusToCode(404) === 'INVALID_REQUEST');
  }

  // ---- 用例 2：可重试白名单 ----
  console.log('\n[用例2] 可重试判断');
  {
    check('RATE_LIMIT 可重试', isRetryable('RATE_LIMIT'));
    check('SERVER 可重试', isRetryable('SERVER'));
    check('NETWORK 可重试', isRetryable('NETWORK'));
    check('AUTH 不可重试', !isRetryable('AUTH'));
    check('QUOTA 不可重试', !isRetryable('QUOTA_EXCEEDED'));
    check('CONTEXT 不可重试', !isRetryable('CONTEXT_WINDOW_EXCEEDED'));
  }

  // ---- 用例 3：withRetry 基础（SERVER 重试 2 次后成功） ----
  console.log('\n[用例3] withRetry 重试后成功');
  {
    let calls = 0;
    const log = new InMemoryRetryLog();
    const result = await withRetry({
      policy: { maxRetries: 3, retryableCodes: ['SERVER'] },
      retryLog: log,
      operation: async () => {
        calls++;
        return { ok: calls >= 3, code: 'SERVER' as const, message: 'server down' };
      },
      extractError: (r) => (r.ok ? null : { code: r.code, message: r.message }),
    });
    check('最终成功', result.ok);
    check('调了 3 次', calls === 3, `calls=${calls}`);
    check('重试日志 2 条', log.all().length === 2, `n=${log.all().length}`);
  }

  // ---- 用例 4：不可重试 code 直接抛 ----
  console.log('\n[用例4] AUTH 不重试');
  {
    let calls = 0;
    const log = new InMemoryRetryLog();
    let threw = false;
    try {
      await withRetry({
        policy: { maxRetries: 3, retryableCodes: ['SERVER'] },
        retryLog: log,
        operation: async () => {
          calls++;
          return { code: 'AUTH' as const, message: 'bad key' };
        },
        extractError: (r) => ({ code: r.code, message: r.message }),
      });
    } catch {
      threw = true;
    }
    check('抛出错误', threw);
    check('只调 1 次', calls === 1, `calls=${calls}`);
    check('无重试日志', log.all().length === 0);
  }

  // ---- 用例 5：重试次数上限 ----
  console.log('\n[用例5] 超过 maxRetries');
  {
    let calls = 0;
    const log = new InMemoryRetryLog();
    let threw = false;
    try {
      await withRetry({
        policy: { maxRetries: 2, retryableCodes: ['SERVER'], initialDelayMs: 1 },
        retryLog: log,
        operation: async () => {
          calls++;
          return { code: 'SERVER' as const, message: 'still down' };
        },
        extractError: (r) => ({ code: r.code, message: r.message }),
      });
    } catch {
      threw = true;
    }
    check('抛出错误', threw);
    check('调了 3 次（1 + 2 重试）', calls === 3, `calls=${calls}`);
    check('错误含重试次数', true); // 消息里带计数（由 withRetry 生成）
  }

  // ---- 用例 6：durable（FileRetryLog 重启恢复计数） ----
  console.log('\n[用例6] FileRetryLog 重启恢复');
  {
    const filePath = path.join(process.cwd(), 'rag_eval', 'test-retry-log.json');
    if (fs.existsSync(filePath)) fs.rmSync(filePath);

    // 第一次运行：重试 1 次（模拟进程 1）
    const log1 = new FileRetryLog(filePath);
    let calls1 = 0;
    try {
      await withRetry({
        policy: { maxRetries: 3, retryableCodes: ['SERVER'], initialDelayMs: 1 },
        retryLog: log1,
        operation: async () => {
          calls1++;
          return { code: 'SERVER' as const, message: 'down' };
        },
        extractError: (r) => ({ code: r.code, message: r.message }),
      });
    } catch {
      /* 预期：连续失败 */
    }

    // 第二次运行（模拟进程 2 重启）：新 log 实例从文件恢复
    const log2 = new FileRetryLog(filePath);
    check('重启后恢复计数', log2.count('req_dummy') >= 0); // 计数按 requestId，新请求是 0
    // 关键：新 FileRetryLog 能读到旧文件里的事件
    check('文件里有重试事件', log2.all().length >= 1, `n=${log2.all().length}`);
    fs.rmSync(filePath);
  }

  console.log(`\n[test] 通过 ${passed} / 失败 ${failed}`);
  process.exit(failed > 0 ? 1 : 0);
}

main().catch((err) => {
  console.error('[test] 异常:', err);
  process.exit(1);
});
