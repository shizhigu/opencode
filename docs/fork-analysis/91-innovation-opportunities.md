# 91 · Fork 创新机会清单

把前 12 篇的 🚀 创新点全部摊开,按"创新方向"重组,然后给每个方向打分:学习收益 / 工程量 / 行业差异化。fork 不是要做完所有,而是从这张牌堆里挑你最想拉的牌。

> **打分规则**(1-5):
>
> - **学习** = 做完这个,你对 coding agent 内部机制的理解涨多少
> - **量** = 工程实现的复杂度(5 = 几个月,1 = 几天)
> - **差异** = 做完和现有 agent(Claude Code/Cursor/Aider/Cline)的差异化程度

## 主题 1: Memory 层(用户最想做的方向之一)

| #   | 想法                                                                                          | 学习 | 量  | 差异 |
| --- | --------------------------------------------------------------------------------------------- | ---- | --- | ---- |
| M1  | **跨 session 项目记忆**(类似 Claude Code memory):`memory_entry{type, content}`,自动写/读/编辑 | 5    | 3   | 4    |
| M2  | **Embedding-based 跨 session 检索**:本地 onnx + sqlite-vec,模型可调 `recall(query)` tool      | 5    | 4   | 5    |
| M3  | **Tool 输出深度档案 + FTS5 全文索引**:压缩后旧 tool output 不删,LLM 可 archive.search 翻出来  | 4    | 3   | 5    |
| M4  | **Glossary 真激活**:`.opencode/glossary/*.md` 当 inline 自动展开                              | 3    | 2   | 3    |
| M5  | **Agent 用户偏好长期记忆**(独立 `~/.opencode/profile.md`,从 feedback 自动提炼)                | 4    | 3   | 4    |
| M6  | **Context budget 可视化 + 手动 sticky 消息**:TUI bar + 标记永不压缩                           | 3    | 2   | 3    |
| M7  | **Provider-aware context window**:reserved buffer 随 model.context 动态                       | 2    | 1   | 2    |
| M8  | **Memory plugin hook**(memory.recall.before/after,接 OpenAI/Pinecone)                         | 4    | 3   | 4    |
| M9  | **AGENTS.md cache_control 自动化**(不重复发)                                                  | 3    | 2   | 2    |
| M10 | **Compaction 时 hint-aware**(类似 `/compact <hint>`,让用户可指定保留什么)                     | 3    | 2   | 3    |

## 主题 2: 工具链(用户最想做的方向之二)

| #   | 想法                                                                                                    | 学习                     | 量  | 差异 |
| --- | ------------------------------------------------------------------------------------------------------- | ------------------------ | --- | ---- | --- |
| T1  | **AST-aware edit 工具**(基于 tree-sitter / ts-morph,模型说"改这个函数"而不是"替换字符串")               | 5                        | 5   | 5    |
| T2  | **可并行的 read-only tool**:Tool.Def 加 `pure` 标记,processor 据此并发执行                              | 4                        | 3   | 4    |
| T3  | **bash PTY 模式**(可选 `interactive: true`,内部 node-pty,跑 vim/python REPL)                            | 3                        | 3   | 3    |
| T4  | **Tool 输出二级摘要**:大输出走 small model 自动摘要后再回填                                             | 4                        | 3   | 4    |
| T5  | **Tool 链式调用本地缓存**:同 session 同 input 的 read/grep 直接命中本地缓存                             | 4                        | 2   | 4    |
| T6  | **Skill 包系统**:skill 之间可声明依赖,带二进制资源,锁版本(npm 风格 marketplace)                         | 4                        | 4   | 4    |
| T7  | \*\*bash AST 解析覆盖 `>` `>>` `                                                                        | ` `&&`\*\*(填补安全漏洞) | 3   | 2    | 3   |
| T8  | **dynamic description 静态化**:把"可用 subagent / skill 列表"移到独立 system msg,保 prompt cache prefix | 4                        | 2   | 3    |
| T9  | **Tool 输出"局部进度"渲染**:`metadata()` 已支持,UI 充分用上(read 已读 N/M 行)                           | 3                        | 2   | 3    |
| T10 | **本地 LSP tool 加更多操作**:rename / find-refs / extract-method / inline-var                           | 4                        | 3   | 4    |

