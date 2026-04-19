# Living Spec — 5+3 架构设计 doc

> **项目代号**:Living Spec(Living Codebase × Speculative Executor)
> **分支**:`fork/living-spec`
> **状态**:W1 设计阶段
> **预计**:6-7 周到 demo

## 1. 一句话定位

**让 opencode 从"用户问→agent 答"的 reactive 模型,升级为"agent 在后台持续观察项目变化,对模糊任务并行尝试 N 种方案,以 verifier 自动选优"的 proactive 系统。**

## 2. 北极星 demo

```
[用户操作]
  在编辑器里改了 packages/app/src/queries/list-items.ts,
  里面有一行注释 // TODO: this query is slow

[Living Codebase 触发]
  file watcher 检测到改动 → 看到 TODO + perf 关键词
  → 后台 spawn @optimizer agent 任务

[Speculative Executor 接手]
  @optimizer 看到任务是 ambiguous(没标准答案的 perf 优化)
  → 同时 fork 3 条 speculative branch:
       Branch A: 加 SQL index
       Branch B: 改成 JOIN
       Branch C: DataLoader 批量化
  → 每条 branch 在独立 git snapshot 跑
  → 每条 branch 跑 perf benchmark + 既有 test suite

[Verifier 选优]
  60-90 秒后,
  → A: tests pass, query 280ms (vs baseline 800ms)
  → B: tests pass, query 95ms
  → C: tests fail (DataLoader 引入 race condition)
  → 选 B

[呈现]
  TUI 角落弹通知:
  "💡 list-items.ts 有 perf 改进
   试了 3 种方案,B(JOIN 重写)最快(800ms→95ms,8x)
   tests 全过,要 review 这个 PR 吗?"

  用户 click → 弹 diff → accept/reject
```

**讲故事的精髓**:用户没主动 "ask"——AI 同事自己注意到、自己试、拿数据敲门。

## 3. 系统架构

```
┌────────────────────────────────────────────────────────────────────┐
│  Editor (用户改文件)                                                │
└──────────────────────┬─────────────────────────────────────────────┘
                       │ file change
                       ▼
┌────────────────────────────────────────────────────────────────────┐
│  Living Watcher (Service)                                           │
│  - 监听 worktree 文件改动 (复用 src/file/file-watcher.ts)            │
│  - Trigger Rule Engine 决定要不要 spawn task                         │
│  - Rules 由 .opencode/living-rules.md 定义                           │
└──────────────────────┬─────────────────────────────────────────────┘
                       │ TaskSpawnEvent (Bus)
                       ▼
┌────────────────────────────────────────────────────────────────────┐
│  Background Agent Pool (Service)                                    │
│  - 一个 budget-controlled worker pool                               │
│  - max N concurrent background sessions(默认 3,可配)                │
│  - 在独立 child session 跑(parentID = null,标记 source="living")  │
└──────────────────────┬─────────────────────────────────────────────┘
                       │ task → speculative agent
                       ▼
┌────────────────────────────────────────────────────────────────────┐
│  Speculative Executor (Service)                                     │
│  - 接到 task,判定是否 ambiguous (启发式 + 配置)                      │
│  - 若 ambiguous → fork N 条 speculation branch                      │
│  - 每条 branch 拿独立 git snapshot 隔离工作目录                       │
│  - 每条 branch 由独立 LLM session 推动                               │
└──────────────────────┬─────────────────────────────────────────────┘
                       │ N parallel branches
                       ▼
┌────────────────────────────────────────────────────────────────────┐
│  Verifier Pipeline                                                  │
│  - 默认 verifier 链: typecheck → lint → unit test → benchmark        │
│  - 每条 verifier 输出 score (pass/fail + metric)                    │
│  - Verifier 可插拔(用户在 .opencode/verifiers/ 写自己的)            │
└──────────────────────┬─────────────────────────────────────────────┘
                       │ scores
                       ▼
┌────────────────────────────────────────────────────────────────────┐
│  Result Arbiter                                                     │
│  - 按 verifier scores 排序 N 条 branch                               │
│  - 失败的 branch 丢弃 snapshot                                       │
│  - 胜出 branch 生成 SuggestedPR (diff + verifier report)             │
└──────────────────────┬─────────────────────────────────────────────┘
                       │ SuggestedPR
                       ▼
┌────────────────────────────────────────────────────────────────────┐
│  TUI Notification Panel                                             │
│  - 角落 badge,可展开看 diff + verifier 报告                          │
│  - Accept → apply diff 到 main worktree                              │
│  - Reject → 丢弃 + 学习(写入 negative example)                       │
└────────────────────────────────────────────────────────────────────┘
```

## 4. 关键设计决策

### 4.1 复用 vs 新建

