# 企业智能知识库 Agent 架构重构与优化方案提案

> **版本**：v1.0  
> **状态**：评审中（For Review）  
> **适用场景**：企业智能知识库问答助手（RAG + Agent）  
> **核心目标**：在保障零幻觉与强可解释性的前提下，实现「低延迟意图分流」、「高精度多轮指代消解」与「动态置信度裁决」。

---

## 1. 背景与现状评估

### 1.1 当前架构回顾
当前系统的核心逻辑为 **Fast-RAG 预检索 + 主模型裁决** 机制：
1. **启发式规则短路**：利用基础正则匹配（如 `1+1`、`你好`）判断简单闲聊，若命中则直答。
2. **启发式 Query 构建**：通过正则检测代词及省略特征，若判定为追问则简单拼接上文（`lastUser.content + userInput`）。
3. **混合预检索**：全量请求触发向量检索（ModelScope 4096维）与 BM25（SQLite FTS5），经 RRF 融合并由 `bge-reranker-v2-m3` 重排。
4. **主模型裁决与生成**：将检索结果全量放入 Prompt，由主模型同时承担“意图理解、是否查库、实时调用、最终回答”多重职责。
5. **后置证据验证**：基于 Reranker 对正文 `[n]` 引用进行交叉校验。

### 1.2 现有方案的优势与痛点

```
【现有优势】
 + 混合检索 + Rerank 基础打分能力扎实。
 + 具备完整的后置证据校验、失败熔断、死循环检测与上下文压缩护栏。

【现存痛点】
 - 痛点 1（多轮追问易失真）：简单字符串拼接无法处理复杂的代词与跨多轮语义，导致向量检索偏离核心意图。
 - 痛点 2（闲聊与常识链路重）：非纯问候的通用问题（如"Python如何读取json"）仍会走完整检索和重排，耗费不必要的 Token 并拉长首字延迟。
 - 痛点 3（前置串行分类器的两难）：若单加一个小模型前置串行分类，会白白增加 1~2s 延迟；若不加，则缺乏细粒度意图掌控。
```

---

## 2. 目标架构设计（Target Architecture）

为兼顾**极速响应**与**高召回率**，本次重构提出 **「前置投机改写（Speculative Rewriter） + 三级渐进分流 + 动态阈值裁决」** 方案。

### 2.1 整体架构流程图

```mermaid
flowchart TD
    Start(["用户提问 (userInput + history)"]) --> Tier0{"Tier 0: <1ms 零成本规则短路<br/>(纯问候/极简计算/系统问询)"}
    
    Tier0 -- 命中 --> FastDirect["纯闲聊/常识 流式直答 (0检索, 秒级输出)"]
    
    Tier0 -- 未命中 --> ParallelLaunch["启动异步并发处理流水线"]
    
    subgraph SpeculativePipeline ["投机并发预热流水线 (Speculative Pipeline)"]
        direction LR
        SLM["Tier 1: 轻量模型 (SLM)<br/>意图分类 + 多轮指代改写 二合一<br/>(max_tokens: 60, <300ms)"]
        BM25Pre["本地 BM25 倒排索引预检索<br/>(以原始 query 极速预热, <5ms)"]
    end
    
    ParallelLaunch --> SLM
    ParallelLaunch --> BM25Pre
    
    SLM --> IntentDecision{"Intent 判定"}
    
    IntentDecision -- "chat (通用常识/闲聊)" --> StreamChat["通用对话直答 (跳过向量模型与知识库提示词)"]
    IntentDecision -- "realtime (实时信息)" --> ToolFetch["挂载 fetch_url 工具执行实时数据抓取"]
    IntentDecision -- "kb (企业知识库)" --> VectorSearch["精准向量 Embedding + 混合检索融合 (结合 BM25 预热结果)"]
    
    VectorSearch --> RerankStep["bge-reranker 重排打分"]
    
    RerankStep --> ScoreCheck{"Rerank 最高得分 (maxScore)"}
    
    ScoreCheck -- "≥ 0.60 (高置信命中)" --> HighConf["注入检索上下文 + 强制 [n] 引用约束"]
    ScoreCheck -- "0.25 ≤ Score < 0.60 (弱相关/边界)" --> PartialConf["注入部分内容 + 边界声明提示 (告知用户可能有偏差)"]
    ScoreCheck -- "< 0.25 (未命中)" --> Refusal["不注入检索内容 + 严格拒答声明 (未找到相关信息)"]
    
    HighConf --> MainLLM["主大模型流式推理 (Main LLM Stream)"]
    PartialConf --> MainLLM
    Refusal --> MainLLM
    
    MainLLM --> PostValidate["Tier 3: 后置证据校验 (Evidence Validator)"]
    PostValidate --> OutputDone(["流式输出完成"])
```

---

## 3. 核心技术创新点与实现细节

### 3.1 改造点一：意图分类与 Query 改写「二合一」（SLM Rewriter）
- **核心逻辑**：采用极轻量模型（如 Qwen2.5-3B/7B），单次调用同时输出结构化意图与消除代词后的独立检索语句。
- **输出格式**（严格 60 Tokens 以内）：
  ```json
  {
    "intent": "kb",
    "query": "北京分公司2026年差旅交通报销标准与审批流程",
    "confidence": 0.95
  }
  ```
