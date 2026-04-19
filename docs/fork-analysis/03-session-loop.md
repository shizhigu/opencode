# 03 · Session / Agent 主循环

本章追完一个用户消息从 HTTP 进来到 assistant 消息完成的所有代码路径,以及循环内的状态机、流式事件、中断/重试。**这是整个 opencode 最厚的一块代码**(`session/` 一个目录就 5500+ 行)。

## 1. Session 是什么

`Session.Info` 对象(`session/session.ts:49-81`):

```ts
{ id, slug, projectID, workspaceID?, directory,
  parentID?,           // ★ 子 session 指回父 session
  title, version,
  summary?,            // 压缩后的摘要 (additions/deletions/files/diffs)
  share?,              // 公开分享 URL
  revert?,             // 当前的 revert 状态 (回到某 messageID/partID)
  permission?,         // session 级覆盖的 ruleset
  time: { created, updated, compacting?, archived? }
}
```

特性:

- ID 用 `SessionID.descending(...)`,新 session 排在前面。
- `parentID` 让 session 形成树:subagent task 创建子 session,**用户可在 UI 看到嵌套链**。
- `time.compacting` 是 sentinel:正在压缩时不能写新消息。
- `revert` 持久化"我把状态回到这条消息"的事实,UI 就能渲染出"这一段已被回退"的灰显。

## 2. Message + Part 二级模型

`session/message-v2.ts` (1048 行)定义了所有部分类型:

```
Message   (壳:role/agent/model/cost/tokens/finish/error)
└─ Part   (原子单元)
   ├─ TextPart           assistant 输出/用户文本
   ├─ ReasoningPart      thinking 块 (Claude Opus reasoning)
   ├─ ToolPart           工具调用 (state: pending → running → completed/error)
   ├─ FilePart           图片/PDF/普通文件附件
   ├─ StepStartPart/StepFinishPart  ai SDK 的 step 边界
   ├─ SnapshotPart       一次 git snapshot 引用
   ├─ PatchPart          一段 diff
   ├─ SubtaskPart        task tool 调出的子 session
   ├─ CompactionPart     压缩点
   ├─ AgentPart          @mention 的 agent 引用
   └─ RetryPart          一次重试事件
```

> 🚀 **创新观察**: 把 reasoning、snapshot、patch、subtask、compaction 都建模为 first-class part,让 UI 渲染、回滚、回放都极其顺手。这是非常聪明的"event-sourced 视图"设计,我们 fork 应该保留并扩展(例如增加 `MemoryPart` 表示一次 long-term 记忆 recall)。

## 3. 完整的"用户消息→assistant 输出"链路

```
HTTP POST /session/{id}/message
   └─► server/routes/instance/session.ts (route handler)
        └─► SessionPrompt.prompt()                    [session/prompt.ts:1276]
             ├─ Sessions.get(sessionID)                 // 锁检查
             ├─ createUserMessage()
             │   └─ resolvePart() [prompt.ts:964-1228]
             │       ├─ 解析 @ mentions / 文件引用
             │       ├─ 同步执行 Read tool 拿文件
             │       └─ 返回 Message.User + Part[]
             ├─ Sessions.updateMessage(User)
             ├─ Sessions.updatePart(Part[])
             └─ if !noReply: loop(sessionID)
                  └─► SessionPrompt.runLoop()         [prompt.ts:1305-1533]
                       while (true) {                  // ★ step 主循环
                         status.set(busy)
                         msgs = filterCompacted(...)
                         (lastUser, lastAssistant, lastFinished, tasks) = scan(msgs)
                         if (lastAssistant 已完成 && 无未结 tool_calls) break
                         step++
                         if (task is subtask) → handleSubtask(); continue
                         if (task is compaction) → compaction.process(); continue
                         if (overflow) → 自动 compact
                         createAssistantMessage()
                         handle = SessionProcessor.create(asst)
                         result = handle.process(StreamInput)
                            ├─ resolveTools() [builtin + MCP + plugin + 结构化输出]
                            ├─ MessageV2.toModelMessages(msgs, model)
                            ├─ llm.stream(input)             // ai SDK streamText
                            └─ Stream.runDrain
                                 └─ handleEvent(event)       // ★ 事件处理器
                         if (result === "compact") compaction.create()
                         if (result === "stop") break
                       }
                       return lastAssistant(sessionID)
```