| 复用现成                                       | 新建                                   |
| ---------------------------------------------- | -------------------------------------- |
| `file/file-watcher.ts` 的 watcher              | `living/watcher.ts` 触发逻辑           |
| `snapshot/index.ts`(每条 branch 一个 snapshot) | `living/branch.ts` branch 生命周期管理 |
| `session/` 整套 prompt+processor+llm           | `living/spec.ts` speculative 调度      |
| `agent/` 的内置 explore agent                  | `living/verifier.ts` 内置 verifier 链  |
| `bus/` 事件                                    | `living/notification.ts` UI 通知层     |

> **决策**:**最大化复用**。snapshot/session/agent 都不动,只在外面套一层"调度+决策"。这意味着主代码改动量小,fork 跟 upstream merge 容易。

### 4.2 Speculation 边界

**何时 fork**:

- task 类型 ∈ {perf optimization, refactor, bug fix} 且模型主动判定 ambiguous
- 或用户在注释打 `// TODO: <task description>` 开头
- 或 user 在 prompt 里加 `--speculate=3`

**N(分支数)默认 3**,可配 `.opencode/living.json` 改。Codex 订阅 cost=0 所以可以放开,但 latency 是限制——5 条以上用户等不了。

**单 branch 超时**:90s 默认,可配。超时算 fail。

### 4.3 隔离机制

每条 branch 的隔离借助 opencode 现成的 snapshot:

- `Snapshot.track()` 在 fork 时记当前状态
- branch 内的所有 edit 写到 worktree(因为 opencode edit tool 直接写 fs),但**只在该 branch session 的 context 中有意义**
- branch 完成后:`Snapshot.restore(<fork point>)` 恢复 worktree

**问题**:如果两条 branch 同时写文件,会冲突。

**解决方案**:

- **Phase 1(MVP)**:**串行执行 N 条 branch**,但每条之间不需要用户介入。这是最稳妥的。
- **Phase 2(高级)**:每条 branch 跑在独立 worktree(`git worktree add`),物理隔离,真并行。

> **决策**:MVP 串行,因为复杂度可控,demo 视觉上"3 个 spinner 依次跑完"也能讲故事。Phase 2 留给 W6+。

### 4.4 Verifier 设计

内置 verifier 链(顺序执行,fast-fail):

1. **typecheck**:`tsgo --noEmit`(仅相关文件)
2. **lint**:`oxlint <changed files>`
3. **test**:跑相关 test 文件(基于 changed file 路径推 test 路径,e.g. `foo.ts` → `foo.test.ts`)
4. **benchmark**(可选):若 task 是 perf 类,跑 `bench/<...>.bench.ts`

每个 verifier 返回:

```ts
{ pass: boolean, metric?: number, log: string, durationMs: number }
```

**自定义 verifier**:用户在 `.opencode/verifiers/<name>.ts` 写一个 export `default function (ctx) → Promise<VerifierResult>`。

### 4.5 Trigger Rules(.opencode/living-rules.md)

```markdown
---
rules:
  - match:
      file_glob: "**/*.ts"
      content_includes: "TODO: optimize"
    spawn:
      agent: optimizer
      task: "Optimize this code for performance"
  - match:
      file_glob: "**/*.test.ts"
      changed_lines_min: 5
    spawn:
      agent: doc
      task: "Update docs to reflect test changes"
---
```

**MVP**:只支持 `file_glob` + `content_includes`;regex 和 changed_lines 留 W5+。

## 5. 数据模型

新增 SQLite 表(在 `living.sql.ts`):

```ts
LivingTaskTable {
  id: TaskID                    // ULID
  source: "watcher" | "manual"  // 触发来源
  trigger_rule?: string         // 哪条 rule 触发的
  target_file?: string          // 触发文件
  agent: string                 // 调用的 agent name
  task_description: string      // LLM 看到的任务描述
  status: "pending" | "speculating" | "completed" | "rejected"
  speculation_count: number     // N 分支数
  winning_branch_id?: string    // 胜出的 branch
  created: ms
  updated: ms
}

LivingBranchTable {
  id: BranchID
  task_id: TaskID                                  // FK
  session_id: SessionID                            // 该 branch 跑在哪个 session(parentID=null)
  fork_snapshot: string                            // git tree hash
  approach_summary: string                         // LLM 自己写的"我准备做啥"一句话
  status: "running" | "completed" | "failed" | "winner"
  verifier_report?: JSON                           // 各 verifier 的结果
  diff?: string                                     // 最终 unified diff
  created: ms
  updated: ms
}

LivingSuggestionTable {
  id: SuggestionID
  task_id: TaskID
  diff: string
  verifier_report: JSON
  status: "pending_review" | "accepted" | "rejected"
  rejection_feedback?: string                       // 用户拒绝时写的反馈,用于学习
  created: ms
  updated: ms
}
```