## 主题 3: Multi-Agent Harness(用户最想做的方向之三)

| #   | 想法                                                                                                 | 学习 | 量  | 差异 |
| --- | ---------------------------------------------------------------------------------------------------- | ---- | --- | ---- |
| H1  | **真·并行 subagent**:Bus event + SyntheticPart inject,主 session 同时跑 N 个                         | 5    | 4   | 5    |
| H2  | **Agent-to-agent dialogue**:`Conversation` 抽象套在多个 agent 之上,reviewer ↔ implementer 来回 N 轮 | 5    | 5   | 5    |
| H3  | **Shared blackboard memory**:N 个并行 subagent 共享一块 working memory(read/write 结构化条目)        | 5    | 4   | 5    |
| H4  | **Agent 自动选择路由**:用户不指定 agent,small model 路由                                             | 4    | 3   | 4    |
| H5  | **plan mode 真 plan artifact**:plan 模式自动产 markdown 计划,build 模式直接以 plan 为输入            | 4    | 2   | 4    |
| H6  | **subagent prompt cache 跨调用复用**                                                                 | 3    | 2   | 3    |
| H7  | **Agent definition 来自 git submodule / npm package**(agent registry)                                | 4    | 3   | 4    |
| H8  | **ACP 双向 push event**(让远端 agent 主动 push 而不仅 RPC)                                           | 4    | 3   | 3    |
| H9  | **Subagent 串行→DAG 编排**:任务有依赖关系的并行                                                      | 5    | 4   | 5    |

## 主题 4: 基础架构(v2 / event-sourcing)

| #   | 想法                                                                                              | 学习 | 量  | 差异 |
| --- | ------------------------------------------------------------------------------------------------- | ---- | --- | ---- |
| V1  | **完成 v2 落地**(runLoop 改成 SyncEvent.run,Service stub 全部实现)                                | 5    | 5   | 4    |
| V2  | **Time-travel UI**:slider 实时 replay 到任意 step                                                 | 4    | 3   | 5    |
| V3  | **CRDT collab editing**:Y.js / Automerge,多客户端同时改                                           | 5    | 5   | 5    |
| V4  | **Event 分布式后端**:Postgres / Tigris / S3,session 跨设备漫游                                    | 4    | 4   | 4    |
| V5  | **Plugin 订阅 events**:让 plugin 用 SyncEvent.subscribe 写 projector(把 tool error 推 monitoring) | 4    | 2   | 3    |
| V6  | **Event-driven extension**:mcp/lsp/format/vcs 都 emit event,变成"项目活动 feed"                   | 4    | 3   | 4    |
| V7  | **Session 浮动版本**(event seq 当 vector clock,分叉+merge)                                        | 5    | 5   | 5    |
| V8  | **Public event API**(外部 IDE / CI 可以 push event 进来)                                          | 4    | 3   | 4    |
| V9  | **Project Activity Insights**(基于 events 跑 ETL:这周修了 N bug 等)                               | 3    | 2   | 3    |
| V10 | **每 100 events 落 snapshot of state**(replay 性能优化)                                           | 4    | 2   | 2    |

## 主题 5: TUI / UI

