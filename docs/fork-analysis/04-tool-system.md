# 04 · Tool 系统与执行模型

工具是 coding agent 的肌肉。本章覆盖:Tool 的抽象、注册管线、执行包装、所有 17 个内置 tool 的细节、TUI 渲染、失败语义、prompt engineering 的 `.txt` 文件位置。

## 1. Tool.Def 抽象

`tool/tool.ts:35-66`:

```ts
export interface Def<P extends z.ZodType, M = Metadata> {
  id: string                          // 工具名(LLM 看到的名字)
  description: string                 // 给 LLM 的说明(关键!)
  parameters: P                       // Zod schema → JSON Schema → ai SDK
  execute(args: z.infer<P>, ctx: Context): Effect.Effect<ExecuteResult<M>>
  formatValidationError?(error: z.ZodError): string  // 自定义校验失败的提示
}

export type Context = {
  sessionID, messageID, agent, abort,    // 基本上下文
  callID?, extra?, messages,
  metadata({title?, metadata?}): Effect  // ★ 实时更新 ToolPart.state.metadata(进度)
  ask({ permission, ... }): Effect       // ★ 同步等待用户授权
}

export interface ExecuteResult<M> {
  title: string                          // UI 卡片标题
  metadata: M                            // 工具特定 (exit code, matches#, ...)
  output: string                         // 给 LLM 的主输出
  attachments?: FilePart[]               // 文件/图片附件
}
```

`define(id, init)` 是统一注册函数,**自动包装**(`tool/tool.ts:78-114`):

1. **参数校验**:`schema.parse(args)`,失败用 `formatValidationError` 或默认错误返回给 LLM。
2. **OTEL span**:每次执行打 `Tool.execute` span,attrs 含 tool.name/session.id/message.id/tool.call_id。
3. **自动截断**:执行完成后调 `Truncate.output(result.output, {}, agent)`,超 2000 行 / 50KB 就替换为 preview + 文件路径,真实输出存 `${TRUNCATION_DIR}/tool_<ID>.txt`。
4. **Effect.orDie**:任何 Effect failure 都被升级为 die(走 unhandled-cause),只有 `Cause.interrupt` 是另算。

> 🚀 **观察**: `metadata()` 回调让工具可以**边跑边汇报进度**(bash 工具用它实时推 stdout 给 UI),非常先进。fork 时务必保留并扩展(例如让 read 工具汇报"已读 N/M 行")。

## 2. ToolRegistry(`tool/registry.ts`)

```ts
class Service extends Context.Service<Service, Interface>()("@opencode/ToolRegistry") {}
interface Interface {
  ids(): string[]
  all(): Tool.Def[]
  named(): { task; read } // 特殊直访(processor 内部要用)
  tools(model): Tool.Def[] // 按 provider/model 过滤后的列表
}
```

它是 InstanceState(per-directory),启动时一次性扫描:

- 内置 17 个工具(下一节列表)
- `.opencode/tool/*.{ts,js}` 项目级自定义(用 namespace = 文件名)
- 已加载 plugin 的 `plugin.tool[]`

`tools(model)` 这个过滤(`registry.ts:269-308`)做了几件机灵事:

- **gpt 系列(非 oss、非 gpt-4)** → 用 `apply_patch`,关掉 `edit/write`
- **其他模型** → 用 `edit/write`,关掉 `apply_patch`
- `websearch/codesearch` 仅在 opencode zen provider 或 `OPENCODE_ENABLE_EXA=true` 时开
- 还会调 `plugin.trigger("tool.definition", {toolID}, output)`,让插件**改 description / parameters**

**特殊描述**:

- `task` tool 的 description 在运行时拼上 `describeTask(agent)` —— 列出当前 agent 能调的所有 subagent。
- `skill` tool 的 description 拼上 `describeSkill(agent)` —— 列出当前 agent 可见的所有 skill。

> 🧠 **难点**: tool description 是动态合成的,**意味着 prompt cache 不友好**(同一个 session 不同 message 可能 description 不同)。fork 时可以考虑分两段:静态前缀 + 动态后缀,prompt cache prefix 维持稳定。

## 3. 17 个内置 tool 速览

`.txt` 文件是 prompt 工程的关键!所有内置 tool 都有同名 `.txt` 作为 description 源。

