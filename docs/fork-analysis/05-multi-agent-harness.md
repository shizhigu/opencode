# 05 · Multi-Agent / Subagent Harness

opencode 的 multi-agent 不是真正的"agent 之间自由协作",而是一个**单主 agent + 受限子 agent + 同步 task 调用**的模型。本章把这个 harness 完整拆解,然后指出 fork 应该往哪走。

## 1. Agent 模型

`agent/agent.ts:27-52` 的 `Info`:

```ts
{
  name: string,
  description?: string,
  mode: "primary" | "subagent" | "all",   // ★ 关键
  native?: boolean,                        // 内置 agent 标记
  hidden?: boolean,                        // 不出现在 UI 选择器
  topP?, temperature?,
  color?,                                  // TUI 区分用色
  permission: Permission.Ruleset,          // ★ 工具白/黑名单 + ask 列表
  model?: { providerID, modelID },         // 不指定就走 session 当前模型
  variant?,                                // 模型变体 (provider 特性)
  prompt?,                                 // 自定义 system prompt
  options: Record<string,any>,             // 透传给 ai SDK
  steps?: number                           // 最多 step 数 (subagent 防失控)
}
```

**mode 含义**:

- `primary`:**Tab 可切换的主 agent**。出现在 UI 顶部 selector。
- `subagent`:**只能被 task tool 调用**或 `@name` mention。不在 selector。
- `all`:既能当 primary 又能当 subagent。

## 2. 内置 7 个 agent(`agent/agent.ts:108-234`)

| name           | mode     | hidden | 关键差异                                                                                                                 |
| -------------- | -------- | ------ | ------------------------------------------------------------------------------------------------------------------------ |
| **build**      | primary  | no     | 默认。`question/plan_enter = allow`,其他走 defaults(`* = allow`,doom_loop=ask,read .env=ask)                             |
| **plan**       | primary  | no     | **edit:\* = deny**(只允许 `.opencode/plans/*.md`),`plan_exit = allow`                                                    |
| **general**    | subagent | no     | 通用复杂任务子 agent;`todowrite = deny`                                                                                  |
| **explore**    | subagent | no     | **极度受限**:仅 `grep/glob/list/bash/webfetch/websearch/codesearch/read = allow`,其他 `* = deny`;有专用 `PROMPT_EXPLORE` |
| **compaction** | primary  | yes    | 自动压缩用,`* = deny`,有 `PROMPT_COMPACTION`                                                                             |
| **title**      | primary  | yes    | 给 session 起标题用,temperature 0.5,`PROMPT_TITLE`                                                                       |
| **summary**    | primary  | yes    | 生成会话总结,`PROMPT_SUMMARY`                                                                                            |

**默认 ruleset**(`agent.ts:87-104`):

```
"*": "allow",
doom_loop: "ask",
external_directory: { "*": "ask", <skill_dirs>: "allow", <truncate_dir>: "allow" },
question: "deny",       // build/plan 各自再 allow
plan_enter: "deny",
plan_exit: "deny",
read: { "*": "allow", "*.env": "ask", "*.env.*": "ask", "*.env.example": "allow" }
```

> 🚀 **观察**:.env 文件读取默认要 ask,这是个干净的"机密文件"防护。fork 可以扩展(任何 `*.key/*.pem/credentials.*` 默认 ask)。

## 3. Agent 配置来源

三层(`agent.ts:236-263` + `config/agent.ts`):

1. **内置 native agent**(上面 7 个)
2. **`opencode.json` 的 `agent` 字段**(完全 inline)
3. **`.opencode/agent/<name>.md`**(YAML frontmatter + body 当 prompt)

后两个会**和内置同名 agent 深度合并**,典型 markdown:

```markdown
---
mode: subagent
description: "PR triage agent"
model: anthropic/claude-sonnet-4-6
color: "#44BA81"
permission:
  edit: "ask"
tools:
  github: true
---

你是一个负责 issue triage 的 agent...
```

`config.agent[name]` 字段:`disable | model | variant | prompt | description | temperature | top_p | mode | color | hidden | name | steps | options | permission`。**permission 是 merge,不是覆盖**。