> 重要事实(`server/routes/instance/session.ts:876-889`):**HTTP prompt 的响应是单次 `stream.write(JSON.stringify(msg))` 写完整 Message,不是 token 级流**。前端的 token-by-token 渲染靠 Bus → 另一个 SSE/WS 通道(`/event`)推 `MessageV2.Event.PartDelta`。这是个解耦,但也是个性能/复杂度问题——见 §7。

## 4. SessionProcessor 的事件状态机

`session/processor.ts` (619 行)。每一个 ai SDK 流出的事件都被 `handleEvent` 翻译成一次 Part 写入 + Bus 发布:

| ai SDK event                             | Processor 行为                                                            |
| ---------------------------------------- | ------------------------------------------------------------------------- |
| `start`                                  | 切换 `SessionStatus = busy`                                               |
| `text-start` / `text-delta` / `text-end` | 维护 `ctx.currentText`, deltas 走 `updatePartDelta`                       |
| `reasoning-start/delta/end`              | 用 `reasoningMap` 多块并存(支持 Claude 多 reasoning 段)                   |
| `tool-input-start/delta/end`             | 创建 ToolPart(status=pending),累积 input                                  |
| `tool-call`                              | ToolPart→running;**触发 doom-loop 检测**(连续 3 次同名+同输入 → 询问用户) |
| `tool-result`                            | `completeToolCall(output)` → ToolPart→completed                           |
| `tool-error`                             | `failToolCall` → ToolPart→error                                           |
| `start-step`                             | `snapshot.track()` 在工具执行前打 git snapshot                            |
| `finish-step`                            | 累积 cost/tokens                                                          |
| `finish` / `error`                       | 收尾                                                                      |

整个 stream 的 wrapper(`processor.ts:555-588`):

```ts
yield *
  stream
    .pipe(
      Stream.tap(handleEvent),
      Stream.takeUntil(() => ctx.needsCompaction),
      Stream.runDrain,
    )
    .pipe(
      Effect.onInterrupt(() =>
        Effect.gen(function* () {
          aborted = true
          if (!ctx.assistantMessage.error) yield* halt(new DOMException("Aborted", "AbortError"))
        }),
      ),
      Effect.catchCauseIf(
        (c) => !Cause.hasInterruptsOnly(c),
        (c) => Effect.fail(Cause.squash(c)),
      ),
      Effect.retry(SessionRetry.policy({ parse, set: status.set })), // ★
      Effect.catch(halt),
      Effect.ensuring(cleanup()),
    )
```

`cleanup()` 是关键:在中断/超时/失败任意路径都会跑(`processor.ts:463-521`),处理:

1. 未结的快照
2. 未结的文本/reasoning Part 标完成
3. **等所有 tool call 250ms**(给短任务最后一次完成机会)
4. 未结的 tool call 标 `status=error, error="Tool execution aborted"`
5. assistantMessage.time.completed = now

## 5. 工具调用循环

- **模型层**:ai SDK 支持并行 tool call(同一个 step 多个 `tool-call` 事件)。
- **执行层**:**串行**。`processor.ts` 里 ToolPart 完成后通过 Deferred 同步,下一个才进入 running。原因:工具有副作用、需要因果序、edit 工具间相互依赖。
- **Doom-loop 防护**:连续 3 个 ToolPart 同 `tool` + 同 `JSON.stringify(input)` → 触发 `permission.ask("doom_loop", ...)` 暂停。

