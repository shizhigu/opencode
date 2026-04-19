# 90 · 顶级 coding agent 公认的硬骨头(opencode 视角)

把前面 12 篇里"🧠 本节难点"汇总,按难度和"行业是不是已经解决"打分,这是你 fork 后判断"哪些值得重做、哪些避开"的依据。

> 评分:
>
> - **难度**: 🔧 工程量大但路径清晰 / 🧠 设计上没共识 / ⚠️ 安全或正确性踩坑
> - **行业现状**: ✅ 已有公认方案 / 🟡 部分方案 / ❌ 没人解好

## A. 主循环 / 状态机层

| #   | 难点                                                                                                                       | 难度 | 行业                              |
| --- | -------------------------------------------------------------------------------------------------------------------------- | ---- | --------------------------------- |
| A1  | **Streaming + 原子写**:每个 delta 都要落 SQLite,频率极高                                                                   | 🔧   | ✅ event sourcing                 |
| A2  | **中断时的 cleanup 必须幂等且不能再次失败**                                                                                | 🧠   | 🟡 Effect/Result-style            |
| A3  | **Doom-loop 检测放错位置就误伤合理 retry**                                                                                 | 🧠   | ❌ 各家都自己写                   |
| A4  | **Subagent 同步阻塞主 session**,长任务卡死会话                                                                             | 🧠   | 🟡 Claude Code 用 background task |
| A5  | **provider 差异在 retry 判定里集中爆发**(Anthropic Overloaded / OpenAI 429 / Bedrock 5xx / GitLab Workflow / LiteLLM noop) | 🔧   | ❌ 各家都堆 if-else               |
| A6  | **HTTP prompt 一次性 JSON 响应 + 另一通道 SSE event** 的双协议拼接                                                         | 🔧   | ✅ NDJSON / GraphQL Subscriptions |
| A7  | **v1 / v2 双轨**:重写 runLoop 牵涉 retry/compaction/task/shell/command                                                     | 🔧   | ❌ 自家活                         |

## B. 工具系统

| #   | 难点                                                                       | 难度 | 行业                                             |
| --- | -------------------------------------------------------------------------- | ---- | ------------------------------------------------ |
| B1  | **Prompt cache 友好性**:动态 description(task/skill 列表)破坏 prefix cache | 🧠   | 🟡 Anthropic explicit cache_control              |
| B2  | **edit 的精确性 vs 鲁棒性**:精确字符串=可预测但脆弱;fuzzy/AST=灵活但难调   | 🧠   | 🟡 Aider 走 search/replace block,opencode 走精确 |
| B3  | **bash"持久 shell"是骗人的**:每次新进程,LLM 经常误以为可以累积状态         | 🧠   | 🟡 各家都没解,只能 prompt 提醒                   |
| B4  | **截断 2000 行硬编码**:对长上下文模型(Gemini 2M)太保守                     | 🔧   | ❌                                               |
| B5  | **同步等待 permission**:UI 离线/用户睡觉,工具一直挂                        | 🔧   | 🟡 Anthropic Console 有超时                      |
| B6  | **tool error 反馈给 LLM**:模型看到 string error,常常调头错路               | 🧠   | ❌                                               |

## C. Multi-agent / Subagent

| #   | 难点                                                                            | 难度 | 行业                              |
| --- | ------------------------------------------------------------------------------- | ---- | --------------------------------- |
| C1  | **真·并行 subagent**:processor 串行化吃掉了 ai SDK 的并行                       | 🔧   | 🟡 Claude Code 的 Background Task |
| C2  | **agent.prompt 完全替换**:覆盖掉 model-specific 工具调用范例                    | 🧠   | 🟡                                |
| C3  | **subagent 默认禁 todo**:防 race 但 subagent 自己复杂任务无法用 todo 规划       | 🧠   | ❌                                |
| C4  | **多 agent 共享 context**:主 agent 只能看 last text,中间 12 个候选 bug 信息丢失 | 🧠   | ❌ "blackboard memory" 是研究热点 |
| C5  | **agent-to-agent dialogue**(reviewer agent ↔ implementer agent 来回 N 轮)缺失  | 🧠   | ❌                                |

## D. Memory / Context