## 4. UI 切换 mode(Tab)

`acp/agent.ts:1136-1153` 暴露给客户端的可选 mode list:

```ts
agents
  .filter((a) => a.mode !== "subagent" && !a.hidden)
  .map((a) => ({ id: a.name, name: a.name, description: a.description }))
```

所以 Tab 上能看到的就是 `primary && !hidden`。

切换实现 `acp/agent.ts:1307-1314`:`SetSessionMode` → `sessionManager.setMode(sid, modeId)`。后端把 session 的 `agent` 字段改写,下一轮 `runLoop` 用新 agent 跑。

**Plan reminder 注入**(`session/prompt.ts:279-291` 附近):当 `agent.mode === "plan"` 或 agent name 是 plan,会在 system prompt 末尾插一条提醒:

```
Plan mode is active. The user indicated that they do not want you to execute yet —
you MUST NOT make any edits...This supersedes any other instructions you have received.
```

看 `session/prompt/plan-reminder-anthropic.txt`。

## 5. 子 agent 调用机制

### 5.1 触发方式

(a) **task 工具**:LLM 主动调 `task({ description, prompt, subagent_type })`。  
(b) **@mention**:用户在 prompt 里写 `@general 帮我 X`。前端 `app/src/components/prompt-input/build-request-parts.ts:42-50` 的正则 `/(^|[\s([{"'])@(\S+)/g` 解析,生成 `AgentPart{ type:"agent", name:"general" }`。

`SessionPrompt.prompt()` 看到 AgentPart 就为它生成一个 task,等同 `task` tool 调用。

### 5.2 执行(`session/prompt.ts:550-716` 的 `executeTask`)

```ts
const executeTask = function*(params: {description, prompt, subagent_type, task_id?}) {
  const next = yield* agent.get(params.subagent_type)
  const canTodo = !permission.deny(next, "todowrite")
  const canTask = !permission.deny(next, "task")

  // 1. 复用或新建 child session
  const session = params.task_id
    ? yield* sessions.get(SessionID.make(params.task_id))
    : yield* sessions.create({
        parentID: ctx.sessionID,
        title: params.description + ` (@${next.name} subagent)`,
        permission: [
          // ★ 关键:在 child session 上叠加禁令
          ...(canTodo ? [] : [{permission:"todowrite", pattern:"*", action:"deny"}]),
          ...(canTask ? [] : [{permission:"task",      pattern:"*", action:"deny"}]),
          // 额外允许 cfg.experimental.primary_tools 的工具
        ],
      })

  // 2. 在 child session 跑一次完整 prompt
  const result = yield* ops.prompt({
    messageID: MessageID.ascending(),
    sessionID: session.id,
    model: next.model ?? <inherit>,
    agent: next.name,
    tools: { ...(canTodo?{}:{todowrite:false}), ...(canTask?{}:{task:false}) },
    parts: resolvePromptParts(params.prompt),
  })

  // 3. 包装结果回主 agent
  return {
    output: `task_id: ${session.id}\n\n<task_result>\n${result.lastText}\n</task_result>`,
    metadata: { sessionId: session.id }
  }
}
```

### 5.3 完成后的衔接

主 session 收到 result 后,`runLoop` 会**自动追加一条 synthetic user 消息**:

```
Summarize the task tool output above and continue with your task.
```

让主 agent 把 subagent 输出消化掉。

### 5.4 防递归

- 默认 child session ruleset 包含 `task: deny`(除非 child agent 自身 permission 显式允许)
- `parentID` 形成 session 树,UI 可以可视化嵌套
- task 工具 description 里也提示"don't call tasks recursively"

> 🧠 **难点**:递归被禁但**多并行 subagent 也被禁**——主 session 一次只能等一个 task tool。原因是 ai SDK 的 tool call 在 processor 里被串行化(见 03-session-loop §5)。"分发 N 个独立调研子任务并行跑"目前做不到。

## 6. ACP(Agent Client Protocol)

`src/acp/`(types.ts + agent.ts 1500+ 行 + session.ts):