> 🧠 **难点**: 真正的并行工具(read 三个无关文件)被串行化了,会增加延迟。fork 机会:基于 tool 元数据(`pure: true / read-only`)做选择性并行。

## 6. 中断 / 取消 / 重试

### 6.1 中断

- API: `POST /:sessionID/abort` → `SessionPrompt.cancel(sid)` → `SessionRunState.cancel(sid)` → `Effect.interrupt`。
- AbortSignal 透传到 tool ctx(`bash.ts:496-518` 用 `Effect.raceAll([handle.exitCode, abort, timeout])`,abort 触发 → SIGTERM → 3 秒后 SIGKILL)。

### 6.2 重试 (`session/retry.ts`)

**只在 stream 整体失败时触发,工具内不重试**。

判定可重试(`retry.ts:54-104`):

- `ContextOverflowError` → 不重试,改走 compaction
- `APIError` 5xx 或 `isRetryable === true` → 重试
- 关键字匹配 `rate limit / too many requests / overloaded / exhausted / unavailable` → 重试
- `FreeUsageLimitError` → 不重试,显示升级提示

退避(`retry.ts:21-52`):

- 优先用 `Retry-After` / `retry-after-ms` 头
- 否则指数 `2000 * 2^(attempt-1)`,无头时 cap 30s

每次重试发布 `status.set({type:"retry", attempt, message, next})`,UI 显示倒计时。

### 6.3 Reasoning(thinking)

独立 `reasoningMap[id]`:Claude Opus 一次 step 可以发多块 reasoning,每块独立累积。`reasoning-end` 时 `text` 可能被替换为最终 text(provider 把流式 redacted 成完整版本)。

## 7. 一次性 JSON 响应 vs 流

`SessionRoutes.prompt` 把整条 Message 等 runLoop 完成后才 `stream.write(JSON.stringify(msg))`。**对客户端来说这就是阻塞 HTTP**。token 级渲染依赖客户端**同时**订阅 `Bus.publish` 转发的 SSE/WS 流(`MessageV2.Event.PartDelta`、`MessageV2.Event.PartUpdated`)。

> 🚀 **创新点(高 ROI)**: 把 prompt 端点从一次性 JSON 改成 NDJSON / SSE 增量流,server-side push 直接走 stream,前端就不需要 dual channel + ID 关联。也方便对接非 opencode-tui 的标准 SSE 客户端。

## 8. v1 vs v2 (`src/v2/`)

`src/v2/session.ts` 目前是**未实现的 Service 骨架**:

```ts
const create = Effect.fn("Session.create")(function*(_input) { throw new Error("Not implemented") })
const prompt = Effect.fn("Session.prompt")(function*(_input) { throw new Error("Not implemented") })
const fromID = ... 走 v1 兼容
```

但 `src/v2/session-entry-stepper.ts` 是真东西:

- `SessionEntry.Entry` = 持久化的事件单元(User/Assistant/Synthetic/Compaction)
- `stepWith(adapter, event)` = **从事件流增量重建 assistant 状态**(纯 immer 的 produce,无副作用)
- 已支持的事件:`prompt / synthetic / step.started / step.ended / text.* / tool.input.* / tool.called / tool.success / tool.error / reasoning.* / retried / compacted`

显然 v2 的设计意图是**event-sourcing 化**:从"DB 是权威 + Bus 是事件"切换为"事件流是权威 + 任何状态(包括 DB 行)都是事件投影"。

> 🚀 **创新方向**:可以直接接管这条演进。把 v2 的 stepper 完整跑通,就拥有了**时光机式的 session 回放、跨设备 sync、collaborative editing 的基础**。

## 9. 与多 agent 的接缝

`runLoop` 里的 task 系统(`prompt.ts:550-716` 的 `executeTask`):