| ID            | 文件                           | 说明(给 LLM 的 hint)                                           |
| ------------- | ------------------------------ | -------------------------------------------------------------- |
| `bash`        | bash.ts/bash.txt (621 行)      | 持久 shell + tree-sitter 解析 + 滑动窗口截断 + 默认 2 分钟超时 |
| `read`        | read.ts/read.txt (326 行)      | abs path、二进制检测、PDF/图片附件、offset/limit 分页          |
| `write`       | write.ts/write.txt             | 整文件覆盖,触发 LSP/format/Bus.Edited                          |
| `edit`        | edit.ts/edit.txt (680 行)      | **精确字符串替换**(无 fuzzy/AST),自动行尾、unified diff        |
| `multiedit`   | multiedit.ts/multiedit.txt     | 多次连续 edit 的批量包装(本质是循环调 edit)                    |
| `apply_patch` | apply_patch.ts/apply_patch.txt | GPT-4 类模型专属:统一 patch 格式                               |
| `glob`        | glob.ts/glob.txt               | ripgrep 后端,按 mtime 排序、≤100 截断                          |
| `grep`        | grep.ts/grep.txt               | ripgrep 后端,正则,可 include glob                              |
| `codesearch`  | codesearch.ts                  | Exa API 代码搜索(opencode zen 专属)                            |
| `websearch`   | websearch.ts                   | Exa API 网页搜索(同上)                                         |
| `webfetch`    | webfetch.ts/webfetch.txt       | URL fetch、auto-https、转 markdown/text/html                   |
| `task`        | task.ts/task.txt (175 行)      | **子 agent 调用** + 可 resume(`task_id`)                       |
| `todo`        | todo.ts/todowrite.txt          | 结构化 TODO 列表(状态化)                                       |
| `skill`       | skill.ts/skill.txt             | **lazy 加载 skill markdown 到上下文**(下面专讲)                |
| `question`    | question.ts/question.txt       | 多选问用户(仅 cli/app/desktop 可用)                            |
| `lsp`         | lsp.ts/lsp.txt                 | 实验性 LSP 操作 (`Flag.OPENCODE_EXPERIMENTAL_LSP_TOOL`)        |
| `plan_exit`   | plan.ts/plan-{enter,exit}.txt  | 仅 plan agent 用,标记退出 plan 模式                            |
| `invalid`     | invalid.ts                     | 兜底:模型乱写工具名时把它装回来,返回错误给模型                 |

## 4. Tool 执行管线

```
模型流出 tool-call event
   └─► processor.handleEvent(type:"tool-call")
        ├─ updateToolCall → state="running"
        ├─ Permission.evaluate(tool, inputPattern, agent.permission)
        │   ├─ "deny" → failToolCall(DeniedError) → 通知模型
        │   ├─ "ask"  → permission.ask(...)        → ★ 阻塞,等用户回 Bus.Replied
        │   └─ "allow"→ 继续
        ├─ Doom-loop 检测 (3 次同名+同 input → permission.ask("doom_loop"))
        ↓
ai SDK 真正调 tool.execute(args, ctx)
        ├─ tool.ts wrapper:
        │   ├─ schema.parse(args)              → ZodError → formatValidationError
        │   ├─ user execute(args, ctx)
        │   ├─ Truncate.output(result.output)
        │   └─ Effect.orDie + Effect.withSpan
        ↓
processor.completeToolCall(output)
        ├─ ToolPart → state="completed"
        ├─ Sessions.updatePart(...)
        └─ Bus.publish(PartUpdated)
```

**并行度**:同一个 step 多个 tool-call 在 ai SDK 层是并行进入的,但 processor 用 `toolcalls` Map + `Deferred.done` 把它们串行化(每个 tool 跑完才放下一个)。原因:文件副作用、因果序、edit 间相互依赖。

## 5. 单工具深挖

### 5.1 bash(`tool/bash.ts`,621 行)

**核心要点**:

- `tree-sitter-bash` + `tree-sitter-powershell` (WASM) 解析命令,识别 `cd/rm/cp/mv/cat/...`(`bash.ts:27-51`),用来:
  - 自动鉴别"操作了哪些路径" → 触发 `external_directory` 权限询问
  - 阻止 `cd` 后跟文件操作(强制用 `workdir` 参数,因为 shell session 是持久的)
- 子进程用 `effect/unstable/process` 的 `ChildProcess.make`:
  - Windows + PowerShell:特别参数 `-NoLogo -NoProfile -NonInteractive -Command`
  - Unix:`detached: true`,保证可以 SIGTERM 整组
  - **stdin: "ignore"** —— bash 工具**不可交互**
- **node-pty 没用**(node-pty 在另一处给 TUI 用)
- 滑动窗口输出(`bash.ts:447-494`):
  - 内存保留 `2 * MAX_BYTES = 100KB`,超出就 unshift 旧块、置位 `cut=true`
  - 内存超 50KB 落到磁盘(`Truncate.write`),后续直接 append stream
  - **每个 chunk 都触发** `ctx.metadata({metadata:{output: lastChunk}})`,UI 看到实时输出
