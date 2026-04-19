# 01 · 整体架构总览

opencode 是一个**客户端/服务器分离 + Effect 化核心 + 多前端**的 coding agent。本节给出一张全景图,帮助后续章节定位每一块代码的位置和职责。

## 1. 进程与拓扑

```
                                       ┌──────────────────┐
       (TUI 进程, Worker 线程跑 server) │  opencode bin    │
                       ┌──────────────►│  packages/       │
                       │               │  opencode/src    │
                       │               └─────┬────────────┘
                       │                     │ Hono HTTP / WS
       ┌─────────────┐ │                     ▼
       │ Web App     │─┘            ┌────────────────────┐
       │ packages/   │  (HTTP/SSE)  │  opencode "core"    │
       │ app         │◄─────────────┤  Effect Services    │
       └─────────────┘              │  (per-process /     │
                                    │   per-instance)     │
       ┌─────────────┐              ├────────────────────┤
       │ Tauri /     │◄─────────────┤  SQLite (Drizzle)  │
       │ Electron    │  (HTTP/SSE)  │  ./.opencode +     │
       │ Desktop     │              │  Global.Path.data  │
       └─────────────┘              └─────────┬──────────┘
                                              │
       ┌─────────────┐                        │ AI SDK
       │ External    │  ACP (Agent Client    │
       │ Agents /    │◄  Protocol)            ▼
       │ ChatGPT-IDE │                ┌──────────────────┐
       └─────────────┘                │  Anthropic /     │
                                      │  OpenAI / Google │
                                      │  Bedrock / 其他   │
                                      └──────────────────┘
```

关键拓扑特征:

- **Hono 服务器是单一真理源**。所有客户端(TUI、web、desktop、外部 agent via ACP)都走同一套 HTTP+WS API。
- **TUI 不是单独进程**:`bun dev` 在 worker 线程里跑 server,TUI 在主线程渲染,见 `cli/cmd/tui/worker.ts`。可以用 `bun dev spawn` 把 server 拆出来便于断点调试。
- **Server 一定能独立 run**:`opencode serve --port 4096` 起一个无头服务,其他客户端 attach。`opencode attach <url>` 是 TUI 远程模式。

## 2. CLI 入口与命令家族

`packages/opencode/src/index.ts` 是 yargs 入口,中间件做 3 件事(index.ts:90-153):

1. 初始化 `Log` (本地 dev 默认 DEBUG,否则 INFO)。
2. 启动 `Heap.start()` 周期性记录堆内存。
3. 写入 `process.env.AGENT/OPENCODE/OPENCODE_PID` 标记,**然后检测 `Global.Path.data/opencode.db` 是否存在**;不存在就触发 JsonMigration(从老 JSON 历史迁移到 SQLite)。

注册的命令族:
| 类别 | 命令 | 文件 |
|---|---|---|
| 交互 | TUI / `attach` / `web` | `cli/cmd/tui/`、`cli/cmd/web.ts` |
| 服务 | `serve` / `acp` | `cli/cmd/serve.ts`、`cli/cmd/acp.ts` |
| 一次性 | `run`(脚本) / `generate`(OpenAPI) | `cli/cmd/run.ts`、`cli/cmd/generate.ts` |
| 管理 | `agent` / `models` / `providers` / `mcp` / `plug` | `cli/cmd/*.ts` |
| 历史 | `session` / `export` / `import` / `db` | `cli/cmd/*.ts` |
| GitHub | `github` / `pr` | `cli/cmd/github.ts`、`pr.ts` |
| 平台 | `account`(opencode zen 控制台) / `upgrade` / `uninstall` / `stats` | `cli/cmd/*.ts` |

> **创新观察**: 命令是按"做什么"分组的;一旦你 fork,完全可以重新切分(例如把"生成器"系列汇成 `oc gen <type>`,把 GitHub 集成抽到独立 plugin)。

## 3. 核心数据流(高层)

把 opencode 抽象成 7 层:

