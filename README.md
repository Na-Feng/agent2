# 企业智能知识库 Agent

私有知识库增强的企业问答助手：文档解析入库 → 混合检索 → 引用可验证的回答，全链路自托管。

- **回答必带证据**：每个关键事实标注 `[n]` 引用，逐条经 reranker 交叉验证（supported / partial / unsupported），前端可点击查看证据切片
- **双模式**：快速模式（预检索 + 模型裁决，~5s）/ 深度模式（多轮工具循环，~20-40s）
- **流式体验**：SSE 逐字输出 + 思考过程（工具调用轨迹）+ 上下文窗口用量实时指示
- **拒答优先**：知识库没有的内容明确说"未找到"，不编造

## 架构

```
                     ┌────────────────────── Web（Next.js 16 + AntD 6）──────────────────────┐
                     │  聊天（SSE 流式/会话管理）   知识库管理（上传/任务轮询）   效果监控      │
                     └──────────────┬───────────────────┬────────────────────┬──────────────┘
                                    │ /api/chat         │ /api/docs          │ /api/metrics
┌───────────────────────────────────▼───────────────────▼────────────────────▼─────────────┐
│ 后端（TypeScript / Node，无框架，模块化）                                                  │
│                                                                                           │
│  Agent 层    fastRag(预检索+裁决) / runStream(工具循环)  ·  上下文压缩(80%摘要/95%拒绝)     │
│              工具: search_knowledge / fetch_url  ·  超时/失败止损/重复调用检测              │
│                                                                                           │
│  检索层      混合检索: 向量(4096维余弦) + BM25(FTS5 双tokenizer) → RRF → bge-reranker      │
│              后处理: 去重/相邻合并/相对阈值过滤/token预算  ·  引用证据验证                  │
│                                                                                           │
│  入库层      解析(pdfjs/mammoth/LlamaParse可选) → 清洗 → 结构化chunk(token计量)            │
│              → 语境增强(LLM逐块主题定位) → embedding → SQLite(+FTS5)                      │
│              后台任务队列  ·  hash去重/同名替换+版本  ·  空文本PDF拦截/页眉页脚清洗         │
│                                                                                           │
│  存储        data/kb.db(向量+FTS)  data/sessions.db(会话)  rag_eval/logs/(埋点NDJSON)     │
└───────────────────────────────────────────────────────────────────────────────────────────┘
```

目录结构：

```
src/
  llm/        Provider 抽象 / Agent 循环 / 上下文压缩 / 约束与护栏
  search/     检索/切分/嵌入/重排/后处理/语境增强/SQLite存储/Token估算
  parsers/    轻量解析(pdfjs+mammoth) / LlamaParse(可选) / 路由
  indexing/   后台索引任务管理器
  tools/      Agent 工具（知识库检索 / URL抓取）
  validation/ 引用证据验证
  session/    会话存储    logging/ 查询埋点    pipeline.ts 解析+切分+索引流水线
web/          Next.js App Router 前端 + API 路由
test/         冒烟/集成/评测脚本（见下文测试清单）
rag_eval/     离线评测框架（数据集/指标/门禁）+ 在线指标
```

## 快速开始

```bash
# 1. 安装依赖（根目录与 web/ 各一次）
npm install && cd web && npm install && cd ..

# 2. 配置环境变量
cp .env.example .env   # 填入 LLM 网关 / 魔搭 / 硅基流动 的真实 key

# 3. 启动 Web（开发模式）
cd web && npm run dev  # http://localhost:3000

# 4.（可选）CLI 调试 agent
npm run cli            # 连真实网关；npm run cli:mock 连本地 mock server
```

知识库初始化：在 Web「知识库管理」页上传文档（后台任务索引，支持 pdf/docx/md/txt），或用 `tsx src/search/init.ts` 灌入样例数据。

## 已完成功能

**问答与 Agent**
- fast/deep 双模式：fast 预检索+模型裁决+常识短路（零检索直答）；deep 多轮工具循环（检索/fetch_url）
- 可选意图 Router：在低延迟预算内合并意图判断与多轮 Query 改写；高置信通用问题跳过向量/Rerank，超时或解析失败保守查库（`INTENT_ROUTER_ENABLED=true` 开启）
- 多轮对话：会话历史回放、追问指代消解（按需拼接上文的启发式）、双路检索（拼接 query + 原始追问并集）
- SSE 流式：逐字输出 / 工具轨迹 / 结构化引用 / 上下文用量事件
- 上下文压缩：窗口 80% 自动摘要早期对话、95% 拒绝、溢出强压重试；工具配对不腰斩
- 引用验证：回答中每个 [n] 用 bge-reranker 与证据切片交叉打分，verdict 展示在前端
- 工程护栏：全局/工具级超时、连续失败止损、重复调用检测、强制回答兜底

