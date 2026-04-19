# Living Spec — `src/living/`

> Continuous + Speculative Agent System for opencode.
> 详细设计 doc:`docs/fork-design/00-design-living-spec.md`

## 一句话

让 opencode 从"用户问 → agent 答"的 reactive 模式,升级为
**"agent 在后台持续监听项目变化,对 ambiguous task 并行 fork N 条 speculation branch,
verifier(typecheck/lint/test)自动选优后把 PR diff 端到用户面前"**。

## 启用

```bash
export OPENCODE_EXPERIMENTAL_LIVING=1
# 或者:export OPENCODE_EXPERIMENTAL=1
```

## 写一条 rule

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

## CLI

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
spec.ts           Service:speculative N-branch executor(接 Session+SessionPrompt+Snapshot)
suggestions.ts    Service:接 SuggestionReady → 挂账 → accept/reject(git apply)
index.ts          namespace 转发 + defaultLayer
```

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
   不放心就用 `opencode living trigger <file>` 手动触发。
3. **Verifier 依赖项目自带的 `typecheck`/`test` 命令**——外部项目用自己的 verifier 配置。
4. **TUI 集成未完成**(panel + 通知)——目前所有交互在 CLI。

## 下一步

- TUI sidebar panel(可视化 active task + pending suggestion)
- 真并行 branch(git worktree)
- Suggestion accept 时把 PR commit 到自动分支
- AST-aware verifier(基于 tree-sitter,不依赖 spawn)