- 超时:`Effect.raceAll([handle.exitCode, abort, timeout])`;超时则 SIGTERM,**3 秒后 SIGKILL**
- 默认超时 2 分钟,可被参数覆盖,可被 env `OPENCODE_EXPERIMENTAL_BASH_DEFAULT_TIMEOUT_MS` 覆盖

### 5.2 edit(`tool/edit.ts`,680 行)

```ts
parameters = z.object({
  filePath: z.string(), // 必须 absolute
  oldString: z.string(),
  newString: z.string(),
  replaceAll: z.boolean().optional(),
})
```

**精确性策略**:

- `normalizeLineEndings(...).replaceAll("\r\n","\n")` 统一处理
- `detectLineEnding(orig)` 检测原文件行尾,写回时还原
- **String.replace 一次**(或 replaceAll),**不做 fuzzy/AST**
- 找不到 oldString 直接报错,让模型自己重试(给更长上下文)
- 多次匹配但没传 `replaceAll: true` 也报错
- 写完调用 `format.file(...)` 触发格式化,然后 `Bus.publish(File.Event.Edited)` 让 LSP 重新跑诊断
- 用 `diff` 库的 `createTwoFilesPatch` 生成 unified diff,**展示在权限请求里**(用户能看到改了啥)

> 🧠 **难点 vs 创新**: 当前的"精确匹配"对模型友好但对人不友好(模型一旦记错一个空格就要返工)。Aider 走的是 "search/replace block diff" + 模糊容忍。**fork 后可以引入 ts-morph/tree-sitter 做 AST-aware edit**,让模型说"把这个函数改成 X"而不是"把这堆字符替换成那堆字符"。

### 5.3 read(`tool/read.ts`,326 行)

- 不存在的路径触发 fuzzy 建议(基于 minDistance,提示"你是不是想读 X")
- 二进制检测:扩展名黑名单 + 读前 4KB 看 null 字节 + 非打印字符 >30%
- 二进制/图片/PDF → 返回为 `FilePart` attachment(让 ai SDK 把它转 base64 给多模态模型)
- 文本:`createReadStream + readline`,支持 `offset`(1-indexed) + `limit`(默认 2000)
- 输出按行号格式化:`<line>\t<content>`,后面有 prompt-engineering 用的 hint(总行数 / 提示如何继续读)

### 5.4 grep / glob

- 都委托给 `file/ripgrep.ts` 的 Effect 服务
- grep 走 `rg --json`(返回 structured matches)
- glob 走 `rg --files --glob '<pattern>'`
- 都按 mtime 倒排、cap 100 条,超出加 truncated 提示

### 5.5 task(子 agent 调用,`tool/task.ts`,175 行)

参数:

```ts
{ description: "3-5 word", prompt: "task instructions",
  subagent_type: "general"|"explore"|"<custom>", task_id?: "<sid>"  // resume }
```

执行:

1. `ctx.ask({ permission: "task", patterns: [subagent_type], always: ["*"] })`
2. `agent.get(subagent_type)` 拿 subagent 配置
3. 复用(传 task_id)或新建 child session(`parentID = ctx.sessionID`,标题加 ` (@<name>)`)
4. **child session 默认禁** task 和 todowrite(防递归)
5. `ops.prompt({sessionID:child.id, agent:next.name, parts: parsePrompt(prompt), tools:{task:false, todowrite:false}})`
6. 等 child session 完成,把最后一个 text part 拼成:
   ```
   task_id: <child.sid>
   <task_result>
   <last text part of child>
   </task_result>
   ```
   返回主 agent

### 5.6 skill(`tool/skill.ts`,76 行)

调用方式:`skill({ name: "skill-name" })`。

- `skill.get(name)` 拿到 markdown 文件
- 列出同目录下其他文件(给模型看到附带的脚本/参考)
- 输出格式:
  ```
  <skill_content name="X">
  # Skill: X
  <full markdown>
  Base directory: <path>
  <skill_files>file1.py, file2.md, ...</skill_files>
  </skill_content>
  ```
- 模型看到这块就知道"这个 skill 已经被加载,接下来按它的指令做"

> 🚀 **创新机会**:这是非常**轻量的 lazy memory**!每个 skill 是独立 markdown,模型按需加载。但目前没有 skill 与 skill 之间的依赖、版本、binary 资源。fork 可以做"skill 包"系统,把 git submodule / npm 包变成 first-class skill。

## 6. TUI 中的 tool 渲染(`cli/cmd/tui/routes/session/index.tsx:1493-1780`)

每个 tool 都有专用 SolidJS 组件:`Bash / Read / Edit / Glob / Grep / WebFetch / GenericTool`。

**核心模式**:

