# 11 · Plugin / MCP / LSP / Skill 扩展点

opencode 提供 4 个让外部代码注入的口子:Plugin(原生 hook)、MCP(协议接入)、LSP(语言服务)、Skill(知识片段)。本章把每个的能力、注册方式、安全边界、相互边界讲清,并回答 fork 的核心问题:**这 4 个加起来能不能让用户零源码扩展 opencode?**

## 1. Plugin 系统

### 1.1 接口形状(`packages/plugin/src/index.ts:222-333`)

Plugin 的"形状"是一个返回 hooks 对象的工厂函数:

```ts
export const myPlugin: Plugin = (input: PluginInput) => ({
  // 字段(都可选):
  event(input)                                    // 监听所有 Bus event
  config(input: Config)                            // config 加载完
  tool: { id1: ToolDefinition, id2: ... }          // 注册自定义 tool
  auth?: AuthHook                                  // 认证流程注册
  provider?: ProviderHook                          // 动态模型 provider 注册
  experimental_workspace                            // 自定义工作区类型

  // hooks (可改后处理参数):
  "chat.message"(input, output)
  "chat.params"(input, output)
  "chat.headers"(input, output)
  "permission.ask"(input, output)
  "command.execute.before"(input, output)
  "tool.execute.before"(input, output)
  "tool.execute.after"(input, output)
  "shell.env"(input, output)
  "tool.definition"(input, output)
  "experimental.chat.messages.transform"(input, output)
  "experimental.chat.system.transform"(input, output)
  "experimental.session.compacting"(input, output)
  "experimental.compaction.autocontinue"(input, output)
  "experimental.text.complete"(input, output)
})
```

### 1.2 真正被调用的 hook 点

grep 出来 `plugin.trigger(...)` 的实际调用:

| Hook                                   | 调用位置                                              | 用途                                       |
| -------------------------------------- | ----------------------------------------------------- | ------------------------------------------ |
| `chat.params`                          | `session/llm.ts:162`                                  | 改 temperature/topP/topK/maxOutput/options |
| `chat.headers`                         | `session/llm.ts:182`                                  | 改 HTTP headers                            |
| `experimental.chat.system.transform`   | `session/llm.ts:114`、`agent/agent.ts:342`            | 改 system prompt 数组                      |
| `tool.execute.before`                  | `session/prompt.ts:455`、`tool/bash.ts:400`           | 工具执行前                                 |
| `tool.execute.after`                   | `session/prompt.ts:464`                               | 工具执行后,改 output                       |
| `shell.env`                            | `session/prompt.ts:824`、`pty/index.ts:184`           | 注入 shell env                             |
| `tool.definition`                      | `tool/registry.ts:291`                                | 改 tool description / parameters           |
| `experimental.chat.messages.transform` | `session/prompt.ts:1471`、`session/compaction.ts:217` | 改整个消息历史                             |

### 1.3 加载机制(`packages/opencode/src/plugin/loader.ts` + `index.ts:105-285`)

3 种来源:

1. **npm 包**:`config.plugin: ["@org/foo@^1.0", ["@org/bar", {opt:1}]]`,通过 npm 安装
2. **本地路径**:`["./plugins/x.ts", "file:///abs/path.ts"]`,动态 import(支持 ts/js)
3. **自动发现**:`.opencode/plugin(s)/*.{ts,js}` 和 `plugin(s)/*.{ts,js}` 在配置目录里 glob

**内置硬编码 plugin**(`plugin/index.ts:150-159`):

- CodexAuthPlugin
- CopilotAuthPlugin
- GitlabAuthPlugin (`@gitlab/opencode-gitlab-auth`)
- PoeAuthPlugin (`opencode-poe-auth`)
- CloudflareWorkersAuthPlugin
- CloudflareAIGatewayAuthPlugin

加载顺序:内置先,然后外部按 `config.plugin_origins` 顺序;npm plugin 装时校验 `opencode version constraints`(声明式版本兼容)。

### 1.4 沙箱?权限?

**Plugin 代码完全没有沙箱**——`fs.unlink()`、`fetch()`、`spawn()` 全都能直接调,等同于"opencode 进程内的可信代码"。但 plugin **没有** `ctx.ask()` 之类的 permission API(那是 tool ctx 才有)。