## 6. Service 设计

新增 services(`packages/opencode/src/living/`):

| Service                  | 类型          | 依赖                                                |
| ------------------------ | ------------- | --------------------------------------------------- |
| `LivingWatcher.Service`  | InstanceState | FileWatcher.Service, Bus.Service, Config.Service    |
| `LivingPool.Service`     | InstanceState | Session.Service, SessionPrompt.Service, Bus.Service |
| `LivingSpec.Service`     | InstanceState | Snapshot.Service, Bus.Service, LivingPool.Service   |
| `LivingVerifier.Service` | InstanceState | Format.Service, ChildProcessSpawner, Config.Service |
| `LivingArbiter.Service`  | InstanceState | LivingVerifier.Service                              |
| `LivingNotifier.Service` | InstanceState | Bus.Service                                         |

**新事件**:

```
LivingEvent.TaskSpawned       { taskID, source, agent }
LivingEvent.BranchStarted     { taskID, branchID, approach }
LivingEvent.BranchCompleted   { taskID, branchID, status, verifier }
LivingEvent.SuggestionReady   { taskID, suggestionID, branchID }
LivingEvent.SuggestionAccepted/Rejected
```

## 7. TUI 改动

**最小入侵**:

- 在现有 sidebar(09 章 §11)加一个新 panel `feature-plugins/sidebar/living.tsx`
- 显示当前活跃 background task 列表(spinner)
- 显示 pending suggestion 列表
- 点击 suggestion → 跳转到全屏 diff 预览(复用现有 diff 组件)

**最大入侵(暂不做)**:

- 角落浮动通知层(需要改 opentui 全局 layout)

> **决策**:MVP 用 sidebar panel,简单且复用 99% 现有架构。

## 8. 测试策略

> **用户明确要求"足量 test cases 确保没问题",这一条不打折。**

### 8.1 测试金字塔

```
┌───────────────────────────────────────┐
│  E2E (5-8 cases)                      │
│  - 跑整个 living loop                  │
│  - 在 fixture repo 上触发 watcher      │
│  - 验证 suggestion 出现且可 apply      │
├───────────────────────────────────────┤
│  Integration (15-20 cases)            │
│  - LivingPool + Spec + Verifier 串起来 │
│  - 用 fake LLM 控制输出                │
│  - 验证状态机转换正确                   │
├───────────────────────────────────────┤
│  Unit (40+ cases)                     │
│  - 每个 service 独立测试                │
│  - rule matching / verifier scoring    │
│  - branch lifecycle / arbiter ranking  │
└───────────────────────────────────────┘
```

### 8.2 测试基础设施(复用 + 新增)

复用:

- `test/fixture/fixture.ts` 的 `tmpdir({git, config})`
- `test/lib/effect.ts` 的 `testEffect`
- `test/fake/` 已有的 fake LLM

新增:

- `test/fake/fake-verifier.ts`:可控制返回 pass/fail + metric
- `test/fixture/living-fixture.ts`:一键搭"带 living-rules + 触发文件"的 tmpdir

### 8.3 关键 case 列表(MVP 必须覆盖)

**LivingWatcher**:

- ✅ file change matches rule → emit TaskSpawned
- ✅ file change matches NO rule → no event
- ✅ rapid fire 改动 100 次 → debounce 到合理事件数
- ✅ rule 配置错误(yaml 坏) → log warning,不 crash
- ✅ 触发文件被 git ignored → 不响应

**LivingPool**:

- ✅ pool 满 → task 排队
- ✅ pool 任务超时 → 标 failed,释放槽位
- ✅ pool dispose → 所有 in-flight task 优雅取消
- ✅ task 完成 → emit BranchCompleted

**LivingSpec**:

- ✅ N=1 退化为单 branch
- ✅ N=3 串行跑完,各自 snapshot 互不污染
- ✅ branch 1 失败,branch 2 成功 → arbiter 选 2
- ✅ 全部 fail → 不出 suggestion,emit error
- ✅ 中途 cancel → 清理所有 snapshot

**LivingVerifier**:

- ✅ typecheck 失败 → fast-fail,不跑后面 verifier
- ✅ test 通过 → 继续 benchmark
- ✅ verifier 超时 → 标 fail
- ✅ 用户自定义 verifier 抛异常 → 捕获,标 fail
- ✅ verifier 顺序按配置

**LivingArbiter**:

- ✅ 全 pass + 有 metric:按 metric 排序
- ✅ 全 pass + 无 metric:按完成时间排序(早的先)
- ✅ 部分 pass:只考虑 pass 的
- ✅ tie-breaker:metric 相同选先完成的