| #   | 难点                                                                        | 难度 | 行业                         |
| --- | --------------------------------------------------------------------------- | ---- | ---------------------------- |
| D1  | **压缩的精度-召回 tradeoff**:总结越短越省 token 但越丢"那个奇葩 bug"        | 🧠   | ❌                           |
| D2  | **多模态 token 不可直接计数**:图片/PDF 用 vision token,各 provider 算法不同 | 🔧   | ❌                           |
| D3  | **AGENTS.md 内容污染**:每轮都重塞,prompt cache 拯救不了首 token             | 🔧   | 🟡 cache_control             |
| D4  | **跨 session 长期记忆完全缺失**                                             | 🧠   | 🟡 Cursor/Cline 有但都很初级 |
| D5  | **embedding/RAG 质量在 codebase 上很难调**(不像普通文本,代码语义局部性差)   | 🧠   | 🟡                           |

## E. Effect 架构

| #   | 难点                                                                                   | 难度 | 行业            |
| --- | -------------------------------------------------------------------------------------- | ---- | --------------- |
| E1  | **Effect 4 beta API 还在变**(forkDaemon 没了等)                                        | 🔧   | —               |
| E2  | **ALS + Effect Context 双重身份必须严格同步**(`attach` 是手动的)                       | ⚠️   | —               |
| E3  | **ScopedCache capacity = ∞**,长跑会膨胀                                                | 🔧   | ✅ LRU 标准方案 |
| E4  | **memoMap 全局共享**,沙箱化场景没法两个目录用不同版本 service                          | 🧠   | —               |
| E5  | **学习曲线陡峭**:即使 Effect 老用户,4 beta 的 Schema/Service/ManagedRuntime 也都不一样 | 🧠   | —               |

## F. Server / SDK

| #   | 难点                                                                  | 难度 | 行业 |
| --- | --------------------------------------------------------------------- | ---- | ---- |
| F1  | **OpenAPI metadata 容易被 sub-app errorHandler 吞**(server.ts 注释)   | ⚠️   | 🟡   |
| F2  | **Fence 与重试 race**:同 session 多 client 并发 prompt 时事件顺序错乱 | 🧠   | ❌   |
| F3  | **WS upgrade 在 Hono 里要手动适配**(bun/node 不同)                    | 🔧   | —    |
| F4  | **跨 workspace proxy 时认证如何透传**:转发 vs 重签名是个安全决策      | ⚠️   | —    |

## G. Provider

| #   | 难点                                                                  | 难度 | 行业 |
| --- | --------------------------------------------------------------------- | ---- | ---- |
| G1  | **17+ provider 长尾差异**全堆 transform.ts                            | 🔧   | ❌   |
| G2  | **`@ai-sdk/openai-compatible` 是潘多拉**:号称兼容但实际怪癖各异       | ⚠️   | ❌   |
| G3  | **OAuth token 自动刷新边界**:5min 阈值合理但同时多 service 并发会 401 | 🔧   | 🟡   |
| G4  | **多模态 mime → modality 简单映射**,边界(视频帧、OCR PDF)未覆盖       | 🔧   | ❌   |
| G5  | **prompt cache 的 2 段 system 约束** 让 plugin 不能随便插 system      | ⚠️   | 🟡   |
| G6  | **GitLab Workflow 与本地 multi-agent 是两套并行系统**                 | 🔧   | —    |

## H. Storage / Snapshot

| #   | 难点                                                                 | 难度 | 行业                    |
| --- | -------------------------------------------------------------------- | ---- | ----------------------- |
| H1  | **WAL 在 NFS/Dropbox 同步盘上**坏菜                                  | ⚠️   | ✅ 不要放同步盘         |
| H2  | **bare snapshot 跟 .gitignore 同步**:用户改了源 .gitignore 就要 sync | 🔧   | —                       |
| H3  | **2MB 大文件阈值**对 binary/媒体项目太低                             | 🔧   | 🟡 git-lfs 风格 pointer |
| H4  | **revert 的 patch 顺序**在多人协作下可能错位                         | 🧠   | —                       |
| H5  | **Sync replay 跨 aggregate 全局顺序丢失**(per-aggregate seq)         | 🧠   | 🟡 vector clock         |

## I. Permission / Sandbox

| #   | 难点                                                                           | 难度                | 行业               |
| --- | ------------------------------------------------------------------------------ | ------------------- | ------------------ | ----------------- |
| I1  | **白名单解析覆盖率有限**:`>` `>>` `                                            | ` `&&` 绕过文件检查 | ⚠️                 | 🟡 OPA / firejail |
| I2  | **always 误用 = ALL allow**,安全门完全废                                       | ⚠️                  | ❌                 |
| I3  | **MCP 子进程不可控**:第三方 MCP server 拿到 stdio + spawn,基本就是给 LLM shell | ⚠️                  | ❌                 |
| I4  | **网络全开**:webfetch/bash curl 都能联外网,exfiltration 风险                   | ⚠️                  | 🟡 firejail/gVisor |
| I5  | **plugin 注入恶意权限规则** = 改 ruleset = 解锁所有                            | ⚠️                  | ❌                 |