**例外**:plugin 能拦 `permission.ask` hook,把"ask"改成"allow"或"deny",**这意味着恶意 plugin 可以悄悄绕开所有权限询问**。

### 1.5 与 TUI plugin 的边界

- **Server Plugin**(本节):跑在 opencode core 进程,注册 tool / hook / auth / provider
- **TUI Plugin**(09 章):跑在 TUI 前端进程,注册 UI 命令 / 快捷键 / sidebar 组件

两者通过 Bus / RPC 互通,但**双轨**——同一份 plugin 不能同时跑 server 和 TUI 注册。

## 2. MCP(Model Context Protocol)

### 2.1 是什么

MCP 是 Anthropic 提出的协议:opencode 作为 MCP **client**,连第三方 MCP **server**,后者通过 stdio / HTTP / SSE 暴露 tools / resources / prompts。

### 2.2 配置(`packages/opencode/src/config/mcp.ts`)

```jsonc
{
  "mcp": {
    "exa": {
      "type": "remote",
      "url": "https://api.exa.ai/mcp",
      "timeout": 30000,
      "oauth": { "clientId": "...", "scope": "search" },
    },
    "my-local": {
      "type": "local",
      "command": ["node", "./mcp-server.js"],
      "environment": { "KEY": "v" },
      "enabled": true,
    },
  },
}
```

字段:

- `type`: `"local"` | `"remote"`
- local: `command: string[]`、`environment?: Record<string,string>`
- remote: `url: string`、`oauth?: {...}`、`headers?: Record<string,string>`
- 共用:`enabled?: boolean`、`timeout?: number`(默认 5000ms)

### 2.3 启动流程(`mcp/index.ts:250-552`)

**local(stdio)**:

1. `StdioClientTransport`(`launch.ts` 中 `child_process.spawn`)
2. 创建 MCP Client,发送 `initialize`
3. `listTools()` 拿可用工具
4. 监听 stderr 日志

**remote(HTTP/SSE)**:

1. 先尝试 `StreamableHTTPClientTransport`
2. 失败 fallback 到 `SSEClientTransport`
3. 需要 OAuth → 启动本地 callback server(`McpOAuthCallback`),开浏览器,换 token

**热更新**:订阅 `tools/list_changed` notification,重新拉 tools 并 `Bus.publish(ToolsChanged)`。

### 2.4 MCP tools 注入流程(`session/prompt.ts:444-500`)

不在 ToolRegistry 里!而是 runLoop 准备 tools 时单独并入:

```ts
for (const [key, item] of Object.entries(yield* mcp.tools())) {
  const execute = item.execute
  // 自动包装:plugin hook + permission.ask
  item.execute = (args, opts) => Effect.gen(function*() {
    yield* plugin.trigger("tool.execute.before", ...)
    yield* ctx.ask({ permission: key, patterns: ["*"], always: ["*"] })
    const result = yield* Effect.promise(() => execute(args, opts))
    yield* plugin.trigger("tool.execute.after", ...)
    // 把 MCP result(text/image/resource) 转 MessageV2 part
  })
}
```

> 🚀 **观察**:MCP tool **绕过 ToolRegistry**,但仍走完整的 plugin hook + permission 系统。这是个不太对称的设计——fork 时可以统一,把 MCP tools 也注册进 ToolRegistry,plugin 看到完整的 tool 集。

### 2.5 Resources / Prompts(目前未被消费)

- `mcp.resources()`(`mcp/index.ts:686-689`)能拿,但**没在 system prompt 用**。
- `mcp.getPrompt(name, args)`(`L712-720`)能拿,但**整个调用链没人调**。

> 🚀 **创新机会**:这是 MCP 协议被开放出来的两大资产,opencode **完全没用**。fork 可以做:
>
> - resources 自动注入 system prompt(类似 Skill,但来自 MCP server)
> - prompts 注册成 slash command(`/mcp:<server>:<prompt-name>`)

### 2.6 状态与错误恢复

```ts
type Status =
  | { status: "connected" }
  | { status: "disabled" }
  | { status: "failed"; error: string }
  | { status: "needs_auth" }
  | { status: "needs_client_registration"; error: string }
```