```
┌────────────────────────────────────────────────────────────────────┐
│  L7  CLIENTS         TUI │ Web │ Desktop │ ACP/外部 agent           │
├────────────────────────────────────────────────────────────────────┤
│  L6  TRANSPORT       Hono routes (REST + SSE + WS)                  │
│                       packages/opencode/src/server/                  │
├────────────────────────────────────────────────────────────────────┤
│  L5  ORCHESTRATION   SessionPrompt / runLoop / SessionProcessor     │
│                       (Multi-agent / subtask / compaction 调度)      │
├────────────────────────────────────────────────────────────────────┤
│  L4  MODEL           LLM service · ai SDK streamText / 重试 / 截断   │
│                       Provider transform · Auth                      │
├────────────────────────────────────────────────────────────────────┤
│  L3  CAPABILITIES    Tools (built-in) │ MCP │ Plugin │ Skill        │
│                       Permission · Truncate · LSP · Format           │
├────────────────────────────────────────────────────────────────────┤
│  L2  STATE           Bus(events) · InstanceState · Session DB        │
│                       Snapshot · File · FileWatcher · Pty            │
├────────────────────────────────────────────────────────────────────┤
│  L1  PERSISTENCE     SQLite (Drizzle) · Global.Path.data · Project  │
│                       Worktree · Share/proxy(可选)                    │
├────────────────────────────────────────────────────────────────────┤
│  L0  RUNTIME         Bun (`#db`/`#pty`/`#hono` 适配点)               │
│                       Effect 4 beta runtime · ALS via Instance       │
└────────────────────────────────────────────────────────────────────┘
```

每一层在后续章节都有专门展开。这里只标出"人来"的入口和"数据出"的位置:

**人来**: HTTP `POST /session/{id}/message` → `SessionRoutes.prompt` → `SessionPrompt.prompt` → `runLoop` → `SessionProcessor.process` → `LLM.stream` → ai SDK `streamText`。

**数据出**: 所有事件都过 `Bus.publish`,服务器 SSE/WS 把 Bus 事件 fan-out 给客户端;`Sessions.updatePart` 同步把 Part 写到 SQLite。HTTP `prompt` 路由的响应当前是**整条 Message 一次性 JSON 返回**(不是 SSE token-by-token),token 流走另一个 `/event` 通道(待第 8 章确认)。

> 🚀 **创新观察**: HTTP prompt 端点用 `stream(c, async stream => { stream.write(JSON.stringify(msg)) })` 写一次完整 JSON 是历史包袱,现代 SSE/WS 协议下完全可以改造成 newline-delimited JSON 增量流,前端可以直接 token-by-token 渲染而不依赖额外 event 订阅。

## 4. 关键抽象与命名约定

| 抽象                   | 定义在                                | 一句话                                                                             |
| ---------------------- | ------------------------------------- | ---------------------------------------------------------------------------------- |
| **Instance**           | `src/project/instance.ts`             | 一个"打开的目录" → 一组 InstanceState                                              |
| **Session**            | `src/session/session.ts` (813 行)     | 一次对话(可 fork、可压缩、可分享)                                                  |
| **Message + Part**     | `src/session/message-v2.ts` (1048 行) | Message 是壳,Part 是文本/工具/推理/快照原子单元                                    |
| **Agent**              | `src/agent/agent.ts` (411 行)         | name+prompt+permission+model+mode 的组合体                                         |
| **Tool.Def**           | `src/tool/tool.ts`                    | `{id, description, parameters: ZodType, execute}` + 自动包装(参数校验、span、截断) |
| **Permission.Ruleset** | `src/permission/`                     | wildcard-match 的允许/询问/拒绝规则列表                                            |
| **Bus.Event**          | `src/bus/`                            | 类型化事件,所有跨服务通信走它                                                      |
| **InstanceState**      | `src/effect/instance-state.ts`        | 每个目录一份的 ScopedCache                                                         |

**ID 体系**(`src/id/`、`src/session/schema.ts`):

- `SessionID` / `MessageID` / `PartID` / `PermissionID` 都用 ULID 衍生。
- `SessionID.descending()` 让新 session 排在前面、`PartID.ascending()` 让 part 按写入顺序排。这是个聪明的"用 ID 自身排序就够"的小优化。

## 5. 进程内的"Service Locator"

opencode 没有 DI 容器,而是**Effect Layer + ALS**组合:

- `makeRuntime(...)` (`src/effect/run-service.ts`):每个 Service 一个 ManagedRuntime,共享 memoMap 去重 Layer。
- `InstanceState`(`src/effect/instance-state.ts`):基于 `ScopedCache` 的"按目录 key"的状态,每个 open 目录一份并自动清理。
- `Instance.bind(fn)`:在 native 回调(parcel watcher、node-pty)里用,把 Instance 上下文(ALS)同步注入到回调闭包。

**全局 Service**:Account、Auth、AppFileSystem、Installation、Truncate、Worktree。
**InstanceState 的 Service**:Agent、Bus、Command、Config、File、FileWatcher、Format、LSP、MCP、Permission、Plugin、ProviderAuth、Pty、Question、SessionStatus、Skill、Snapshot、ToolRegistry、Vcs。

> 🧠 **难点**: 这套架构的代价是每加一个 Service 都要写 `Service` class、`layer`、`defaultLayer` 三件套,以及决定它属于全局还是 Instance。新人贡献门槛很高。详细分析见 02-effect-runtime.md。

## 6. 三种 ID 边界:全局 / 工作区 / 实例

服务器中间件有三层(`src/server/server.ts:36-71`):

1. `GlobalRoutes` — 跨工作区的"控制平面"接口,例如 account、版本检查。
2. `ControlPlaneRoutes` — 工作区(`Workspace`)级别接口。
3. `InstanceRoutes` — 单个目录/项目实例的接口(session、tool、agent CRUD 都在这里)。

这是为 opencode zen 云端版本预留的多租户骨架。本地单用户场景下,Workspace 那一层基本是穿透的。

## 7. 文件系统约定

| 路径                                                                | 内容                                                                                                           |
| ------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| `Global.Path.data` (e.g. `~/Library/Application Support/opencode/`) | 全局 SQLite、迁移标记、计划文件、缓存                                                                          |
| `<repo>/.opencode/`                                                 | 项目级配置:`opencode.jsonc`、自定义 `agent/`、`command/`、`skill/`、`plugins/`、`tool/`、`themes/`、`tui.json` |
| `~/.config/opencode/`                                               | XDG 用户级配置(同样可以放 agent/skill 等)                                                                      |
| `<repo>/AGENTS.md` 系列                                             | 项目自描述(opencode 自己也用)                                                                                  |

> 🚀 **创新观察**: opencode **没有跨项目的"用户记忆"概念**(我们正在用的 Claude Code 那套 `~/.claude/projects/.../memory/MEMORY.md` 在它这里完全不存在)。这是 fork 后立刻可以做的一个新维度。

## 8. 为什么这套架构难仿:技术亮点速记

1. **Effect 4 beta + 自研 InstanceState**:超前但学习曲线陡峭。同时支持"per-process global"和"per-directory scoped"两种生命周期。
2. **ai SDK + 多 provider 透明适配 + 17+ 个 provider**:一处统一写流式调用,Provider 各家差异(OpenAI OAuth / GitLab Workflow / LiteLLM proxy / Anthropic cache control)在 `provider/transform.ts` + `llm.ts` 中专门 patch。
3. **Server-first**:任意客户端可以 attach。这意味着每一个 UI 改动天然支持"远程开发"模式。
4. **TUI 用 SolidJS + opentui 写**:目前业界除 opencode 几乎找不到"用响应式框架渲染终端"的实现,大部分是 ratatui/bubbletea/blessed。
5. **Tool 系统支持 zod schema + plugin 注入 + glob 加载 .opencode/tool/**:用户可以直接丢一个 ts 文件就增加 tool。
6. **Agent 是 markdown frontmatter + 配置合并**:支持 build/plan/general/explore 内置 + 用户自定义 + native subagent。

## 🔍 关键文件路径

- 入口: `packages/opencode/src/index.ts`
- 服务器装配: `packages/opencode/src/server/server.ts`
- 路由聚合: `packages/opencode/src/server/routes/{global,control,ui,instance}*`
- 核心循环: `packages/opencode/src/session/{prompt,processor,llm}.ts`
- Effect 基础设施: `packages/opencode/src/effect/{run-service,instance-state,instance-registry}.ts`
- 全局路径: `packages/opencode/src/global/`

## 🚀 可创新点(本章先列、后续展开)

1. **响应流真正端到端流式化**(把 prompt 的 HTTP 响应改 SSE/NDJSON)。
2. **跨项目用户记忆层**(类似 Claude Code 的 memory/ 目录)。
3. **重新设计客户端协议**(把 REST+Bus 整合成 GraphQL subscription / tRPC stream / capnproto)。
4. **TUI 完全替换**:从 SolidJS+opentui 切到 Rust+ratatui(性能/启动)或保留 SolidJS 但走真正的 web,放弃终端,做 PWA。
5. **server 完全用 Rust/Go 重写**(Effect runtime 是高性能瓶颈)。

## ❓ 遗留问题(下一轮 loop)

- HTTP `prompt` 是否真的一次性返回,SSE 推送由谁触发?(看 `instance` 路由的 `event` 端点)
- ACP 协议详细形状?(`src/acp/`)
- WorkspaceRouter 在本地单用户场景下到底做了什么?
