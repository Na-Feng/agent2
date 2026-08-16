/**
 * 会话机制端到端测试（走 web API）：
 *   1. 发第一条（无 sessionId → 新建）→ 拿 sessionId
 *   2. 发第二条（带 sessionId）→ 验证多轮记忆
 *   3. 验证会话列表/历史消息
 *
 * 运行：tsx test/session-e2e.ts（需 dev server 在 3000）
 */

async function main() {
  // 1. 第一条消息（新建会话）
  console.log('[1] 发第一条消息（新建会话）');
  let resp = await fetch('http://localhost:3000/api/chat', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ question: 'X200 故障代码 E1 是什么问题？' }),
  });
  let content = await readStream(resp);
  const sessionMatch = content.match(/"sessionId":"([^"]+)"/);
  if (!sessionMatch) {
    console.error('[1] 失败：未返回 sessionId');
    console.log(content.slice(0, 300));
    process.exit(1);
  }
  const sessionId = sessionMatch[1];
  console.log(`  sessionId: ${sessionId}`);
  const ans1 = extractAnswer(content);
  console.log(`  答1: ${ans1.slice(0, 80)}...`);

  // 2. 第二条消息（带 sessionId，多轮记忆）
  console.log('[2] 发第二条（追问，带 sessionId）');
  resp = await fetch('http://localhost:3000/api/chat', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ question: '那怎么处理呢？', sessionId }),
  });
  content = await readStream(resp);
  const ans2 = extractAnswer(content);
  console.log(`  答2: ${ans2.slice(0, 120)}...`);
  console.log(`  记忆验证: ${/E1|传感器/.test(ans2) ? '✅ 记住上文' : '❌ 没记住'}`);

  // 3. 会话列表
  console.log('[3] 会话列表');
  resp = await fetch('http://localhost:3000/api/sessions');
  const sessions = (await resp.json()) as { sessions: { id: string; title: string; messageCount: number }[] };
  const mine = sessions.sessions.find((s) => s.id === sessionId);
  console.log(`  会话: ${mine?.title} (${mine?.messageCount} 条消息)`);

  // 4. 历史消息
  console.log('[4] 历史消息');
  resp = await fetch(`http://localhost:3000/api/sessions?id=${sessionId}`);
  const hist = (await resp.json()) as { messages: { role: string; content: string | null }[] };
  console.log(`  消息数: ${hist.messages.length}`);
  hist.messages.forEach((m, i) => console.log(`  ${i}: [${m.role}] ${(m.content ?? '').slice(0, 40)}`));
}

async function readStream(resp: Response): Promise<string> {
  if (!resp.body) return '';
  const reader = resp.body.getReader();
  const decoder = new TextDecoder();
  let full = '';
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    full += decoder.decode(value, { stream: true });
  }
  return full;
}

function extractAnswer(content: string): string {
  const deltas: string[] = [];
  for (const line of content.split('\n')) {
    if (!line.startsWith('data:')) continue;
    try {
      const ev = JSON.parse(line.slice(5).trim());
      if (ev.type === 'text_delta') deltas.push(ev.delta);
    } catch {
      /* 忽略 */
    }
  }
  return deltas.join('');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

export {};