**无自动重连**——失败标记 failed,等用户 `mcp.connect(name)` 手动重启。OAuth 失败标 `needs_auth`,提示用户 `opencode mcp auth <name>`。

### 2.7 mcp-exa.ts 不是 MCP 系统的一部分

`tool/mcp-exa.ts` 是 opencode **内置**的 Exa Search tool(直接 HTTP POST 到 Exa 端点),与 MCP 无关——只是名字混淆。

## 3. LSP(Language Server Protocol)

### 3.1 启动流程(`lsp/lsp.ts`)

1. 启动时按支持的语言定义 LSP server
2. 用户打开/读文件 → 按扩展名匹配
3. `LSPServer.spawn(root)` 启动子进程
4. 创建 LSP client,发 `initialize`

LSP server **长驻**,直到 opencode 退出。每个工作区 root 一个 client instance。文件改动通过 `textDocument/didChange` 增量同步。

### 3.2 默认带的 LSP(`lsp/server.ts`)

| 语言                    | server                             | 实际使用条件     |
| ----------------------- | ---------------------------------- | ---------------- |
| TypeScript / JavaScript | `typescript-language-server` (npm) | 自动             |
| Python                  | `pyright`                          | 安装在 PATH      |
| Rust                    | `rust-analyzer`                    | 同上             |
| Deno                    | `deno lsp`                         | 检测到 Deno 项目 |
| Ruby                    | `ruby-lsp`                         | gem              |
| Go                      | `gopls`                            | 同上             |
| C/C++                   | `clangd`                           | 同上             |
| Ty(实验)                | 自定义 type checker                | flag 控          |

### 3.3 文件 → LSP 路由(`lsp/language.ts`)

```ts
LANGUAGE_EXTENSIONS = {
  typescript: [".ts", ".tsx"],
  python:     [".py"],
  rust:       [".rs"],
  ...
}
```

**根目录检测**:每个 LSP 定义带 `root()` 函数,例如 TS 用 `NearestRoot(["package.json", "tsconfig.json"])`。

### 3.4 Diagnostics 流程

1. 文件打开/修改 → LSP server 跑分析
2. `textDocument/publishDiagnostics` notification 推回
3. opencode 存到 `diagnostics: Map<filePath, Diagnostic[]>`
4. TUI sidebar 实时显示;`Bus.publish(LSPClient.Event.Diagnostics)` 让 plugin 也能订阅

**Edit 后回环**:

```
Edit tool 改文件
    ↓ Bus.publish(File.Event.Edited)
LSP client 接收
    ↓ textDocument/didChange
LSP server 重新分析
    ↓ textDocument/publishDiagnostics
opencode 收 → Bus.publish(LSP.Event.Updated)
```

### 3.5 LSP tool(实验)

`tool/lsp.ts`,`Flag.OPENCODE_EXPERIMENTAL_LSP_TOOL` 才开。能让 LLM 主动调:

- `definition(file, line, char)` — go-to-definition
- `references(file, line, char)` — find refs
- `rename(file, line, char, newName)`
- `hover(file, line, char)`

> 🚀 **观察**:这块能力远未饱和。LSP 的 `extract method`、`inline variable`、`organize imports`、`apply quick fix` 都没暴露给 LLM。fork 完全可以把 LSP 提升为一等公民,**模型直接调 LSP 做 refactor 而不是字符串 edit**。

### 3.6 与 Format 的边界(`format/`)

- **LSP** = 语义(type errors / undefined / unused)
- **Format** = 美化(prettier / black / rustfmt)

两套独立。format 在 edit / write 后自动跑(不依赖 LSP)。

## 4. Skill

### 4.1 发现路径完整列表(`skill/index.ts:150-197`)

按优先级(后覆盖前):

1. 全局用户:`~/.claude/skills/**/SKILL.md`、`~/.agents/skills/**/SKILL.md`
2. 项目本地:`.claude/skills/**/SKILL.md`、`.agents/skills/**/SKILL.md`(向上找到 worktree root)
3. 配置目录:`.opencode/{skill,skills}/**/SKILL.md`(每个 `config.directories()`)
4. 自定义路径:`config.skills.paths: string[]`,glob `**/SKILL.md`
5. 远程 URL:`config.skills.urls: string[]`,fetch `{url}/index.json` → 下载所有文件

