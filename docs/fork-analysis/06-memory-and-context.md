# 06 · Memory / Context / 压缩

opencode 的 memory 系统**仅 session 内**:有自动压缩、上下文文件加载、tool 输出截断,但**没有跨 session 的长期记忆、没有向量检索、没有项目知识库的 lazy 注入**。这是我们 fork 后最容易做出差异化的地方之一。

## 1. 上下文窗口管理

### 1.1 Token 上限来源

`provider/models.ts:45-69`:从 https://models.dev/api.json 拉每个模型的元数据,缓存 5 分钟 TTL。schema:

```ts
limit: { context: number, input?: number, output: number }
```

### 1.2 溢出判定 (`session/overflow.ts:8-22`)

```
COMPACTION_BUFFER = 20_000 (token)
usable = limit.context - reserved - maxOutputTokens
isOverflow = (sessionTokens >= usable)
```

可配置(`config.compaction`):

- `auto: true` 默认开
- `reserved: min(20_000, maxOutput)`
- `prune: true` 压缩后是否清旧 tool 输出

## 2. 自动压缩(`session/compaction.ts:137-364`)

触发点:`runLoop` 在每次准备 LLM 调用之前判 `isOverflow(tokens, model)`,真就跑 compaction。

实现是**调用专用 `compaction` agent**(就是上一章列的 hidden primary agent),用 `compaction.txt` 模板:

```
## Goal
## Instructions
## Discoveries
## Accomplished
## Relevant files / directories
```

返回的总结被存为 `Session.summary`(additions/deletions/files/diffs)+ 一个 `CompactionPart` 写入消息流。**老的 ToolPart 被 mark `state.time.compacted = Date.now()`**(`compaction.ts:129`),`MessageV2.toModelMessages` 把它替换成 `[Old tool result cleared]`。

如果压缩后还是溢出 → **重放最初的 user prompt**(`compaction.ts:280`);再溢出 → 删掉 media → 再溢出 → 直接 `return "stop"` 中断 session。

> 🧠 **难点**:压缩 = "找 LLM 写一段总结",可能丢关键信息。Claude Code 走的是 manual `/compact [hint]`,opencode 是自动 + agent prompt 控制。两种都没解决"压缩后回溯到旧轮次怎么办"。

## 3. Tool 输出截断(`tool/truncate.ts`)

- `MAX_LINES = 2000`,`MAX_BYTES = 50KB`
- 超出 → 写到 `${TRUNCATION_DIR}/tool_<ID>.txt`,内存只留 head/tail preview
- 输出附 hint:"Use Grep with offset/limit" / "Use Task tool to subdivide work"
- **保留 7 天**,每小时自动清理
- 全局 ruleset 默认把 truncation dir 加到 `external_directory: allow`,这样模型接着读 `tool_<ID>.txt` 不会被权限挡住

## 4. 历史持久化与重水(rehydration)

### 4.1 Schema(`session/session.sql.ts`)

| 表             | 主要字段                                                                                 |
| -------------- | ---------------------------------------------------------------------------------------- |
| `SessionTable` | id, slug, project*id, parent_id, title, summary*_, share*url, revert, permission, time*_ |
| `MessageTable` | id, session_id, role, agent, model, time_created, ...                                    |
| `PartTable`    | id, message_id, session_id, type, ...(每种 part 一组字段)                                |
| `TodoTable`    | session_id 关联的 todos                                                                  |

(详见 10-storage-snapshot.md)

### 4.2 重水流程

打开旧 session → `Session.get(sid)` → `MessageV2.page(sid, limit=50)` → `MessageV2.filterCompacted()` 干掉旧的 tool 内容 → `toModelMessagesEffect()` 转回 ai SDK 的 ModelMessage(把 attachments 转 base64,把 SnapshotPart/PatchPart drop 掉,把超长 ToolPart output 自动截断)。

**关键事实**:**被压缩过的 tool output 是物理删除给 LLM 的视图**(`[Old tool result cleared]`),但 SQLite 里那一行还在。Snapshot/revert 系统利用这一点回溯到压缩前。

## 5. AGENTS.md / CLAUDE.md / instructions 加载

