import 'dotenv/config';
import fs from 'node:fs';
import path from 'node:path';
import { SQLiteStore } from '../src/search/sqlite-store';
import { createModelScopeEmbedder } from '../src/search/embedder';
import { createSiliconFlowReranker } from '../src/search/reranker';
import { HybridSearch } from '../src/search/search';

const CASES: { q: string; expectDoc?: string; expectText?: string; note: string }[] = [
  { q: '2030 年中国云计算市场规模预计达到多少？', expectDoc: '云计算蓝皮书 2025', expectText: '3 万亿', note: '事实型' },
  { q: '全球云计算市场到 2030 年预计有多大规模？', expectDoc: '云计算蓝皮书 2025', expectText: '2 万亿美元', note: '事实型' },
  { q: '2024 年全球云计算市场增长速度如何？', expectDoc: '云计算蓝皮书 2025', expectText: '20.3', note: '同义改写（增速→增长速度）' },
  { q: 'MaaS 是什么？对企业用大模型有什么价值？', expectDoc: '云计算蓝皮书 2025', expectText: 'MaaS', note: '概念型' },
  { q: '如何初始化 Kubernetes 的控制平面节点？', expectDoc: 'kubeadm 创建集群指南', expectText: 'kubeadm init', note: '事实型' },
  { q: '工作节点怎么加入集群？', expectDoc: 'kubeadm 创建集群指南', expectText: 'join', note: '同义改写（无 kubeadm 关键词）' },
  { q: 'kubeadm 需要的容器镜像怎么提前准备好？', expectDoc: 'kubeadm 创建集群指南', expectText: '容器镜像', note: '事实型' },
  { q: 'ES6 数组解构怎样给变量设置默认值？', expectDoc: 'ES6 变量的解构赋值', expectText: '默认值', note: '事实型' },
  { q: '字符串可以解构吗？', expectDoc: 'ES6 变量的解构赋值', expectText: 'hello', note: '口语化提问' },
  { q: '对象解构时默认值如何指定？', expectDoc: 'ES6 变量的解构赋值', expectText: 'y = 5', note: '事实型' },
  { q: '解构赋值里怎么取剩余的元素？', expectDoc: 'ES6 变量的解构赋值', expectText: 'tail', note: '同义改写（rest→剩余）' },
  { q: '云计本蓝书对 AI 服务范式有什么判断？', expectDoc: '云计算蓝皮书 2025', expectText: '范式', note: '含错别字（鲁棒性）' },
  { q: '公司差旅报销的额度是多少？', note: '拒答型（库里没有）' },
  { q: '今天天气怎么样？', note: '拒答型（无关）' },
];

async function main() {
  const dbPath = fs.readFileSync('test/corpus/_dbpath.txt', 'utf8').trim();
  const store = new SQLiteStore(dbPath);
  const embedder = createModelScopeEmbedder({ apiKey: process.env.MODELSCOPE_API_KEY! });
  const reranker = createSiliconFlowReranker({ apiKey: process.env.SILICONFLOW_API_KEY! });
  const search = new HybridSearch(store, (t) => embedder.embed([t]).then((v) => v[0]), reranker);

  let hitDoc = 0, hitText = 0, mrr = 0, scored = 0, refusalOk = 0, refusalTotal = 0;
  for (const c of CASES) {
    const t0 = Date.now();
    const rs = await search.search({ query: c.q, topK: 5 });
    const ms = Date.now() - t0;
    if (c.expectDoc) {
      scored++;
      const rank = rs.findIndex((r) => r.title === c.expectDoc) + 1;
      const textHit = c.expectText ? rs.some((r) => r.content.includes(c.expectText!)) : true;
      const docTop5 = rank > 0;
      if (docTop5) hitDoc++;
      if (rank > 0) mrr += 1 / rank;
      if (textHit) hitText++;
      console.log(`${docTop5 && textHit ? '✓' : docTop5 ? '△' : '✗'} [${c.note}] ${c.q}`);
      console.log(`   top1=${rs[0] ? `《${rs[0].title}》[${rs[0].score.toFixed(2)}]` : '无'} 目标文档rank=${rank || '-'} 内容命中=${textHit ? '✓' : '✗'} ${ms}ms`);
      if (!textHit && rs[0]) console.log(`   top1片段: ${rs[0].content.replace(/\n/g, ' ').slice(0, 80)}`);
    } else {
      refusalTotal++;
      const maxScore = rs[0]?.score ?? 0;
      const ok = rs.length === 0 || maxScore < 0.3;
      if (ok) refusalOk++;
      console.log(`${ok ? '✓' : '✗'} [${c.note}] ${c.q} → 返回${rs.length}条 top分数=${maxScore.toFixed(3)} ${ms}ms`);
    }
  }
  console.log(`\n===== 汇总（${scored} 个检索题 + ${refusalTotal} 个拒答题）=====`);
  console.log(`目标文档 Hit@5: ${hitDoc}/${scored} = ${(hitDoc / scored * 100).toFixed(0)}%`);
  console.log(`目标内容 Hit@5: ${hitText}/${scored} = ${(hitText / scored * 100).toFixed(0)}%`);
  console.log(`MRR: ${(mrr / scored).toFixed(2)}`);
  console.log(`拒答正确率: ${refusalOk}/${refusalTotal}`);
  store.close();
  process.exit(0);
}
main().catch((e) => { console.error(e); process.exit(1); });