**E2E**:

- ✅ 在 fixture repo 写 `// TODO: optimize this query` → suggestion 在 60s 内出现
- ✅ accept suggestion → diff 应用到 worktree
- ✅ reject suggestion → diff 丢弃,记录 feedback
- ✅ 同一文件连续 2 次 trigger → 第 2 次抑制(避免 thrash)

### 8.4 CI 跑法

```bash
bun run --cwd packages/opencode test test/living/
bun run --cwd packages/opencode test test/living/ --watch  # dev
```

## 9. 6-7 周 task 拆分

| Week | 内容                                                                 | 验收                                       |
| ---- | -------------------------------------------------------------------- | ------------------------------------------ |
| W1   | 设计 doc(本文) + 第一个 service skeleton + 5-10 个 unit test         | `LivingWatcher` 能监听文件改动             |
| W2   | LivingWatcher 完整实现 + LivingPool MVP + 集成测试                   | 文件改动→排队→spawn 假 task                |
| W3   | LivingSpec(串行 N branch) + Snapshot 隔离 + 8-10 unit test           | 假 LLM 出 3 个 diff,3 个 snapshot 互不污染 |
| W4   | LivingVerifier 链(typecheck/lint/test/bench)+ LivingArbiter + 测试   | 用 fixture 跑通 verifier 选优              |
| W5   | 串端到端,接 Codex 真 LLM 跑出第一个真 suggestion + TUI sidebar panel | 在 opencode 自身跑出 1 个真 suggestion     |
| W6   | TUI 完善 + accept/reject 流程 + E2E 测试                             | demo video 录制                            |
| W7   | 博客 + 上游 PR + 简历 bullet                                         | release v0.1                               |

## 10. 简历 bullet(目标版本)

> Built **Living Spec**, a continuous-speculative-agent system on top of opencode (open-source coding agent, 40k+ stars):
>
> - **Continuous mode**: file-watcher-driven background agents trigger on edits matching configurable rules — no user prompt required.
> - **Speculative execution**: ambiguous tasks fan out N parallel branches in isolated git snapshots, each driven by an independent LLM session.
> - **Verifier-based arbitration**: results ranked by typecheck → lint → test → benchmark pipeline; winning branch surfaces as a reviewable PR diff.
> - **Result**: on opencode's own codebase, the system autonomously identified 5+ real perf bugs and proposed test-passing fixes with zero human prompting; demoed a Devin-class workflow at 1/100 the engineering cost.
> - **Tech**: Effect 4 services × ScopedCache, OpenAI Codex models via OAuth, Drizzle/SQLite event-sourced task store, 70+ tests (unit/integration/E2E).

## 11. 风险登记

| 风险                                          | 概率 | 影响 | 缓解                                    |
| --------------------------------------------- | ---- | ---- | --------------------------------------- |
| Codex API quota / rate limit                  | 中   | 中   | 默认 N=3 上限,可配                      |
| Snapshot 串行也会改 worktree(影响用户编辑器)  | 高   | 高   | branch 跑前 stash,跑后 unstash          |
| 用户编辑器 watcher race(跟 living watcher 抢) | 中   | 中   | living watcher 写入加 marker,自家不响应 |
| LLM 主动判定 "ambiguous" 太宽松,N 倍 token 烧 | 中   | 中   | 默认保守,只对显式标 TODO 的 trigger     |
| 60-90s latency 对 demo 不爽                   | 中   | 低   | demo 时挑小 task                        |
| v2 event-sourcing 还没好,我们的事件用啥发     | 低   | 低   | 走 Bus + 自建 SQLite 表,日后再迁 v2     |

## 12. 不做的事(明确)

- ❌ 真 sandbox(M3 后期才考虑)
- ❌ multi-device collab
- ❌ web UI(只动 TUI)
- ❌ AST-aware edit(用现成 string-based edit tool)
- ❌ blackboard memory(本项目只 speculation,blackboard 是另一个 angle)
- ❌ agent-to-agent dialogue
- ❌ 改 v1 → v2 session migration
- ❌ 改 provider transform(沿用现有 OAuth Codex hook)

## 13. 下一步(W1 剩余)

1. ✅ 本设计 doc(已完成)
2. ⏳ 把 INDEX 更新到包含 fork-design/ 目录
3. ⏳ 在 `packages/opencode/src/living/` 建第一个文件 `watcher.ts`(最小 skeleton)
4. ⏳ 在 `packages/opencode/test/living/` 建 `watcher.test.ts`(3-5 个 case)
5. ⏳ Commit:`feat(living): scaffold living-watcher service skeleton`

---

**Status**: ready for review,准备进入 W1 编码阶段。