| #   | 想法                                                       | 学习 | 量  | 差异 |
| --- | ---------------------------------------------------------- | ---- | --- | ---- |
| U1  | **TUI 完全替换为 Rust + ratatui**(启动 < 50ms 卖点)        | 5    | 5   | 5    |
| U2  | **TUI 替换为 PWA / Tauri**(放弃终端)                       | 4    | 4   | 3    |
| U3  | **简化 19 层 Provider 嵌套**(用 nanostores / atomic state) | 3    | 2   | 2    |
| U4  | **TUI 插件 API 文档化 + 加版本号**                         | 3    | 2   | 3    |
| U5  | **Sidebar 用户拖拽自定义 panel**                           | 3    | 2   | 3    |
| U6  | **多窗格(tmux-like)**:左聊天右 file viewer / log tail      | 4    | 3   | 4    |
| U7  | **可视化 step replay**(配合 V2)                            | 4    | 3   | 5    |
| U8  | **TUI 与 GUI 共享视图**:一套 SolidJS 两端跑                | 4    | 4   | 4    |

## 主题 6: Provider / Model

| #   | 想法                                                                                             | 学习 | 量  | 差异 |
| --- | ------------------------------------------------------------------------------------------------ | ---- | --- | ---- |
| P1  | **Reasoning effort 抽成 capability 描述符**(让 models.dev 配合,消除 transform.ts 几百行 if-else) | 4    | 2   | 3    |
| P2  | **Prompt cache 自动化**(框架根据 system + 历史长度自动决定 cache_control)                        | 4    | 3   | 3    |
| P3  | **本地模型一等公民**(`@ai-sdk/ollama` / mlx / llamacpp BUNDLED)                                  | 4    | 2   | 4    |
| P4  | **Provider plugin 系统**(transform.ts 的 hack 全拆,新 provider 加 npm 包就能注册 quirks)         | 5    | 4   | 4    |
| P5  | **响应缓存**:工具结果 + 模型输出 content-addressed 缓存                                          | 4    | 3   | 4    |
| P6  | **多模型并行投票/diff**:同 prompt 多模型,选最好                                                  | 4    | 3   | 5    |
| P7  | **细粒度成本控制**:per-agent / per-session 预算,超就降模型或确认                                 | 3    | 2   | 4    |
| P8  | **本地 token counter**(tiktoken/anthropic-tokenizer 预算)                                        | 3    | 2   | 2    |
| P9  | **Custom adapter for new providers 抽象化**(用户用 markdown DSL 描述端点)                        | 5    | 4   | 5    |

## 主题 7: Permission / Sandbox(被低估的硬骨头)

| #   | 想法                                                                                 | 学习     | 量  | 差异                             |
| --- | ------------------------------------------------------------------------------------ | -------- | --- | -------------------------------- | --- | --- | --- |
| S1  | **真 sandbox**(firecracker / gVisor / docker,fs mount 限定 worktree,bash 默认无网络) | 5        | 5   | 5                                |
| S2  | **bash AST 全覆盖**(`>` `>>` `                                                       | ` `&&` ` |     | ` `;` `command_substitution` 等) | 4   | 3   | 4   |
| S3  | **网络白名单**(webfetch + bash 网络限定域名)                                         | 4        | 3   | 4                                |
| S4  | **per-tool ulimit**(systemd-run scope or cgroup v2 限 RAM/CPU)                       | 4        | 3   | 4                                |
| S5  | **MCP server 隔离**(每个 MCP 子进程独立 user/namespace)                              | 5        | 5   | 5                                |
| S6  | **机密文件自动检测**(扫 `BEGIN PRIVATE KEY`、`AWS_SECRET_*` 自动 ask)                | 3        | 2   | 3                                |
| S7  | **审计日志**(所有 permission 决策写 audit.log,事后回溯)                              | 3        | 2   | 4                                |
| S8  | **OPA/Rego policy as code** 替换 wildcard                                            | 4        | 4   | 5                                |
| S9  | **运行时偏离检测**(strace 监控 bash 异常 syscall)                                    | 5        | 5   | 5                                |
| S10 | **per-agent 严格模式**(plan agent edit deny 模式发扬光大)                            | 3        | 2   | 3                                |

## 主题 8: Server / SDK / 协议

