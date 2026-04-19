# opencode Fork 改造分析 — 索引

这是为了 fork opencode 做大改造而做的代码深挖笔记。目标:学习当前最先进 coding agent 的架构,找出每一处技术难点和值得创新的地方,最后产出一条 memory / 工具链 / multi-agent harness 的改造路线图。

> **方法论**:本系列文档不复述代码可以自己看到的内容(目录结构、依赖列表),只做"读多个文件才能拼出来的大图"的整理,并在每章末尾标记 **难点** 与 **可创新点**。

> **完结状态**:全套 16 篇均已交付。01-13 是分模块深挖,90-92 是综合(难点汇总 / 创新机会 / 路线图)。建议先看 01 总览 → 90 难点 → 92 路线图,再按需翻 02-13 任意章节。

## 阅读顺序

| #   | 文档                                                            | 关注点                                                  |
| --- | --------------------------------------------------------------- | ------------------------------------------------------- |
| 01  | [architecture-overview.md](./01-architecture-overview.md)       | 整体架构图、进程模型、核心数据流                        |
| 02  | [effect-runtime.md](./02-effect-runtime.md)                     | Effect 服务范式、InstanceState、Layer 组合              |
| 03  | [session-loop.md](./03-session-loop.md)                         | Session/Agent 主循环、step 状态机、流式事件             |
| 04  | [tool-system.md](./04-tool-system.md)                           | Tool 注册、参数校验、权限门、截断、并发                 |
| 05  | [multi-agent-harness.md](./05-multi-agent-harness.md)           | build/plan/general/explore/subagent、ACP、task 调度     |
| 06  | [memory-and-context.md](./06-memory-and-context.md)             | 上下文窗口、压缩、AGENTS.md、跨 session 记忆缺失        |
| 07  | [provider-model.md](./07-provider-model.md)                     | ai SDK 集成、provider 抽象、OAuth/LiteLLM/Workflow 特例 |
| 08  | [server-sdk.md](./08-server-sdk.md)                             | Hono 服务、OpenAPI 生成、SDK、控制平面 vs 实例          |
| 09  | [tui-architecture.md](./09-tui-architecture.md)                 | opentui+SolidJS、worker 线程、键位、状态管理            |
| 10  | [storage-snapshot.md](./10-storage-snapshot.md)                 | SQLite/Drizzle、journal、snapshot、share、迁移          |
| 11  | [extension-points.md](./11-extension-points.md)                 | Plugin、MCP、LSP、Skill、自定义 tool/agent              |
| 12  | [permission-sandbox.md](./12-permission-sandbox.md)             | Permission ruleset、ask/allow/deny、bash 解析           |
| 13  | [v2-session-evolution.md](./13-v2-session-evolution.md)         | src/v2 的 stepper 模型、向 event-sourcing 演进          |
| 90  | [hard-problems.md](./90-hard-problems.md)                       | 顶级 coding agent 公认的硬骨头                          |
| 91  | [innovation-opportunities.md](./91-innovation-opportunities.md) | 我们 fork 后可以重做/创新的点                           |
| 92  | [fork-roadmap.md](./92-fork-roadmap.md)                         | M1-M3 落地计划                                          |

## 状态标记

每篇文档末尾会有:

- 🔍 **关键文件路径**(便于跳转)
- 🧠 **本节难点**(顶级团队也在解的问题)
- 🚀 **可创新点**(我们 fork 可以下手的地方)
- ❓ **遗留问题**(下一轮 loop 需要继续挖的)

## 编写约定

- 文档用中文写,代码标识符保持英文。
- 引用代码时用 `path/to/file.ts:行号` 的格式,便于编辑器跳转。
- "顶级 coding agent"对标:Claude Code、Cursor、Aider、Cline、Devin、SWE-agent 等。