- 每个 subagent 任务被打成 `SubtaskPart`,主循环看到就 dispatch 出去。
- subagent 自己用一个**独立的子 session**(parentID = 主 session ID)。
- subagent 默认被禁 `task` 和 `todowrite`(防递归 + 防分歧 todo)。
- 完成后用 `task_id: <子sid>\n<task_result>...</task_result>` 包装结果回填给主 agent,然后主 session 自动追加一条 synthetic user "Summarize the task tool output above and continue with your task."

详细见 [05-multi-agent-harness.md](./05-multi-agent-harness.md)。

## 🔍 关键文件索引

| 文件                            | 作用                                  |
| ------------------------------- | ------------------------------------- |
| `session/prompt.ts:1276-1294`   | `prompt()` 入口                       |
| `session/prompt.ts:1305-1533`   | `runLoop()` 主循环                    |
| `session/prompt.ts:550-716`     | `executeTask()` subagent 调度         |
| `session/processor.ts:216-461`  | `handleEvent()` 事件状态机            |
| `session/processor.ts:463-521`  | `cleanup()`                           |
| `session/processor.ts:555-588`  | stream + retry + cleanup pipeline     |
| `session/llm.ts:72-465`         | ai SDK streamText 集成、provider 适配 |
| `session/retry.ts`              | 重试策略                              |
| `session/run-state.ts:76-84`    | cancel 实现                           |
| `session/message-v2.ts:357-450` | Message/Part 类型完整定义             |
| `session/compaction.ts:137-364` | 自动压缩                              |
| `v2/session-entry-stepper.ts`   | event-sourced 状态重建                |

## 🧠 本节难点

1. **流式与原子写的张力**:每个 delta 都要落 SQLite,频率极高。靠 `updatePartDelta` 批量化和 InstanceState 缓存。
2. **中断时的"善后"**:cleanup 要在任意失败路径都跑且不能再次失败,Effect 的 `ensuring` 帮了大忙;手写实现极易漏。
3. **Doom-loop 检测**:看似简单(同 input + 同 tool 三次)但放错位置就误伤合理的 retry。
4. **subagent 同步等待**:subagent 完成前主 session 完全阻塞,长任务会卡死会话。
5. **provider 差异在 retryable 判定里集中爆发**:Anthropic 用 `Overloaded`,OpenAI 用 `429 + retry-after`,Bedrock 用 5xx,GitLab Workflow 走 WS approval,LiteLLM proxy 要塞 noop tool,**全部混在一个 `retryable()` 函数里**。

## 🚀 可创新点

1. **HTTP 端点 NDJSON 流式化**(§7)——单点改造,收益大。
2. **v2 event-sourcing 跑通**(§8)——为时光机/多客户端协作打基础。
3. **subagent 异步化**——subagent 完成回调用 SyntheticPart 注入,而不是阻塞主循环。可以一个主 session 同时跑 N 个 subagent。
4. **可并行的 read-only tool**——给 Tool.Def 加 `parallelizable` 元数据,processor 检测后并发执行。
5. **重试策略可插拔**——把 `retryable()` 的 provider 分支抽成 strategy plugin,新 provider 加一个文件就行。
6. **Memory 注入点**——在 `runLoop` 准备 messages 之前插入 "memory.recall" hook,把跨 session 检索结果作为 system msg 注入。
7. **Step 概念暴露给用户**——目前 step 只是内部计数,UI 上看不到。把 "step k of n" 显式渲染对学习/调试/分享非常有用。

## ❓ 遗留问题(下一轮 loop)

- `compaction.process()` 的内部 prompt 模板细节(`session/prompt/compaction.txt`)。
- `MessageV2.toModelMessages` 里如何把 ToolPart/SnapshotPart/SubtaskPart 转回 ai SDK 接受的 ModelMessage——会决定 fork 时新 Part 类型如何无缝接入。
- Snapshot 与 revert 的 git 实现细节(下一章 storage 处理)。
- WS / event channel 的协议(下一章 server 处理)。