**解析与切分（入库）**
- 格式感知解析：pdfjs（无文本层检测+页眉页脚清洗）、mammoth（规范 markdown 表格）、LlamaParse 可选升级
- 结构化 chunk：标题栈切章节、短章节整块、长章节 token 计量切片（targetTokens=400）带标题路径头
- 表格感知：短表原子整块、长表按行组切每片带表头；短段落合并防碎片；无标点文本硬切兜底
- 语境增强（Contextual Retrieval）：LLM 批量生成每块主题定位拼入内容，批量降级/部分成功保留
- 文档生命周期：sha256 内容去重、同名上传原地替换（docId 稳定、version+1）、空文档拒绝入库
- 后台索引任务：上传立即返回 jobId、轮询状态（分阶段耗时/质量告警/语境增强数）
- 入库质量报告：平均块长异常、无标题超长单块告警

**检索**
- 混合检索：向量余弦 + BM25（unicode61 + trigram 双表，中文 3-gram 切词）→ RRF 融合 → bge-reranker-v2-m3 重排
- 后处理四步：文档级/语义去重、相邻 chunk 合并（还原章节上下文）、相对低分过滤（跟随本次分数分布）、token 预算
- 过滤前置：知识库/章节过滤在两路召回之前做

**Web 与数据**
- 聊天界面：流式渲染、思考过程、引用卡片/证据抽屉、上下文用量指示条（绿/琥珀/红三态）、会话侧边栏（搜索/分页/删除）
- 知识库管理：拖拽上传、任务轮询、文档/分块浏览、删除
- 效果监控：查询量/耗时/引用率/点击率/好评率（queries.ndjson 在线指标）
- 会话持久化：SQLite 双表、toolCalls 轮次落库、system_prompt 快照

**测试与验证**
- 离线冒烟 9 套（含 Router 路由降级与 BM25 预热复用；无需外部 API）
- 集成测试：索引端到端（真实 embedding）、fast/deep 真实链路、真实网络语料评测（Hit@5 100%、MRR 1.0、拒答 2/2）
- 真实语料实测结论：52 页信通院 PDF / kubeadm / ES6 文档检索全部命中；中文纯文本 BM25 修复后双路召回正常

## 待完成功能（按优先级）

1. **安全（生产前必做）**：全部 API 无鉴权/无限流/无输入校验；fetch_url SSRF 重定向绕过；LLM 网关明文 HTTP；prompt 注入防护（文档内容未隔离标记）
2. **向量检索扩展性**：全表扫描载入所有 chunk 余弦（千级 chunk 内可用，之后需换 sqlite-vec/pgvector/faiss）
3. **长会话摘要记忆**：50 条之外的早期对话直接丢弃，可复用压缩引擎的摘要能力存入会话
4. **评测集扩充**：现仅 8 题 + 语料评测 14 题，应扩到 50+ 题并接入 CI 门禁（rag_eval/gate.ts 已有框架）
5. **工程化**：无 lint/CI、package.json 缺 build/test 脚本、debug-* 测试脚本待清理、dotenv 依赖 cwd（serverless 不可部署）
6. **格式支持**：xlsx/ppt 原生解析（现走 markdown 降级）、扫描件按页采样检测（现为全文平均字数）
7. **多实例部署**：索引任务队列在进程内（重启丢 pending，靠内容去重兜底），上多实例需换持久队列
8. **metrics 接口**：每次全量读 NDJSON，日志增长后变慢，需轮转或改 SQLite

## 注意点

- **魔搭 embedding 是单点**：余额耗尽（HTTP 429 insufficient balance）后检索/入库全部失败，且实测会因内容审查误杀新闻/文学类文档（人民日报版面、三国演义被拒）。建议监控余额、准备备用供应商
- **LLM 网关延迟波动大**：实测单次 2-40s，语境增强入库 52 块文档约 100s，批量上传建议错峰
- **Windows 下 curl 测试中文会乱码**（GBK 编码）：测 API 请用 node fetch 或浏览器，不要用 git-bash curl 直接传中文
- **版本替换语义**：同「标题+知识库」重新上传会替换旧内容（docId 不变 version+1）；不同标题的同内容会被 hash 去重跳过
- **dev 热重载**：改后端代码后 Next dev 会重建单例，embedding 缓存失效属正常；生产用 `next build && next start`
- **`data/*.db` 不在 git 里**：换机器需重新上传知识库文档（或手动拷贝 data 目录）
- **旧库兼容**：SQLite 缺列会自动迁移（sessions.system_prompt、documents.content_hash/version）

## 调优指南：降低幻觉、提高准确性与召回率

### 降低幻觉（让模型"不知道就说不知道"）