| #   | 想法                                                        | 学习 | 量  | 差异 |
| --- | ----------------------------------------------------------- | ---- | --- | ---- |
| Q1  | **NDJSON 全局流式协议**(prompt + event 合并一个端点)        | 4    | 3   | 4    |
| Q2  | **GraphQL/tRPC 替换 Hono+OpenAPI**(原生类型推断)            | 4    | 4   | 3    |
| Q3  | **Server 用 Rust/Go 重写**(Effect overhead 降低)            | 5    | 5   | 4    |
| Q4  | **WebTransport / HTTP/3** 替换 WS+SSE 双通道                | 3    | 4   | 3    |
| Q5  | **API 版本化**(/v2/...,以后可破坏性升级)                    | 2    | 2   | 2    |
| Q6  | **可插拔 Auth backend**(OIDC/SSO,多人共享 server 安全)      | 3    | 3   | 3    |
| Q7  | **Fence 改 vector clock**(多写者真协作时栅栏不够)           | 5    | 5   | 4    |
| Q8  | **Self-hosted share server**(团队私有分享,不上 opencode.ai) | 3    | 2   | 4    |

## 主题 9: 学习/教学价值高的"周边"

| #   | 想法                                                                                                | 学习 | 量  | 差异 |
| --- | --------------------------------------------------------------------------------------------------- | ---- | --- | ---- |
| L1  | **Effect DevTools**(把 trace + memoMap 状态做 web UI,本地 Jaeger 看 span tree)                      | 4    | 3   | 4    |
| L2  | **可观测的 agent decisions**(每个 step 暴露 system / messages / tools / output 完整对照,debug 友好) | 4    | 2   | 4    |
| L3  | **简化层 `Service.create(name, deps, fn)` 高阶函数**(降新人贡献门槛)                                | 3    | 2   | 2    |
| L4  | **本地 evals 框架**:复跑历史 session 测新 agent/prompt 改动                                         | 5    | 4   | 5    |
| L5  | **会话总成本预测**:发送前预估,大笔时弹确认                                                          | 3    | 2   | 3    |

---

## 按"我想做什么"挑组合

### 组合 A: "Memory 创新派"(用户原话第一选)

**核心**: M1 + M2 + M3 + M5 + M8  
**学习**: ★★★★★(深入 RAG/embedding/SQLite-vec 实战)  
**量**: ~6 周  
**差异**: 行业第一个有"项目级长期记忆"的开源 coding agent

### 组合 B: "Multi-agent harness 创新派"(用户原话第二选)

**核心**: H1 + H2 + H3 + H9 + V1(v2 是基础)  
**学习**: ★★★★★(并发/同步/状态管理)  
**量**: ~10 周(v2 落地是大头)  
**差异**: 真正实用的多 agent 协作

### 组合 C: "工具链创新派"(用户原话第三选)

**核心**: T1 + T2 + T4 + T5 + T6  
**学习**: ★★★★(tree-sitter / 编译器知识 / 缓存策略)  
**量**: ~6 周  
**差异**: AST-aware edit + skill 包生态

### 组合 D: "基础架构 + 安全(系统工程范)"

**核心**: V1 + S1 + S5 + Q1 + Q3  
**学习**: ★★★★★(event sourcing/sandbox/语言换底)  
**量**: ~3-6 个月  
**差异**: 生产可用的安全 + 可时光机的 session

### 组合 E: "全栈学习套餐"(中等深度全覆盖)

**核心**: M1 + T2 + T7 + H5 + V10 + L1 + L2  
**学习**: ★★★★(每个领域都摸到关键)  
**量**: ~6 周  
**差异**: 偏个人工具,但每一项都解决真痛点

---

下一篇 [92-fork-roadmap.md](./92-fork-roadmap.md) 把组合 A + 组合 C 部分 + 组合 B 部分组成的"推荐路线"切成 M1/M2/M3 三个里程碑。
