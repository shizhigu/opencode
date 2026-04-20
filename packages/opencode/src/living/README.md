# Living Spec — `src/living/`

> Continuous + Speculative Agent System for opencode.
> 详细设计 doc:`docs/fork-design/00-design-living-spec.md`

## 一句话

把 "并行 fork N 条 speculation branch + verifier(typecheck/test)自动选优 + PR diff" 这套机制
做成 **agent 触手可及的 `speculate` / `living_accept` 工具**:对 ambiguous task(性能优化、重构、
多解 bug fix)agent 自己决定调一下 `speculate`,系统并行跑 N 个子 session、verifier 选 winner、
让用户在 chat 里直接 review 并 commit 到独立 git branch(worktree 不被污染)。

同时保留 rule-driven 后台模式(`.opencode/living/*.md` + file watcher),做 always-on 监听场景。

## 启用

`speculate` / `living_accept` 工具默认 ON,无需 flag。

后台 rule-driven 模式仍受 flag 保护:

```bash
export OPENCODE_EXPERIMENTAL_LIVING=1
# 或者:export OPENCODE_EXPERIMENTAL=1
```

## 用法 A:工具调用(推荐 — 在 TUI 里跟 agent 对话)

```
You: 优化一下 src/parse/big.ts 的 parseInput,现在 N² 太慢
Agent: I'll try a few approaches in parallel and pick the verified winner.
        [calls speculate(task="optimize parseInput in src/parse/big.ts ...", n=2, files=["src/parse/big.ts"])]
        Tried 2 approaches, 1 passed verification. Winner: br_xyz...
        Diff (12 lines):
        ...

        Want me to commit this to a branch you can cherry-pick? (y/n)
You: y
Agent: [calls living_accept(suggestion_id="sug_...")]
       Committed to living/parse-abc123 (commit deadbeef).
       Run `git cherry-pick deadbeef` to bring it in.
```

不需要写 rule、不需要 file watcher、worktree 不被动。

## 用法 B:rule-driven 后台模式(可选 — always-on 监听场景)

### 写一条 rule

`<repo>/.opencode/living/optimize-todo.md`:

```markdown
---
match:
  fileGlob: "**/*.{ts,tsx}"
  contentIncludes: "TODO: optimize"
agent: build
speculation: 3
timeoutMs: 90000
debounceMs: 3000
verifiers:
  - name: typecheck
    command: ["bun", "run", "typecheck"]
    required: true
  - name: test
    command: ["bun", "test", "--bail"]
    required: true
---

You are a background optimization agent triggered by a TODO marker.

The user just edited: `{{file}}`
Matched line: {{matchedLine}}

Rewrite for performance. Keep public API. Verify edits compile.
```

| frontmatter 字段        | 必填     | 默认                          |
| ----------------------- | -------- | ----------------------------- |
| `match.fileGlob`        | ✅       | —                             |
| `match.contentIncludes` | ❌       | undefined                     |
| `agent`                 | ✅       | —                             |
| `speculation`           | ❌(1..8) | 1                             |
| `timeoutMs`             | ❌       | 90000                         |
| `debounceMs`            | ❌       | 2000                          |
| `verifiers[]`           | ❌       | typecheck + test 默认 preset  |
| `verifiers[].required`  | ❌       | 没标 required 时全部 required |

body 是 prompt 模板,支持 `{{file}}` 和 `{{matchedLine}}` 占位符。

### CLI(rule-driven 模式专用)

```bash
opencode living rules               # 列出已发现的 rule
opencode living trigger <file>      # 手动触发一次 file change(走 rule 匹配)
opencode living run <rule> <file>   # 跳过 rule 匹配,直接跑某个 rule(demo 友好)
opencode living watch               # 起 file watcher,自动触发(Ctrl+C 停)

opencode living suggest list        # 看 pending suggestion
opencode living suggest show <id>   # 看完整 diff
opencode living suggest accept <id> # 把 diff 写到 worktree(用 git apply)
opencode living suggest reject <id> --feedback "原因"
```

> 这套 CLI 主要面向 demo / 调试 / 后台 daemon 场景。
> 日常使用建议直接在 TUI 里让 agent 调 `speculate` 工具。

## 端到端 Demo

```bash
./script/living-demo.sh   # 自包含,跑一次看完整流程
```

## 模块划分