冲突时:同名 skill 后加载覆盖前面的,加 warn log。

### 4.2 frontmatter schema

```yaml
---
name: "skill-name" # 必需,唯一标识
description: "一行描述" # 必需
---
(markdown 内容,任意)
```

无其他强制字段,允许用户加自定义 YAML 透传。

### 4.3 Skill vs Agent

| 维度     | Skill                      | Agent                     |
| -------- | -------------------------- | ------------------------- |
| 定义     | markdown + YAML            | 配置(json/markdown)       |
| 用法     | 通过 `skill` tool 动态加载 | 顶层 mode(build/plan/...) |
| 同时存在 | 多个 skill 共存于 context  | 单一 active agent         |
| 包含     | 知识 / 指令 / 流程         | 模型/权限/工具集/prompt   |

简言之:**Skill = 上下文片段库,Agent = 执行角色**。

### 4.4 Skill ↔ Command 关联(`command/index.ts:78-115`)

每个 skill 自动注册成 slash command:`/<skill-name>`。

- 模板 = skill markdown 内容
- 支持 `$1` `$2` `$ARGUMENTS` 占位符,通过 `parseHints(content)` 提取

### 4.5 资源/依赖/版本

- ❌ 无依赖系统(skill 之间不能 import 互引)
- ❌ 无版本(单一版本)
- ✅ Binary 资源 OK(skill 目录下任意文件,LLM 通过 skill tool 输出能看到目录列表)

### 4.6 缓存

- 本地 skill:**每次启动重扫**,缓存在 InstanceState
- 远程 URL skill:下载到 `Global.Path.cache/skills/{name}/`,但**每次启动也重新 fetch index**(强一致 vs 性能 trade-off)

## 5. 关键问题:零源码扩展能做哪些?哪些必须改 fork?

### ✅ 能做(纯外部 plugin/MCP/LSP/Skill 实现)

- 注册任意自定义 tool(plugin)
- 拦截/修改 LLM 参数、headers、system prompt(plugin hook)
- 修改任意 tool 的 description/parameters(plugin)
- 注入 shell env(plugin)
- 提供 OAuth 认证 / 动态 provider(plugin)
- 集成任意 MCP-compliant 服务
- 添加新语言 LSP(放 binary + 配)
- 添加领域知识(skill)
- 参数化 slash command(skill 自动转)
- 远程 skill 库(URL)

### ❌ 必须改 fork 源码

| 类别                        | 不能做的事                                                                            |
| --------------------------- | ------------------------------------------------------------------------------------- |
| **Agent loop**              | 改变 prompt → LLM → tool 的基础流程;新 agent 类型(只能伪装为 command + subagent task) |
| **Tool result 结构**        | 固定 `{title, output, metadata}`,plugin 只能改值不能改 schema                         |
| **会话管理**                | 改压缩 / 持久 / 恢复策略                                                              |
| **权限维度**                | 加新维度(只能拦截 `permission.ask`,不能加新规则类别)                                  |
| **LSP 语言识别**            | 扩展名 → LSP 映射写死;不能动态加新扩展名(可加新 LSP 配置但映射逻辑硬编码)             |
| **TUI 组件**                | server-side plugin 无法改 UI(要 TUI plugin)                                           |
| **跨 session 状态**         | plugin state 仅 session 内;持久状态只能写 config 文件                                 |
| **Provider transform 怪癖** | provider/transform.ts 的特殊 hack 写死,plugin 只能事后改 params                       |

### 5.1 设计上的明显缺口

1. **Plugin URL 拉取**:Skill 有 `urls`,plugin 没有(只能 npm 或本地)
2. **Plugin 不能交叉访问其他 plugin / tool 注册表**:典型场景"我写一个 plugin 想知道当前有哪些 tool 可用"做不到
3. **MCP resources / prompts 完全闲置**
4. **LSP 诊断不进 LLM**:plugin 监听 `LSP.Event.Updated` 也只能事后,LLM 看不到诊断除非 plugin 主动塞 system msg
5. **Skill 与 Tool 不对等**:tool 能调 skill,skill 不能调 tool(只能注释里说"用 X tool")