- 这是 **opencode 暴露给外部 IDE/客户端**的协议(本质是 JSON-RPC over stdio/socket)。
- **不是** MCP(MCP 是 opencode **作为 client** 去连别人的协议,见 `src/mcp/` 和 04-tool-system §8)。
- ACP 的方法集近似:`session.list / session.create / session.prompt / setSessionMode / setSessionModel / permission.reply / loadAvailableModes / loadModels / extractCommand`。

**调用形态**:外部 IDE → ACP server(`opencode acp`)→ opencode SDK → 内部 `Session.Service` / `SessionPrompt.Service`。

> 🚀 **观察**:ACP 让"opencode 作为后端、UI 走第三方"成为可能。这就是 Zed/Cursor 之类编辑器集成 opencode 的入口。fork 后**完全可以保留 ACP 协议但替换底层实现**——比如把 opencode 核心换成自己写的 Rust 引擎,继续兼容现有 ACP 客户端。

## 7. System Prompt 装配

`session/system.ts:19-33` 按模型选基础 prompt:
| 模型族 | prompt 文件 |
|---|---|
| Claude (anthropic) | `prompt/anthropic.txt` |
| GPT-4 / o1 | `prompt/beast.txt` |
| 其他 GPT | `prompt/gpt.txt` |
| Gemini | `prompt/gemini.txt` |
| Kimi | `prompt/kimi.txt` |
| 其他 | `prompt/default.txt` |

`runLoop` 装配顺序:

```
[base provider prompt or agent.prompt]   ← 互斥(agent.prompt 优先)
+ environment context (cwd/git/env)
+ skills 描述                              ← skill.fmt(list, {verbose:true})
+ instructions                             ← AGENTS.md / CLAUDE.md / config.instructions
+ user-message-level system (一次性)
```

注:`llm.ts:103` `input.agent.prompt ? [input.agent.prompt] : SystemPrompt.provider(input.model)` 是**完全替换**关系,自定义 prompt 会覆盖掉 anthropic/gpt 等默认头部——这容易踩坑(失去 model-specific 的工具调用风格指引)。

## 8. Skill 与 Command 系统

### 8.1 Skill(`skill/index.ts`)

- 发现路径(按优先级):
  - `~/.claude/skills/**/SKILL.md`
  - `~/.agents/skills/**/SKILL.md`
  - `<repo>/.claude/skills/**/SKILL.md`
  - `<repo>/.agents/skills/**/SKILL.md`
  - `<repo>/.opencode/skills/**/SKILL.md`
  - `config.skills.paths`(本地路径)
  - `config.skills.urls`(动态拉取)
- Skill 是"被动指令集",不能调用其他 skill / agent
- Agent 通过 `skill` tool 来按需加载(见 04-tool-system §5.6)
- system prompt 里只列**名字 + description**,真正内容惰性加载

### 8.2 Command(`command/index.ts`)

slash command,4 种来源:

1. **内置**(`command/index.ts:84-102`):`/init`、`/review`
2. **用户配置**:`opencode.json` 的 `command` 字段:
   ```json
   { "command": { "ship": { "description": "...", "template": "...", "agent": "build", "subtask": true } } }
   ```
3. **MCP commands**(`command/index.ts:119` 附近):MCP server 的 `prompts/list` 拉来的
4. **Skill 自动转 command**(`command/index.ts:148-159`):每个 skill 可以以 `/<skill-name> arg1 arg2` 方式触发(等价 `skill({name})` + 拼参数)

> 🚀 **观察**:命令系统设计干净:source-of-truth 只有 markdown / JSON,没有硬编码。fork 可以做"团队级 command 仓库"——一个 git 仓库存一堆 markdown,大家 sync 一下就有同套 workflow。

## 9. 一次完整链路:`@general 找 bug`