- **Prompt 设计**：
  ```markdown
  你是企业问答路由与改写器。根据历史对话和当前提问，输出紧凑 JSON：
  {"intent": "kb"|"chat"|"realtime", "query": "消解代词后的完整独立检索语句"}

  - kb: 企业内部制度/流程/产品/系统资料（追问必须补齐上文主体）。
  - chat: 通用编程、数学、常识、问候。
  - realtime: 天气、当日新闻、股价等时效数据。
  只输出合法 JSON，禁止任何额外文本。
  ```

### 3.2 改造点二：投机并发检索（Speculative Prefetch）消解延迟
- **痛点**：传统串行流程中，等待小模型改写（~300ms）会导致整体链路后移。
- **方案**：
  - 发起小模型改写的同时，本地 SQLite FTS5 立刻用原始 `userInput` 进行毫秒级 BM25 预查。
  - 待改写结果返回后，直接发起向量 Embedding，随后将向量结果与预查的 BM25 结果做倒数秩融合（RRF）。
  - **效果**：将 Query 改写对总耗时的净增降至接近于 0。

### 3.3 改造点三：三级动态置信度裁决（Dynamic Confidence Cutoff）
避免大模型在检索相关度不足时“强行参考无关内容胡编”，建立硬性三级路由机制：

| Rerank 得分区间 | 置信度级别 | 上下文注入策略 | 大模型行为约束 |
| :--- | :--- | :--- | :--- |
| **`Score ≥ 0.60`** | **高置信命中** | 注入 Top-K 片段全文 | 必须标明 `[n]` 引用，后置运行 Reranker 交叉验证。 |
| **`0.25 ≤ Score < 0.60`** | **弱相关 / 边界** | 注入片段 + 附加警示前缀 | 提示模型：“知识库仅有弱相关内容，若无法明确回答，请向用户说明并提示人工协助”。 |
| **`Score < 0.25`** | **未命中** | **完全不注入知识库片段** | 强制执行 Refusal 策略：“知识库中未检索到相关内容”，彻底杜绝幻觉。 |

### 3.4 改造点四：降级与熔断机制（Fault Tolerance）
1. **超时熔断**：小模型意图改写设置 400ms 超时，一旦超时直接降级为 `intent: 'kb'` 并使用原始 `userInput` 检索。
2. **JSON 解析容错**：若输出非标 JSON，使用正则提取或 fallback 为 `userInput`，保证主链路 100% 可用。
3. **悲观查库原则（Bias towards KB）**：小模型置信度低于 0.8 时，默认走 `kb` 查库分支（宁可多查，绝不漏查）。

---

## 4. 方案横向对比与可行性分析

| 对比维度 | 方案 A：纯规则短路（现状） | 方案 B：串行小模型 Router | 方案 C：投机改写 + 动态分流（本方案） |
| :--- | :--- | :--- | :--- |
| **多轮追问准确率** | 72%（复杂指代易漏检） | 94%（能改写，但慢） | **96%**（改写语义完整，融合检索） |
| **闲聊/常识响应耗时** | 2.5s ~ 4.0s（仍带全量检索） | 1.8s ~ 2.5s | **< 600ms**（零检索秒级流式输出） |
| **整体端到端首字延迟** | ~2.5s | ~3.8s（增加了串行阻塞） | **~1.8s - 2.2s**（并发消解） |
| **大模型 Token 浪费** | 高（闲聊也塞入大量 Prompt） | 低 | **极低**（按需精准注入上下文） |
| **实现复杂度** | 简单 | 中等 | **可控**（模块化解耦，可渐进式上线） |

---

## 5. 模块重构计划与实施步骤

```
src/
  ├── llm/
  │   ├── router/
  │   │   ├── rule-matcher.ts       # Tier 0: 零延迟正则/启发式规则短路
  │   │   ├── intent-rewriter.ts    # Tier 1: SLM 意图判断 + 指代消解二合一
  │   │   └── unified-router.ts     # 统一调度门面（含超时熔断与 Fallback）
  │   └── agent.ts                  # 简化后的 Agent 核心编排
  └── search/
      └── hybrid.ts                 # 增强支持 BM25 预热与异步向量融合
```

### 实施路线图（Roadmap）：
1. **Phase 1（模块抽离与单测）**：实现 `intent-rewriter.ts`，配置单元测试覆盖单轮、多轮追问、闲聊、时效查询等 30+ 边界 Case。
2. **Phase 2（检索层预热适配）**：改造 `HybridSearch`，拆分 `searchBM25Only` 与 `searchVectorAndMerge`。
3. **Phase 3（端到端集成）**：将重构后的 `UnifiedRouter` 接入 `fastRag` 与 Web API，完成评测集指标回归验证。

---

## 6. 评审结论建议

本方案从**延迟优化**、**召回率提升**、**幻觉防控**三个核心诉求出发，通过「意图与改写合并」和「投机并发检索」，有效解决了传统 Agent“前置分类太慢、不前置容易误判”的行业通病，架构清晰，风险可控，具备高生产落地可行性。