## J. TUI

| #   | 难点                                                                   | 难度 | 行业            |
| --- | ---------------------------------------------------------------------- | ---- | --------------- |
| J1  | **opentui 是小众生态**,bug fix 全靠自己                                | 🔧   | —               |
| J2  | **19 层 Provider 嵌套**,新人改 UI 容易在顺序上踩雷                     | 🔧   | ✅ atomic store |
| J3  | **Solid Store mutation 边界**:reconcile/produce 用错就触发整个组件重渲 | 🔧   | —               |
| J4  | **键位冲突**:全局 vs 局部没强制优先级                                  | 🔧   | —               |
| J5  | **流式 markdown 容错**:未闭合 code block 渲染表现                      | 🔧   | —               |

## K. v2 演进

| #   | 难点                                                                  | 难度 | 行业                   |
| --- | --------------------------------------------------------------------- | ---- | ---------------------- |
| K1  | **重写 runLoop 是核弹改动**,连带 retry/compaction/task/shell/command  | 🔧   | —                      |
| K2  | **v1/v2 双写期一致性**                                                | ⚠️   | 🟡 outbox pattern      |
| K3  | **大 session replay 性能** O(n),需要 snapshot of state                | 🔧   | ✅ snapshot 是常见方案 |
| K4  | **schema 演进**:event 类型一旦发布不能改,要 convertEvent hook         | 🔧   | ✅ versioned events    |
| K5  | **collab 冲突解决**:fork 出的 child session 和父 session 状态如何关联 | 🧠   | 🟡 CRDT                |

---

## "公认硬骨头" Top 10(行业还没人解好,fork 做出来就是创新)

排序按"对 coding agent 实际价值 × 你能学到的东西"。

| 排名 | 问题                                                                          | 一句话价值                              |
| ---- | ----------------------------------------------------------------------------- | --------------------------------------- |
| 1    | **C1 真·并行 subagent** + **C4 multi-agent 共享 context (blackboard memory)** | 直接解放生产力,主 agent 同时跑 5 个调研 |
| 2    | **D4 跨 session 长期记忆** + **D5 embedding 质量**                            | 让 agent "记住"用户/项目,不再每次冷启动 |
| 3    | **I3 MCP 子进程隔离** + **I4 网络白名单**                                     | 真 sandbox,生产环境敢用的核心           |
| 4    | **K1 v2 event-sourcing 落地**                                                 | 解锁 time-travel / collab,基建升级      |
| 5    | **B2 AST-aware edit**                                                         | 大型重构成功率从 40% → 80%              |
| 6    | **A4 subagent 异步** + **A6 NDJSON 流式协议**                                 | 客户端响应度大幅提升                    |
| 7    | **D1 压缩精度**                                                               | 让长 session 不丢关键信息               |
| 8    | **G1 provider transform 抽象化**                                              | 维护成本下降一半,新 provider 接入快     |
| 9    | **C5 agent-to-agent dialogue**                                                | 类自主开发的 reviewer 模式              |
| 10   | **A3 doom-loop 智能检测**                                                     | 防止 LLM 卡死烧钱                       |

## "已有方案,但 opencode 没用"的速胜清单

这些是 fork 时**性价比最高**的改动——已知答案,直接搬:

1. **InstanceState LRU**(E3) → 一行代码改 capacity
2. **NDJSON 替换双通道**(A6, F3) → 中等改动
3. **prompt cache_control 自动化**(D3, G5) → 工程化处理
4. **bash AST 扩展覆盖 redirect/pipe/&&**(I1) → 几百行 tree-sitter 工作
5. **AGENTS.md 不重发**(D3) → 加个 cached_at 标记
6. **可并行 read-only tool**(A1, B 系列) → 给 Tool.Def 加 `pure` 标记
7. **session_token 预算 + 模型自动降级**(D2, G3) → 配合 cost 字段
8. **本地 token counter**(D2) → 引 tiktoken
9. **每 100 events 落 snapshot**(K3) → 标准 ES 模式
10. **provider plugin 化**(G1) → 把 transform.ts 拆成 plugin/

---

下一篇 [91-innovation-opportunities.md](./91-innovation-opportunities.md) 把这些难点翻译成"我们 fork 要做的事",[92-fork-roadmap.md](./92-fork-roadmap.md) 排序成 M1-M3 里程碑。