- ToolPart 默认隐藏已完成的(用户开 "show details" 才显示)
- 长输出 ≥3 行折叠,显示前 3 行 + "…",点击展开
- bash 显示 exit code、timeout 元数据;bash 输出中 `outputPath` 路径可点击跳 read
- edit 工具直接渲染 unified diff,加 +/- 高亮
- task 工具显示 child session id 可跳过去看子会话
- 任何 tool 关联的权限请求会同时渲染一个 permission prompt 卡片(从 `sync.data.permission[sessionID]` 找 `tool.callID === part.callID`)

## 7. 错误语义

### 7.1 三种 error 类型(`permission/index.ts`)

```ts
class RejectedError extends Schema.TaggedErrorClass("PermissionRejectedError")
class DeniedError    extends Schema.TaggedErrorClass("PermissionDeniedError", {ruleset})
class CorrectedError extends Schema.TaggedErrorClass("PermissionCorrectedError", {feedback})
```

- Rejected = 用户 "no" 一次
- Denied = ruleset 写死的 deny
- Corrected = 用户 "no, do it like this instead",feedback 会拼回到模型

### 7.2 模型如何看到错误

`failToolCall(toolCallID, error)` → ToolPart.state.error = `errorMessage(error)`(字符串化),AI SDK 把它包成 `tool-result {isError:true, content:<error>}` 推回模型,模型自然下一轮根据错误调整。

### 7.3 自动修正

`llm.ts:339-348` 的 `experimental_repairToolCall`:**只修工具名大小写**(`"Read" → "read"`)。其他什么都不做。**没有参数级自动修正,没有工具级 retry**。

## 8. Plugin / 自定义 tool(`registry.ts:122-173`)

两条路:

(a) **`.opencode/tool/<name>.{ts,js}`**:命名导出 = 自动注册;`namespace_id` 为 tool name(`default` 用 namespace 本身)。

(b) **plugin 包注入**:`Plugin.list()` 返回插件,每个 plugin 可以在 `tool: { id: ToolDefinition }` 里挂工具。

`fromPlugin(...)` 把 `ToolDefinition` 适配成 `Tool.Def`,加同样的截断包装。

## 🔍 关键文件索引

- 抽象: `tool/tool.ts`
- 注册: `tool/registry.ts`
- 截断: `tool/truncate.ts` (`MAX_LINES=2000, MAX_BYTES=50KB`)
- bash: `tool/bash.ts` + tree-sitter wasm
- edit: `tool/edit.ts`
- read: `tool/read.ts`
- task: `tool/task.ts` + `session/prompt.ts:550-716`
- skill: `tool/skill.ts` + `skill/index.ts`
- ripgrep: `file/ripgrep.ts`
- 权限: `permission/index.ts`、`permission/evaluate.ts`

## 🧠 本节难点

1. **prompt cache 友好性**:动态 description(task/skill 的"可用列表")破坏 prefix cache。
2. **edit 的精确性 vs 鲁棒性**:精确字符串=可预测但脆弱,fuzzy/AST=灵活但难调试。
3. **bash 的"持久 shell"语义其实是骗人的**:每次调用是独立子进程(stdin: ignore),`cd` 在调用间不保留——但 LLM 经常以为可以累积状态。`.txt` 描述里专门强调过。
4. **截断 2000 行的硬编码**:对小模型够用,对长上下文模型(Gemini 2M)太保守。需要动态化。
5. **同步等待 permission**:UI 离线、用户睡觉的时候,工具就一直挂着;没有超时/降级。

## 🚀 可创新点

1. **AST-aware edit 工具**(基于 tree-sitter / ts-morph)——大幅提升大重构的命中率。
2. **dynamic description → 静态 + 附件**——把 subagent / skill 列表移到一个独立 system msg,保 prefix cache。
3. **可并行的 read-only tool 标记**——给 grep/glob/read/webfetch 标 `pure: true`,processor 据此并发。
4. **bash 的 PTY 模式**——可选 `interactive: true`,内部用 node-pty,能跑 vim/python REPL。
5. **tool 输出的"二级摘要"**——大输出走 small model 自动摘要后再回填,而不是简单截断。
6. **tool 链式调用的本地缓存**——同 session 内同 input 的 read/grep 结果直接命中本地缓存,省 token 也省时间。
7. **skill 包系统**——skill 之间可声明依赖,可带二进制资源,可锁版本。

## ❓ 遗留问题

- `apply_patch` 的 patch 格式细节(看具体例子才能判断是否值得保留)
- `truncate.ts` 的 cleanup 策略(7 天?)和文件路径如何让模型继续读(grep `outputPath` 时怎么处理)
- `tool/codesearch.ts` 的具体 Exa API 调用形状
- mcp tool 如何融进 ToolRegistry(`mcp-exa.ts` 看着是个特例)