`session/instruction.ts:17-200`,搜索顺序(每条独立处理,不是 first-match-wins,**全部加载并合并**):

1. **项目级**(若 `!OPENCODE_DISABLE_PROJECT_CONFIG`):`<repo>/**/AGENTS.md` 递归找,**遇第一个就停**(否则一个 monorepo 会读爆)
2. **`OPENCODE_CONFIG_DIR` 全局**:`$DIR/AGENTS.md`
3. **用户级**:`~/.opencode/AGENTS.md`
4. **Claude Code 用户**(若 `!OPENCODE_DISABLE_CLAUDE_CODE_PROMPT`):`~/.claude/CLAUDE.md`
5. **`config.instructions`** 自定义 URL/路径

每次 assistant message 之前都跑一遍(`prompt.ts:1476` 附近 `sys.system(agent)` 调用),拼到 system messages。

**去重**:`instruction.ts:74-81` 在 part metadata 里记录"这条 system msg 已经塞过 file X"以防重复(典型场景:同一个 session 多轮,AGENTS.md 不变就不再重发)。

**智能附挂**:`instruction.ts:186-200` 当 read 工具读到一个文件时,会自动找它所在目录及上层目录有没有 AGENTS.md / CLAUDE.md,有就一起塞进 context(因为这个文件可能携带"在该目录工作的人需要知道的"约束)。

## 6. 配置层级合并

`config/index.ts` 里(`src/config/`)是个三层 merge:

1. `Global.Path.config`(典型 `~/.opencode/`)— 全局
2. `<repo>/.opencode/`(可递归向上,monorepo 友好)— 项目级
3. `OPENCODE_CONFIG_DIR`(若设)— 临时覆盖

agent 发现:每一层都跑 `Glob.scanSync("{agent,agents}/**/*.md", ...)`,合并后再叠 `opencode.json` 的 `agent` 字段。

## 7. Session 树与跨 session

- `parent_id` FK 形成 session 树。
- `x-parent-session-id` 头(`llm.ts:379`)发给 provider,让某些 provider 做 session 关联(主要给 opencode zen 用)。
- **没有自动跨 session 检索**。重新打开 IDE,旧 session 全在但**主动想"上次我们做的 X 的代码在哪"必须自己翻 sidebar**。

## 8. 缺失的能力(= 我们的机会)

opencode **完全没有**:

1. **向量检索 / RAG**:任何 semantic search across project history。
2. **跨 session 知识沉淀**:session A 学到的"这个 api 必须用 token X 调"在 session B 完全失效。
3. **glossary 注入**:`.opencode/glossary/` 目录下的文件**完全没被代码使用**(只是占位)。
4. **持久化 tool 输出索引**:压缩后丢了就丢了,没有"几天后重新检索"。
5. **企业/团队记忆**:多人协作时,A 的 session 不会沉淀到 B 能复用。
6. **agent profile 长期记忆**:agent 不会"记住"用户偏好(目前完全靠 AGENTS.md 手写)。

## 9. 完整 context flow(从用户 → LLM)

```
runLoop step:
   ├─ filterCompactedEffect(sid)        # 把已 compacted 的 tool 输出灰
   ├─ isOverflow(tokens) → maybe compact
   ├─ 注入 plan reminder / follow-up reminder
   ├─ 并行加载 system context:
   │     env  = sys.environment(model)
   │     skills = sys.skills(agent)        # ← 当前是个 stub
   │     instr = instruction.system()      # ← AGENTS.md / CLAUDE.md
   ├─ msgs = toModelMessagesEffect(...)
   ├─ tools = registry.tools({provider,model,agent})  # 权限/兼容性过滤
   └─ llm.stream({ system:[env,skills,instr], messages, tools, model, agent, ... })
```

## 🔍 关键文件索引

| 文件                            | 作用                                               |
| ------------------------------- | -------------------------------------------------- |
| `session/overflow.ts`           | `isOverflow()`                                     |
| `session/compaction.ts:137-364` | 自动压缩                                           |
| `session/instruction.ts:17-200` | AGENTS.md / CLAUDE.md / instructions               |
| `session/system.ts`             | environment + skills + provider base prompt        |
| `session/message-v2.ts:579-939` | `toModelMessagesEffect`、`page`、`filterCompacted` |
| `tool/truncate.ts`              | tool 输出截断                                      |
| `provider/models.ts:45-69`      | context limit 元数据                               |
| `agent/prompt/compaction.txt`   | 压缩 prompt 模板                                   |
| `agent/prompt/summary.txt`      | 总结 prompt 模板                                   |
| `skill/index.ts`                | skill 发现                                         |