```
schema.ts         IDs(TaskID / BranchID / SuggestionID / RuleName)
event.ts          Bus event 定义(TaskSpawned / BranchStarted/Completed
                                 / SuggestionReady/Responded / TaskFinished)
rule.ts           frontmatter 解析、glob+content 匹配、template 渲染(纯函数)
loader.ts         扫 .opencode/living/*.md → Rule[]
arbiter.ts        纯函数评分 + winner 选取(metric 排序 / required verifier)
verifier.ts       Service:VerifierSpec[] → 串行 fast-fail
watcher.ts        Service:订阅 FileWatcher → 匹配 rule → emit TaskSpawned
pool.ts           Service:concurrency-bounded queue,接 TaskSpawned 调度 runner
spec.ts           Service:speculative N-branch executor。两个入口:
                    - speculate(input):tool/agent 直接调,inline 参数,同步返回 winner diff
                    - run(task):rule-driven,LivingPool 调度
                  SessionPrompt.layer 启动时通过 setPromptRunner 注入真实 prompt fn,
                  避免 LivingSpec → SessionPrompt → ToolRegistry → LivingSpec 的 layer 级循环。
suggestions.ts    Service:接 SuggestionReady → 挂账 → accept/reject(git apply 或 commit-to-branch)
index.ts          namespace 转发 + defaultLayer
```

工具壳:

```
src/tool/speculate.ts        Tool.Def — 通过 ctx.extra.livingSpecOps 调 LivingSpec.speculate
src/tool/living_accept.ts    Tool.Def — 通过 ctx.extra.livingSuggestionsOps 调 .accept(commitToBranch)
```

Tool 不直接 yield LivingSpec.Service —— 用 ctx.extra 注入,这样 ToolRegistry 不会因为
LivingSpec → SessionPrompt → ToolRegistry 而成环。

## 运行时数据流

```
file change
  └─► FileWatcher.Event.Updated (Bus)
       └─► LivingWatcher.evaluateOne
            ├─ matchesPath (cheap pre-filter)
            ├─ read file content if needed → matchesContent
            └─► Bus.publish(TaskSpawned)
                 └─► LivingPool 收 → enqueue
                      └─► worker 取 → semaphore 限制并发 → runner(LivingSpec.run)
                           ├─ snap.track() → forkPoint
                           ├─ for i in 0..N:
                           │    ├─ Session.create + SessionPrompt.prompt → LLM 改文件
                           │    ├─ snap.track + diff(forkPoint→branchPoint)
                           │    ├─ LivingVerifier.run(typecheck/test/...)
                           │    ├─ Bus.publish(BranchCompleted)
                           │    └─ snap.restore(forkPoint)  # 隔离下一条
                           ├─ LivingArbiter.arbitrate
                           └─► Bus.publish(SuggestionReady or TaskFinished)
                                └─► LivingSuggestions 入账
                                     └─► CLI / TUI:用户 accept → git apply
```

## 测试

```bash
cd packages/opencode
bun test test/living/
```

当前 49 个 case,覆盖:

- rule:解析 / 匹配(path-only / content / 双重) / 渲染 / 错误路径 / verifiers 字段
- arbiter:status 过滤 / required verifier / metric 排序 / tie-break
- watcher:integration via testEffect + provideTmpdirInstance
- pool:orchestration、concurrency cap、active 跟踪
- suggestions:record / accept (真 git apply) / reject / 错误路径

## 已知限制

1. **N branch 串行**(snapshot 串行模型)。N=1 满速;N>=2 时延 = N × LLM 时延。
   并行需要 git worktree 物理隔离,W5 再做。
2. **Watcher 自动模式**需要 `OPENCODE_EXPERIMENTAL_FILEWATCHER=1` + 平台支持 parcel-watcher。
   不放心就用 `opencode living trigger <file>` 手动触发(rule-driven 模式)。
3. **Verifier 依赖项目自带的 `typecheck`/`test` 命令**——外部项目用自己的 verifier 配置。
4. **TUI sidebar 已就绪**(active task + pending suggestion 可见,suggestion 入账 toast 通知);
   工具调用流程也跑通。剩 review dialog(直接在 TUI 内 inline diff + accept/reject 按钮)未做。

## 下一步

- TUI 内 inline diff review dialog(目前 agent 用文本贴 diff,够用但不够漂亮)
- 真并行 branch(git worktree)
- AST-aware verifier(基于 tree-sitter,不依赖 spawn)
- speculate 结果反馈学习:把 reject 的 feedback 持久化,下次 prompt 注入
