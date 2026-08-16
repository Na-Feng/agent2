/**
 * 生成看板演示数据：跑一批真实对话，填充查询日志。
 *
 * 运行：tsx test/gen-demo-logs.ts（需 dev server 在 3000）
 */

const questions = [
  'X200 故障代码 E1 是什么问题？怎么处理？',
  'X200 的保修期是多久？',
  '年假有多少天？',
  '出差去一线城市住宿报销标准是多少？',
  '公司食堂的菜谱是什么？', // 拒答场景
  '公积金缴纳比例是多少？',
  '维修需要多长时间？',
  '远程办公每周最多几天？',
];

async function main() {
  for (const q of questions) {
    try {
      const resp = await fetch('http://localhost:3000/api/chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ question: q }),
      });
      if (!resp.ok || !resp.body) {
        console.log(`✗ ${q} → HTTP ${resp.status}`);
        continue;
      }
      // 读完整流（触发日志写入）
      const reader = resp.body.getReader();
      const decoder = new TextDecoder();
      let full = '';
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        full += decoder.decode(value, { stream: true });
      }
      const ok = full.includes('"type":"done"') || full.includes('"type":"error"');
      console.log(`${ok ? '✓' : '?'} ${q} → ${full.length} bytes`);
    } catch (err) {
      console.log(`✗ ${q} → ${(err as Error).message}`);
    }
    // 间隔，避免限流
    await new Promise((r) => setTimeout(r, 800));
  }
  console.log('\n[done] 演示日志已生成');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

export {};