## 🧠 本节难点

1. **压缩的精度-召回 tradeoff**:总结写得越短越省 token,但越容易丢"那个奇葩 bug 的复现步骤"。Claude Code 让用户自己写 hint,opencode 是 silent。
2. **多模态 token 不可直接计数**:图片/PDF 用 vision token,不同 provider 算法不同;`isOverflow` 用的简单加法不一定准。
3. **AGENTS.md 内容污染**:每一轮都重新塞同一份,如果用户 AGENTS.md 写了几千行,白白吃 prompt cache 也吃首 token。
4. **tool 输出截断在长上下文模型下浪费**:Gemini 2M 完全没必要 50KB 截断,但目前是硬编码。

## 🚀 可创新点(这是 fork 主战场)

按 ROI 排序:

1. **跨 session 项目记忆(Memory layer)**
   - 类比 Claude Code 的 `~/.claude/projects/<hash>/memory/MEMORY.md`(就是我们这个 session 用的!)
   - **数据模型**:`memory_entry { type: user|feedback|project|reference, content, created, project_id }`
   - **写**:LLM 主动调 `memory.save({type, content})`;或后端在 session 结束时自动总结成 entries
   - **读**:每次 system prompt 装配时自动 inject 一个 `MEMORY.md` 投影
   - **删/更新**:用户 `/memory` slash command 编辑

2. **embedding-based 跨 session 检索**
   - 给所有 message text + tool output 建 embedding(本地 onnx model 或 server 端)
   - 模型可调 `recall({query})` tool 拿历史片段
   - 对接现成方案:`@xenova/transformers` 跑本地 minilm-L6,SQLite 用 sqlite-vec 扩展

3. **glossary 真·激活**
   - `.opencode/glossary/{lang}.md` 当前完全没用
   - 加一个 `glossary` 服务:扫文件 → 当文档里出现 term 时自动展开 inline
   - 或者更聪明:LLM 输出包含 unknown term 时反向问 glossary

4. **"tool 输出深度档案"**
   - 压缩后旧 tool output 不删,存 SQLite full-text index(SQLite FTS5 内置)
   - 模型可调 `archive.search({query, sessionID?})` 把旧轮次的 grep 结果翻出来
   - UI 里允许 "expand archived part" 看老内容

5. **agent profile / 用户偏好长期记忆**
   - 一个独立的 `~/.opencode/profile.md`,记录 "用户偏好 vitest, 不喜欢 mock, prefer 早 return"
   - 自动从历次 feedback 提炼
   - 不污染 AGENTS.md(那是项目级)

6. **context budgeting 可视化 + 手动控制**
   - TUI 加一个"context bar":显示 system / instructions / messages / 剩余 各占多少 token
   - 让用户可以"一键剔除最老 N 轮"或"标记某条消息 sticky 永不压缩"

7. **provider-aware context window**
   - 让 reserved buffer 和 truncation 上限随 model.context 动态(2M token 模型可以 300KB tool output)
   - 给长上下文模型放宽 read 的 limit 默认值

8. **Memory hooks for plugins**
   - 开放 `memory.recall.before / memory.recall.after` plugin hook
   - 用户可以接 OpenAI Embeddings、Pinecone、Weaviate 等

## ❓ 遗留问题

- `compaction.txt` 全文模板细节
- `MessageV2.toModelMessagesEffect` 把 SnapshotPart/SubtaskPart/AgentPart 怎么转成 ModelMessage
- `instruction.ts` 里的 file claim 具体如何防止 AGENTS.md 重复塞(影响 prompt cache)
- 当前是否有把 system msg 和 messages 用 `experimental_providerMetadata` 标记 cache_control(Anthropic 缓存)
- skill 在 system prompt 里到底注入了什么(看着是 `Skill.fmt(list)`,但怎么和 skill tool 协调)