## 🔍 关键文件索引

| 系统                   | 文件                                                                  |
| ---------------------- | --------------------------------------------------------------------- |
| Plugin 接口            | `packages/plugin/src/index.ts`                                        |
| Plugin 加载            | `packages/opencode/src/plugin/loader.ts`、`index.ts`                  |
| Plugin hook 调用       | `session/llm.ts`、`session/prompt.ts`、`tool/registry.ts`             |
| MCP Service            | `packages/opencode/src/mcp/index.ts`(556 行)、`launch.ts`、`oauth.ts` |
| MCP 配置               | `config/mcp.ts`                                                       |
| MCP Tools 注入         | `session/prompt.ts:444-500`                                           |
| LSP Service            | `lsp/lsp.ts`、`lsp/server.ts`、`lsp/client.ts`、`lsp/language.ts`     |
| LSP tool               | `tool/lsp.ts`                                                         |
| Format                 | `format/index.ts`                                                     |
| Skill Service          | `skill/index.ts`、`skill/discovery.ts`                                |
| Skill tool             | `tool/skill.ts`                                                       |
| Command(skill→command) | `command/index.ts:78-115`                                             |

## 🧠 本节难点

1. **Plugin 能力广而权限大**——本质是"进程内可信代码",没有沙箱机制;一个恶意 npm plugin 等于全系统沦陷
2. **MCP server 是黑盒**:第三方 MCP server 实现质量参差,而 opencode 不能限制 MCP 进程的资源/网络
3. **Plugin 与 tool/skill/MCP 的访问对称性差**:plugin 拿不到完整 tool 集,skill 拿不到 tool API,各成孤岛
4. **LSP 的 tools 与 LLM 隔离**:诊断有,但 LLM 需要被人或 plugin 主动喂给;无 native 反馈环路
5. **Skill cache miss**:每次启动远程 skill 强 fetch,网慢就拖启动
6. **plugin npm 安装时机**:启动时同步装,首次配置 plugin 启动可能等 1 分钟

## 🚀 可创新点

按"配 plugin/skill/MCP 就够" vs "需要改 fork":

### 不改源码就能做(适合社区贡献场景)

- 写企业级 plugin:自动注入 enterprise headers / 审计 log / SSO
- 写 RAG plugin:`experimental.chat.system.transform` 钩子接 vector DB
- 写 self-hosted MCP server:把内部 API 暴露给 LLM
- 写 skill 包发到 npm/git,共享团队最佳实践
- 写 LSP server 配置,让某个 DSL 语言支持

### 必须改源码的创新

1. **Plugin URL 加载**(对齐 skill 的 `urls`)
2. **MCP resources 自动 system prompt 注入**(让"@github 给我看 issue 列表"成立)
3. **MCP prompts → slash command**(`/mcp:github:create-pr`)
4. **Plugin 互操作**:在 PluginInput 暴露 `registry/mcp/skill` 的 readonly 接口
5. **LSP diagnostics → LLM 反馈环**:edit tool 跑完自动等 LSP 诊断,有 error 就把诊断作为 tool error 返回(模型自我修正)
6. **LSP tool 全集暴露**:rename / extract / inline / organize imports / apply quick fix
7. **Skill 依赖 + 版本**:让 skill 之间可声明依赖,git 锁版本
8. **MCP server 隔离**:每个 MCP 进程一个 namespace,网络白名单
9. **Plugin trust scope**:声明式权限"这个 plugin 只能改 chat.params,不能改 permission.ask"
10. **Plugin host registry**:类似 npm `--audit`,中央列表 + 签名验证

## ❓ 遗留问题

- `config.plugins.urls` 设计草案是否在 issue 里讨论过
- MCP `resources` 是否有未公开的 plugin hook 已经在尝试用
- LSP server 的 fallback / 多版本管理(每个项目自带 typescript)
- skill `discovery.ts` 的 redirect / SSO 处理
- 内置 6 个 auth plugin 的 `experimental_workspace.register` 是否完整
