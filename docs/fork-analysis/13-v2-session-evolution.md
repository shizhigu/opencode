# 13 · v2 / session-event / event-sourcing 演进

`src/v2/` 是 opencode 内部正在做的"下一代 session 模型":把当前的"DB 是真理 + Bus 是事件"翻成"事件是真理 + 一切状态都是事件投影"。本章拆它的进度、能解锁什么能力、和 fork 的关系。

## 1. 现状盘点

| 文件                          | 行数 | 完成度                                                                                  |
| ----------------------------- | ---- | --------------------------------------------------------------------------------------- |
| `v2/session-event.ts`         | 458  | ✅ 完整事件类型 + Schema 校验                                                           |
| `v2/session-entry.ts`         | 219  | ✅ 完整数据模型(User/Synthetic/Assistant/Compaction)                                    |
| `v2/session-entry-stepper.ts` | 261  | ✅ 纯 immer 状态机(memory adapter)                                                      |
| `v2/session.ts`               | 69   | ⚠️ Service stub,`create()`/`prompt()` 都 throw "Not implemented",仅 `fromID` 走 v1 桥接 |

数据库侧:

- `SessionEntryTable`(已经在 v1 schema 里)等着接收 entries
- `EventTable` + `event_sequence`(`sync/`)是基础事件存储

整体完成度估计 **30%**:核心数据/状态机已就位,但 Service 层(写入/读取/驱动 LLM 流)还没实现。

## 2. SessionEvent 全集(`v2/session-event.ts`)

事件总数 ~22 种:

```
Prompt                    用户发了一条消息
Synthetic                 系统注入(如 task tool 完成后的"summarize and continue")
Step.Started              一个 LLM 调用开始
Step.Ended (cost,tokens)  LLM 调用结束
Text.Started/Delta/Ended  文本流
Reasoning.Started/Delta/Ended   推理流(Claude thinking)
Tool.Input.Started/Delta/Ended  工具参数流(LLM 渐进生成参数)
Tool.Called               工具开始执行
Tool.Success              工具成功
Tool.Error                工具失败
Retried                   一次重试
Compacted                 一次压缩完成
```

每个事件都带 `id`(SessionEvent.ID)、`type`、`timestamp` (DateTime.Utc)、`metadata?`。

## 3. SessionEntry(投影后的数据)

`v2/session-entry.ts` 的 4 类:

```ts
User { id, type:"user", text, files?, agents?, time:{created} }
Synthetic { id, type:"synthetic", text, time:{created} }
Assistant {
  id, type:"assistant",
  content: AssistantContent[],
  retries?: AssistantRetry[],
  cost?, tokens?, error?,
  time:{created, completed?}
}
Compaction {
  id, type:"compaction",
  auto: boolean,
  overflow?: boolean,
  time:{created}
}

AssistantContent =
  | AssistantText      { type:"text",      text }
  | AssistantReasoning { type:"reasoning", text }
  | AssistantTool {
      type:"tool", callID, name,
      state: Pending | Running | Completed | Error,
      time:{created, ran?, completed?, pruned?}
    }
```

注意:这是**v1 message-v2.ts 那一堆 Part 类型的简化版**——v2 把 SnapshotPart/PatchPart/SubtaskPart/AgentPart 等都从 entry 里去掉了,可能是想让"Entry 是 LLM 视角",其他元数据(snapshot/patch)走另一套表。

## 4. stepWith:从事件流重建 Entry 列表

`v2/session-entry-stepper.ts:48-253`:**纯函数 reducer**,不依赖 IO,只依赖 immer 的 produce。