```
1. 用户输入: "@general 帮我找代码里的 bug"
2. 前端解析 @general → AgentPart{name:"general"}
3. PromptInput = { sessionID, agent:"build", parts:[TextPart, AgentPart] }
4. SessionPrompt.prompt() 看到 AgentPart → 生成 task
5. executeTask({subagent_type:"general", description:"找 bug", prompt:"..."}):
   ├─ agent.get("general")
   ├─ sessions.create({ parentID, title:"找 bug (@general subagent)",
                         permission:[{permission:"task", action:"deny"}, ...] })
   └─ ops.prompt({sessionID:child, agent:"general", parts, tools:{task:false, todowrite:false}})
6. child session 完整跑一次 runLoop:
   ├─ general 的 system prompt
   ├─ 可用工具:grep/glob/bash/read/...(无 task / todowrite)
   └─ 跑到 finish → 返回 lastText
7. task tool 返回 main session:
   "task_id: <child.sid>\n<task_result>\n<...>\n</task_result>"
8. main runLoop 自动追加 synthetic user "Summarize the task tool output above and continue"
9. main agent (build) 继续工作
```

## 🔍 关键文件索引

| 文件                                                     | 作用                                       |
| -------------------------------------------------------- | ------------------------------------------ |
| `agent/agent.ts`                                         | Agent 定义、内置 agents、配置合并          |
| `agent/prompt/*.txt`                                     | explore/compaction/summary/title 的 prompt |
| `session/prompt.ts:550-716`                              | `executeTask` 子 agent 调度                |
| `session/system.ts`                                      | 模型族到 base prompt 的映射                |
| `session/prompt/*.txt`                                   | 各模型族的基础 system prompt               |
| `tool/task.ts`                                           | task tool 入口                             |
| `tool/skill.ts` + `skill/index.ts`                       | Skill 加载                                 |
| `command/index.ts`                                       | Slash command                              |
| `acp/agent.ts`                                           | ACP 实现(对外通信协议)                     |
| `app/src/components/prompt-input/build-request-parts.ts` | @mention 解析                              |

## 🧠 本节难点

1. **subagent 同步阻塞**:并行多 subagent 是个公认未解的问题。Claude Code 的 Agent tool 同样,但 Claude Code 的"Task is running in background"机制(我们正在用的 `run_in_background: true`)是个范例——opencode 没有。
2. **system prompt 完全替换 vs 叠加**:`agent.prompt` 一旦设置就把 model-specific 的工具调用范例都干掉了,小模型容易乱调工具。
3. **subagent 默认禁 todo**:防止 subagent 改主 todo 列表合理,但意味着 subagent 自身复杂任务无法用 todo 做内部规划。
4. **多 agent 共享 context**:目前 child session 完全独立,**主 agent 只能看到 last text**。如果 subagent 探索发现的"4 个文件 12 个候选 bug"想全部 inline 给主 agent,只能靠 subagent 自己组织成 markdown。

## 🚀 可创新点

1. **真·并行 subagent**:类似 Claude Code 的"task in background, notification on completion"。Bus event + SyntheticPart inject。
2. **agent-to-agent message passing**:不只是"调子 agent 等结果",而是"我和 reviewer agent 来回讨论 3 轮"。建一个 `Conversation` 抽象套在多个 agent 之上。
3. **shared blackboard memory**:N 个并行 subagent 共享一块 working memory(可以 read/write 结构化条目),解决"多 agent 重复探索同一文件"。
4. **agent 自动选择**:用户不指定 agent,主控用一个 small model 看任务路由到 explore/general/build 还是直接答。
5. **ACP 双向**:让远端 agent 主动 push 事件回 opencode(目前 ACP 主要是 RPC,弱事件订阅)。
6. **subagent prompt cache**:同一个 subagent 多次被调用,system prompt 完全相同,可以共享 prefix cache。当前每次都新建 session 应该是有 cache hit 的,但需要确认 provider 端支持。
7. **agent definition 来自 git submodule / npm package**:让"agent registry"成为可发布的 package(类似 huggingface 模型库)。
8. **plan mode 的真·plan artifact**:目前 plan mode 只是禁止编辑;我们可以让 plan 模式自动产出 markdown 计划放到 `.opencode/plans/`,build 模式可以直接以这个 plan 为输入。

## ❓ 遗留问题

- `acp/agent.ts` 1500 行的方法表完整长什么样(需要单独梳理)
- `cfg.experimental.primary_tools` 是什么(从 child session permission 看是用于 override 默认禁令)
- ChatGPT-IDE / Zed 这些客户端如何通过 ACP 打通(看是否有 sample 集成代码)
