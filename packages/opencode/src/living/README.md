# Living Spec — `src/living/`

Continuous + Speculative Agent System(see `docs/fork-design/00-design-living-spec.md` for full design).

## 模块划分

```
schema.ts    — TaskID / BranchID / SuggestionID / RuleName(branded)
event.ts     — Bus event 定义(TaskSpawned / BranchStarted/Completed / SuggestionReady/Responded / TaskFinished)
rule.ts      — Rule frontmatter 解析、glob+content 匹配、template 渲染(纯函数)
loader.ts    — 扫 .opencode/living/*.md → Rule[]
watcher.ts   — Service:订阅 FileWatcher,匹配 rule 后 emit TaskSpawned
pool.ts      — Service:concurrency-bounded queue,接 TaskSpawned 调度 runner
spec.ts      — Service:speculative N-branch executor(MVP placeholder,W3 完整接 Session+Snapshot)
verifier.ts  — Service:typecheck/lint/test/bench 串行 pipeline(generic helper,W4 加内置 preset)
arbiter.ts   — 纯函数评分 + winner 选取
index.ts     — namespace 转发 + defaultLayer
```

## 启用

环境变量 `OPENCODE_EXPERIMENTAL_LIVING=1`(或 `OPENCODE_EXPERIMENTAL=1`)。

## 写一条 rule

`.opencode/living/optimize-todo.md`:

```markdown
---
match:
  fileGlob: "**/*.{ts,tsx}"
  contentIncludes: "TODO: optimize"
agent: build
speculation: 3
debounceMs: 3000
---
Try a different optimization for the slow code marked TODO in {{file}}.
Matched line: {{matchedLine}}
```

frontmatter 字段:

| 字段 | 必填 | 默认 |
|---|---|---|
| `match.fileGlob` | ✅ | — |
| `match.contentIncludes` | ❌ | undefined(任何内容都触发) |
| `agent` | ✅(对应 src/agent 内置 / 自定义 agent name) | — |
| `speculation` | ❌ 1..8 | 1 |
| `timeoutMs` | ❌ | 90000 |
| `debounceMs` | ❌ | 2000 |

body 是 task prompt 模板,支持 `{{file}}` 和 `{{matchedLine}}` 占位符。

## 状态

| 模块 | 状态 |
|---|---|
| schema / event / rule / arbiter | ✅ 完成,带 unit test |
| loader | ✅ 完成 |
| watcher | ✅ 完成,带 integration test |
| pool | ✅ 调度骨架完成 |
| verifier | ⚠️ helper 完成,内置 preset 未实现 |
| spec | ⚠️ placeholder runner,未接 Session/Snapshot |

下一步:`spec.ts` 接通真正的 LLM 驱动 + snapshot 隔离。

## 测试

```bash
cd packages/opencode
bun test test/living/
```

需要 bun ≥ 1.3.x(repo 的 packageManager 字段)。
