/**
 * Mock OpenAI chat 协议服务器。
 *
 * 目的：真实网关额度用尽时，也能本地验证 agent loop 的完整逻辑。
 * 实现了 OpenAI /v1/chat/completions 的最小子集（非流式 + 流式 + 工具调用）。
 *
 * 模拟的"模型行为"：
 *   - 用户消息含"天气" → 返回 tool_call(get_weather)
 *   - 用户消息含"现在几点/时间" → 返回 tool_call(get_current_time)
 *   - 收到 tool 结果后 → 用结果生成最终答案
 *   - 其他 → 直接回复
 *
 * 运行：npm run mock-server （默认 127.0.0.1:8787）
 */

import { createServer } from 'node:http';

const PORT = Number(process.env.MOCK_PORT ?? 8787);

interface MockToolCall {
  id: string;
  type: 'function';
  function: { name: string; arguments: string };
}

const tools: MockToolCall[] = [
  {
    id: 'call_mock_1',
    type: 'function',
    function: {
      name: 'get_weather',
      arguments: '{"city":"北京"}',
    },
  },
  {
    id: 'call_mock_2',
    type: 'function',
    function: {
      name: 'get_current_time',
      arguments: '{"timezone":"Asia/Shanghai"}',
    },
  },
];

interface MockMessage {
  role: string;
  content: string | null;
  tool_call_id?: string;
  tool_calls?: MockToolCall[];
}

function pickToolCall(messages: MockMessage[]): MockToolCall | null {
  const last = [...messages].reverse().find((m) => m.role === 'user');
  const text = last?.content ?? '';
  if (text.includes('天气')) return tools[0];
  if (text.includes('时间') || text.includes('几点')) return tools[1];
  return null;
}

function buildFinalAnswer(messages: MockMessage[]): string {
  // 模拟：基于最近的 tool 结果生成回答
  const toolMsgs = messages.filter((m) => m.role === 'tool');
  if (toolMsgs.length) {
    const last = toolMsgs[toolMsgs.length - 1];
    return `（mock）根据工具结果回答：${last.content}`;
  }
  const last = [...messages].reverse().find((m) => m.role === 'user');
  return `（mock）这是对「${last?.content}」的模拟回答。`;
}

/** 模拟一次模型推理：决定本轮是 tool_call 还是最终回答 */
function mockInfer(messages: MockMessage[]): {
  content: string | null;
  toolCalls?: MockToolCall[];
} {
  // 如果上一条是 tool 消息 → 说明工具已执行，给最终答案
  const lastMsg = messages[messages.length - 1];
  if (lastMsg?.role === 'tool') {
    return { content: buildFinalAnswer(messages) };
  }
  // 否则看用户消息是否触发工具
  const tc = pickToolCall(messages);
  if (tc) return { content: null, toolCalls: [tc] };
  return { content: buildFinalAnswer(messages) };
}

function sseEncode(chunks: string[]): string {
  return chunks.map((c) => `data: ${c}\n\n`).join('') + 'data: [DONE]\n\n';
}

function sseChunks(
  content: string | null,
  toolCalls: MockToolCall[] | undefined,
): string[] {
  const chunks: string[] = [];
  if (content) {
    // 逐字分片模拟流式
    for (const ch of content) {
      chunks.push(JSON.stringify({ choices: [{ delta: { content: ch }, finish_reason: null }] }));
    }
  }
  if (toolCalls?.length) {
    // 模拟 OpenAI 流式 tool_calls 分片（id/name/arguments 分多次下发）
    for (const tc of toolCalls) {
      const idx = toolCalls.indexOf(tc);
      chunks.push(
        JSON.stringify({
          choices: [
            {
              delta: {
                tool_calls: [{ index: idx, id: tc.id, type: 'function' }],
              },
              finish_reason: null,
            },
          ],
        }),
      );
      chunks.push(
        JSON.stringify({
          choices: [
            {
              delta: {
                tool_calls: [{ index: idx, function: { name: tc.function.name } }],
              },
              finish_reason: null,
            },
          ],
        }),
      );
      for (let i = 0; i < tc.function.arguments.length; i += 2) {
        chunks.push(
          JSON.stringify({
            choices: [
              {
                delta: {
                  tool_calls: [
                    { index: idx, function: { arguments: tc.function.arguments.slice(i, i + 2) } },
                  ],
                },
                finish_reason: null,
              },
            ],
          }),
        );
      }
    }
  }
  chunks.push(JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] }));
  return chunks;
}

const server = createServer(async (req, res) => {
  // 统一鉴权（任何路径都要 key，模拟真实网关）
  const auth = req.headers.authorization ?? '';
  if (!auth.startsWith('Bearer ')) {
    res.writeHead(401, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: { message: 'Missing API key' } }));
    return;
  }

  if (req.method === 'GET' && req.url === '/v1/models') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ object: 'list', data: [{ id: 'mock-model', object: 'model' }] }));
    return;
  }

  if (req.method !== 'POST' || req.url !== '/v1/chat/completions') {
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: { message: 'Not Found' } }));
    return;
  }

  let raw = '';
  for await (const chunk of req) raw += chunk;
  const body = JSON.parse(raw) as {
    messages: MockMessage[];
    stream?: boolean;
    tools?: unknown[];
  };

  const result = mockInfer(body.messages);

  if (body.stream) {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
    });
    res.write(sseEncode(sseChunks(result.content, result.toolCalls)));
    res.end();
    return;
  }

  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(
    JSON.stringify({
      id: 'chatcmpl-mock',
      object: 'chat.completion',
      model: body.messages[0]?.role === 'system' ? 'mock-model' : 'mock-model',
      choices: [
        {
          index: 0,
          message: { role: 'assistant', content: result.content, tool_calls: result.toolCalls },
          finish_reason: result.toolCalls ? 'tool_calls' : 'stop',
        },
      ],
      usage: { prompt_tokens: 10, completion_tokens: 10 },
    }),
  );
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`[mock] OpenAI chat 协议 mock 服务器: http://127.0.0.1:${PORT}/v1`);
  console.log('[mock] 输入含"天气"触发 get_weather，含"时间"触发 get_current_time，含"计算"触发 calculator');
});