```ts
type MemoryState = { entries: Entry[], pending: Entry[] }

interface Adapter<R> {
  getCurrentAssistant(): Assistant | undefined
  updateAssistant(a: Assistant): void
  appendEntry(e: Entry): void
  appendPending(e: Entry): void
  finish(): R
}

function memory(state: MemoryState): Adapter<MemoryState> {
  // findLastIndex assistant where !time.completed
  // updateAssistant 替换那一项
  // appendEntry push
  // appendPending push到 pending(主 step 进行中收到 prompt 时排队)
}

function stepWith(adapter, event):
  match event:
    "prompt":
      entry = User.fromEvent(event)
      currentAssistant ? appendPending(entry) : appendEntry(entry)
    "synthetic":
      appendEntry(Synthetic.fromEvent(event))
    "step.started":
      currentAssistant && updateAssistant({...currentAssistant, time:{completed: now}})
      appendEntry(Assistant.fromEvent(event))
    "step.ended":
      updateAssistant({...currentAssistant, time:{completed}, cost, tokens})
    "text.started":
      updateAssistant(produce(c, draft => draft.content.push({type:"text", text:""})))
    "text.delta":
      updateAssistant(produce(c, draft => latestText(draft).text += event.delta))
    "text.ended": noop
    "tool.input.started": push pending tool to content
    "tool.input.delta":   accumulate input string
    "tool.called":        state = {status:"running", input}
    "tool.success":       state = {status:"completed", input, output, title, metadata, attachments}
    "tool.error":         state = {status:"error", input, error, metadata}
    "reasoning.*":        类似 text.* 但操作 reasoning content
    "retried":            currentAssistant.retries.push(...)
    "compacted":          appendEntry(Compaction.fromEvent(event))
```

**含义**:同一组 events,不管你是从 SQLite 一次性读出来,还是 SSE 实时推送过来,跑一遍 stepWith 都得到**完全相同的状态**——这是 event sourcing 的标准范式。

## 5. v2 vs v1 的关系

| 维度         | v1                  | v2(目标)                   |
| ------------ | ------------------- | -------------------------- |
| 真理         | DB 行               | EventTable + projection    |
| 写入         | 直接 update SQL     | append-only event          |
| 重水         | SQL query           | replayAll(events)          |
| 时间旅行     | 不支持              | 支持(replay 到任意 seq)    |
| 实时同步     | Bus event(同一进程) | 任意客户端订阅 events 重建 |
| 多客户端协作 | 难(需要 fence)      | 自然(都消费同一事件流)     |

当前实现:**v1 是主体,v2 是 schema/状态机就位但 Service 层未通**。预期的迁移路径:

1. SessionPrompt.runLoop 里**写**:同时写 v1 表 + 发 SessionEvent.run(...)
2. SessionPrompt 的**读**侧:可选切到从 SessionEntryTable replay
3. UI 侧:通过 SyncEvent SSE 直接订阅,本地 stepWith 即得最新状态
4. v1 SQL 表逐渐变成**缓存视图**(可由 events 全重建)
5. 最后 v1 业务接口删除,Service 完全 v2

## 6. event sourcing 解锁的能力

1. **时间旅行**:UI 上拖 slider,session 回到某个时刻状态(只需 replay 到那个 seq)
2. **collaborative editing**:多个客户端同时连同一 session,各自 stepWith 维护本地状态;有冲突时按 server seq 仲裁
3. **历史精准 diff**:任意两个时间点的状态 diff 可计算(就是两个状态结构 diff)
4. **离线 + 同步**:客户端缓存 last seen seq,断线重连只 fetch delta events
5. **审计 / 重新执行**:所有 LLM 调用、工具执行、用户输入都可重放,debug 一个怪象只需"replay 到这条 event 之前 + step 一次"
6. **session 分叉**:在任意 seq fork → 新 sessionID + 复制前缀 events,然后独立演化
7. **服务器无状态化**:server 重启后从 EventTable 重建 InstanceState
8. **跨 session 知识抽取**:对所有项目的所有 session events 跑 ETL → 生成 user/team profile

## 7. 当前 v2 的 Service stub

```ts
// v2/session.ts:38-61
const create = Effect.fn("Session.create")(function* (_input) {
  throw new Error("Not implemented")
})

const prompt = Effect.fn("Session.prompt")(function* (_input) {
  throw new Error("Not implemented")
})

const fromID = Effect.fn("Session.fromID")(function* (id) {
  const match = yield* session.get(id) // ← 还是走 v1
  return fromV1(match) // ← 用 fromV1 转换器
})
```

也就是 v2 现在只能**从 v1 拿 session 然后投影成 v2 形状**——纯只读,且 **stepWith 还没接进 fromID**。

## 8. 与 sync/ 的关系

`sync/index.ts` 的 `SyncEvent`(见 10 章 §5)其实就是 v2 的事件载体:

```
SessionEvent.Event(纯类型) → SyncEvent.run(...)(写 EventTable + Bus + GlobalBus)
                          → projector(写 SQL 缓存视图)
```

只要 v2 Service 把 `prompt()` 实现成"调 ai SDK + 把每个 ai SDK event 翻译成 SessionEvent + SyncEvent.run()",剩下的:

- SQL 表自动同步(projector)
- Bus 自动 fan-out
- TUI 客户端通过 SSE 拿 event,本地 stepWith,自然得最新状态

**v2 的真正落地复杂度,集中在"runLoop 重写"这一步**。

## 🔍 关键文件索引

| 文件                                          | 行数 | 作用                                     |
| --------------------------------------------- | ---- | ---------------------------------------- |
| `v2/session.ts`                               | 69   | Service stub                             |
| `v2/session-entry.ts`                         | 219  | Entry 数据模型 + fromEvent 工厂          |
| `v2/session-entry-stepper.ts`                 | 261  | 纯 reducer + memory adapter              |
| `v2/session-event.ts`                         | 458  | 事件 union 完整定义 + Match              |
| `session/session.sql.ts` 中 SessionEntryTable | —    | DB 表已 ready                            |
| `sync/index.ts`                               | 278  | SyncEvent.define / run / replay 基础设施 |

## 🧠 本节难点

1. **重做 runLoop 是核弹改动**:`session/prompt.ts:1305-1533` 的 runLoop 接 v1 太深,改动会牵连 retry / compaction / task / shell / command。
2. **v1 与 v2 双写期的一致性**:迁移期 v1 表和 EventTable 都写,如果一个失败必须回滚另一个。
3. **大 session 的 replay 性能**:几千个 event 的 stepWith 是 O(n),需要快照(snapshot of state at seq N)避免每次重建从 0 开始。
4. **schema 演进**:event 类型一旦发布就不能改,必须靠 `convertEvent` hook 做 v→v+1 升级(`sync/index.ts` 已有占位)。
5. **adapter 多种实现**:目前只有 memory adapter,真正落地需要 `dbAdapter`(写 SQL 表)、`busAdapter`(发 Bus)、`compositeAdapter`(同时跑多个)。
6. **collab 的冲突解决**:event 是按 aggregate(session)排序的,但 fork 出来的 child session 怎么和父 session 状态关联?

## 🚀 可创新点(v2 是 fork 的最大杠杆)

1. **直接接管 v2 落地,做完整版**:这是项目本身正在做的事,**贡献价值最高 + 学习收益最大**。
2. **加入 snapshot-of-state**:每 100 events 落一份压缩状态,replay 从最近 snapshot 开始。
3. **collaborative editing CRDT**:用 Y.js / Automerge,多个客户端无中心同步。
4. **time-travel UI**:TUI/Web 加 slider,实时 replay 到任意时刻。
5. **event 分布式**:把 EventTable 后端换 SQLite-VSS / Postgres / Tigris,支持团队级 session 共享。
6. **plugin 订阅 events**:让 plugin 用 SyncEvent.subscribe 写自己的 projector(典型用例:把所有 tool error 写到 monitoring 系统)。
7. **event-driven extension**:让 mcp / lsp / format / vcs 等服务都能 emit 自己的 event,统一存在 EventTable,变成"项目活动 feed"。
8. **session 浮动版本**:event seq 当 vector clock,支持"分叉 + merge"两个 session 的探索分支。
9. **public event API**:把 SyncEvent 暴露成 API,让外部工具(IDE 插件、CI 流水线)能 push events 进来,例如"PR 通过了就 inject 一条 synthetic"。
10. **基于 events 的 Project Activity Insights**:跑 ETL 出"这周修了多少 bug、哪个 agent 最常用、平均 step 数..."。

## 与 fork roadmap 的关系

如果把 fork 简化成一句话:**完成 v2 + 在它之上做 memory / multi-agent 创新**。理由:

- v2 是"基建":没它,memory(检索历史)和 multi-agent(并行 agent 同步)都很别扭。
- 完成 v2 = 真正读懂 opencode 全部核心 = 你拿出去贡献顶级项目的"门票"。
- 完成 v2 之后,memory/multi-agent 创新只需在事件流上加 hook,不动主循环。

## ❓ 遗留问题

- `SessionEntry.fromEvent` 各种 factory 的细节(从 SessionEvent → Entry 的字段映射)
- v1 → v2 fromV1 转换器对 reasoning / snapshot / patch 这些 v2 没有的概念怎么处理(丢弃?另存?)
- v2 是否打算原生支持 multi-agent(SubtaskPart 在 v2 entry 里没有了)
- SessionEntryTable 现在有真实数据吗?(可能是空的,等 Service 上线)