| 手段 | 位置 | 说明 |
|---|---|---|
| 拒答优先 prompt | `src/llm/agent.ts` buildDefaultSystemPrompt | 已内置：只基于 Context 回答 / 未找到明确拒答 / 冲突并列 / 版本时间优先。可继续收紧"禁止使用外部知识"措辞 |
| 引用验证阈值 | `src/validation/evidence.ts` | reranker 逐条给 verdict；可在前端对 `unsupported` 引用标红提醒用户，或低于阈值时整句降权 |
| 提高检索门槛 | `web/app/api/chat/route.ts` `retrievalThreshold`（现 0.2） | 调高到 0.3 可减少低相关上下文进模型（代价：间接问法容易误判拒答，实测"售后热线"类问题在 0.3 会拒答） |
| 降低生成温度 | `src/llm/agent.ts` AgentConfig.temperature | 未设置时用网关默认；知识问答场景建议显式设 0.2 |
| 拒答审计 | `rag_eval/logs/queries.ndjson` | 定期抽查 citations=0 的回答是否真的"库里没有"，识别该入库没入库的文档 |

### 提高准确性（检对了还要答对）

| 手段 | 位置 | 说明 |
|---|---|---|
| 上下文完整性 | `src/search/postprocess.ts` 相邻合并 | 已有：命中片段与邻块拼回完整章节；`maxContextTokens`（默认 2000）可加大让模型看到更全上下文 |
| 语境增强 | `src/search/contextualizer.ts` | 已有（Anthropic Contextual Retrieval）：每块带 LLM 主题定位再嵌入。实测困难改写题 rank 2→1；开启会显著增加入库耗时 |
| reranker | `src/search/reranker.ts` | bge-reranker-v2-m3 效果稳定；可换 bge-reranker-v2-m3 之外更强模型对比 |
| 相对分数过滤 | `src/search/search.ts`（`max(0.05, topScore×0.2)`） | 已自适应问法分布；若噪声多可把系数 0.2 提到 0.3 |
| 版本管理 | 入库同名替换 | 制度改版请用相同标题上传（version+1），避免多版本共存让模型自行取舍 |

### 提高召回率（别漏检）

| 手段 | 位置 | 说明 |
|---|---|---|
| 双路召回 | `src/search/sqlite-store.ts` FTS 3-gram + 向量 | 已有；BM25 曾因 2-gram 切词全灭（纯中文查不到），改 3-gram 后恢复，动这里要跑 `test/run-hybrid-test.ts` |
| 扩大候选 | `search.search({ topK, vectorTopK, ftsTopK })` | topK 默认 5；vector/fts 路默认 topK×4，知识库大了先调这两个 |
| 追问检索 | `src/llm/agent.ts` buildSearchQuery + mergeRetrievals | 已有启发式指代消解 + 双 query 并集；要更准可升级为 LLM 改写（延迟换质量） |
| 分块粒度 | `src/search/indexer.ts` targetTokens（默认 400） | 调小召回更精准但上下文碎；调大上下文全但命中粗。改完必须重建索引并跑评测 |
| embedding 模型 | `src/search/embedder.ts` | Qwen3-Embedding-8B（4096 维）；换模型需全量重建索引（向量维度/语义空间不同） |
| 评测驱动 | `rag_eval/` + `test/eval-corpus.ts` | 任何检索参数调整前后跑一轮语料评测（Hit@5/MRR/拒答正确率），防止调参过拟合 |

### 实测基线（供调参对照）

真实语料（信通院 52 页 PDF + kubeadm + ES6，14 题）：

- 目标文档 Hit@5 = 12/12，目标内容 Hit@5 = 11/12（后经 token 计量分块提升为 14/14）
- MRR = 1.00，拒答正确率 2/2，单次查询延迟 ~0.5s
- 困难改写题（问法避开原文关键词）：无语境 4/5、有语境增强前 2 题 rank 2→1（样本受 embedding 配额限制）

## 测试清单

```bash
# 离线（不需要 API key）
npx tsx test/smoke-chunking.ts          # 切分逻辑（表格/兜底/清洗）
npx tsx test/smoke-contextual.ts        # 语境增强（假 provider）
npx tsx test/smoke-context-usage.ts     # 上下文用量事件
npx tsx test/smoke-fastrag-options.ts   # fast 模式白名单/落日志
npx tsx test/smoke-agent-routing.ts     # Router 改写/绕过/超时降级/检索异常
npx tsx test/smoke-hybrid-prefetch.ts   # BM25 预热与混合检索复用
npx tsx test/smoke-search-query.ts      # 追问检索改写
npx tsx test/smoke-empty-pdf.ts         # 空文本 PDF 拦截
npx tsx test/smoke-build-result.ts      # agent 结果重建
npx tsc --noEmit                        # 根目录 + web/ 各跑一次

# 集成（需要 .env 真实 key）
npx tsx test/integration-indexing.ts    # 索引端到端 + 去重/版本
npx tsx test/integration-live.ts        # fast/deep 真实问答
npx tsx test/integration-corpus.ts && npx tsx test/eval-corpus.ts   # 真实语料评测（语料需自行下载，见脚本注释）
```
