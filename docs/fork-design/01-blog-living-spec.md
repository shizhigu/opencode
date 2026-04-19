# Living Spec: 让 AI coding agent 在你工作时悄悄实验

> 这是我在 [opencode](https://github.com/anomalyco/opencode)(40k★ 开源 coding agent)上做的一个 fork 项目的工程笔记。代号 **Living Spec** = Living Codebase × Speculative Executor。如果你研究 AI agent / dev tooling,可能会有共鸣。

## TL;DR

把 opencode 的"用户问 → agent 答" reactive 模型,改成**"agent 在后台监听文件改动,对模糊 task 并行 fork N 条 LLM-driven 分支,verifier(typecheck/test)自动选优后把 PR 端到你面前"**。

```
你存了一个文件,里面有 // TODO: optimize this slow query
                          ↓
        (file watcher 1 秒后触发)
                          ↓
        rule 命中 → spawn 3 个并行 speculation branch
                          ↓
        每条 branch:独立 git snapshot 隔离 → LLM 改代码 → 跑 typecheck+test
                          ↓
        Arbiter:typecheck 全过的 + benchmark 最快的 → 胜出
                          ↓
        弹通知:"试了 3 种方案,B 把 800ms 降到 95ms,要 review 这个 PR 吗?"
                          ↓
        你 click accept → 自动 git checkout -b living/<id>;commit;done
```

整个过程**不需要你 prompt**,不污染当前 worktree。

## 为什么做这个

我在准备 Senior Eng 的 跳槽,刷题刷烦了想做点真东西。同时一直对 multi-agent harness 着迷——Anthropic 的 Constitutional AI、AutoGen 的 group chat、Devin 的 background task,各家都在卷。但**真在 production-ready 的 IDE-tier coding agent 上**做 multi-agent 调度的几乎没有。

opencode 是个特别好的"画布":

- 40k stars,行业里第一个真的 server-first / TUI-first 的 coding agent
- TypeScript + Effect + ai SDK,代码质量在 OSS 里数一数二
- 但有几个**很明显的痛点**:
  - subagent 调用是**同步阻塞**的(主 session 卡住等子任务)
  - 没有"后台主动 agent"概念(完全 reactive)
  - 没有"speculative execution"(LLM 一次只走一条路,失败就 retry)

这三个痛点合起来,其实就是"为什么 AI 同事没有人类同事好用"的根本原因。**Living Spec 就是针对这三点的实验性回答。**

## 关键设计决定

### 1. Speculative Execution(借 CPU 的灵感)

CPU 早就在做 speculative execution 几十年了:**对模糊的分支预测,同时跑多条路径,用最后实际结果选**。LLM 调用本质上也是个"预测",而且失败率比 CPU 分支预测高得多。那为啥不也并行试几条?

具体在 Living Spec 里:

- 一个 `rule` 可以指定 `speculation: 3`
- spawn 时按这个数 fork N 条独立 branch
- 每条 branch:独立 git snapshot 隔离 worktree → 独立 child session 跑 LLM → 完成后跑 verifier
- Arbiter 拿 N 条结果根据 `requiredVerifiers` + metric 排序选 winner
- 只有 winner 的 diff 入"待 review"队列,其他 silently discard

代码在 [`spec.ts`](../../packages/opencode/src/living/spec.ts)。核心 loop:

```ts
const forkPoint = yield* snap.track()              // 锚点
for (let i = 0; i < task.speculation; i++) {
  const branchID = BranchID.ascending()
  const result = yield* runBranch({ ..., forkPoint })
  if (forkPoint && i < task.speculation - 1) {
    yield* snap.restore(forkPoint)                  // 隔离下一条
  }
}
const winner = arbitrate(results, { requiredVerifiers: required })
```

**注意**:第一版 N 条 branch 是**串行**跑的(snapshot 系统不能并发改同一个 worktree)。真正并行需要用 `git worktree add` 给每条物理隔离一份代码,这是下一波要做的。

### 2. Continuous(后台常驻 agent)

opencode 自带 file watcher(parcel-watcher)。我加一层 `LivingWatcher` 订阅它,把 file change 翻译成"哪些 rule 命中了 + 应该 spawn 啥 task"。Rule 是 markdown 文件:

```markdown
---
match:
  fileGlob: "**/*.{ts,tsx}"
  contentIncludes: "TODO: optimize"
agent: build
speculation: 3
verifiers:
  - name: typecheck
    command: ["bun", "run", "typecheck"]
    required: true
---

You are a background optimization agent...
The user just edited: {{file}}
Matched line: {{matchedLine}}
```

Glob match 做"哪些文件该响应",contentIncludes 做"文件里有什么再响应"。命中后渲染 body 模板成 LLM prompt。

整个 watcher 实现 [200 行不到](../../packages/opencode/src/living/watcher.ts),最复杂的部分是 debounce(同文件 1s 内重复改只触发一次)和"性能预筛"(`matchesPath` 是无 IO 的 cheap 过滤,`matchesContent` 才读文件)。

### 3. Verifier-driven Arbiter

LLM 输出是 stochastic 的——同一个 prompt 跑 3 次会产生 3 种不同 diff。**问题是怎么知道哪个对**?

人类靠 review。AI 自己 review 也行(LLM-as-judge),但浪费 token。

Living Spec 的答案:**用 deterministic verifier 替代 LLM judge**。每条 branch 跑完后,串行跑:

1. `bun run typecheck` —— pass/fail(语法对不对)
2. `bun test --bail` —— pass/fail(行为对不对)
3. (可选)`bench/<file>.bench.ts` —— metric(性能)

[Arbiter](../../packages/opencode/src/living/arbiter.ts) 是个**纯函数**:

```ts
function arbitrate(branches, { requiredVerifiers }) {
  // 1. status !== completed → reject
  // 2. 任何 required verifier fail → reject
  // 3. eligible 集按 metric (越小越好,可 invert) 排序
  // 4. tie-breaker:earlier completion 优先
  return { winner, ranking, rejected }
}
```

这是整个系统里**唯一的"决策"环节**,纯函数 + 80 行 + 9 个单元测试覆盖完。把"AI 选 AI"问题转化成"传统 CI 选 PR"问题——后者业界已经解了 20 年。

### 4. Accept 流程:不污染 worktree

最后一步:用户看到"3 条试过,B 最优"的提示后 accept。

最 naive 做法:`git apply <(echo $diff)`。但这会**直接改你当前打开的文件**——如果你正在编辑别的东西,这就很糟糕。

Living Spec 的 accept 默认 `--branch` 模式:

```
git apply --cached <diff>          # 入 index 不动 worktree
git write-tree                      # 拿 tree sha
git commit-tree -p HEAD -m <msg> tree  # 在 detached state 创建 commit
git update-ref refs/heads/<living/...> <commit>  # 绑到 branch
git reset --mixed HEAD              # index 复位
```

最终结果:**你 worktree 没动过,但有一条新 branch `living/<id>` 上有那个 commit**。要 merge 就 `git merge`,不要就 `git branch -D` 删了。LLM 的输出像一个 PR 一样可以被 review、cherry-pick、丢弃。

代码:[`suggestions.ts:commitToBranch`](../../packages/opencode/src/living/suggestions.ts)。

## 几个 debug 收获(给后人)

### 收获 1:Effect-Bus 的"两个 Bus 实例"陷阱

opencode 用 [Effect](https://effect.website) 4 beta 的 Service 系统。`Bus.Service` 是 InstanceState-backed,意味着**同一个 directory 应该共享一份 PubSub state**。

但是:

```ts
const rt = ManagedRuntime.make(LivingWatcher.defaultLayer)  // 一个 ManagedRuntime
// ...
Bus.publish(SomeEvent, ...)  // 用 Bus.subscribe/publish 静态门面 = 另一个 ManagedRuntime
```

这俩 ManagedRuntime 各自有自己的 ScopedCache,**Bus 实例不同**。watcher 发的事件,test body 用静态门面订阅永远收不到。

修法:`ManagedRuntime.make(layer, { memoMap })` —— 显式共享全局 memoMap。或者更优雅,用 opencode 自家 `testEffect + provideTmpdirInstance` 把所有东西跑在同一个 Effect scope 内。

(这个 bug 我浪费了 2 小时才找到。Effect 的"魔法"在 90% 的时候很好用,在 10% 的时候让人想杀人。)

### 收获 2:`Queue.offer(...)` 是个 Effect,`void Queue.offer(...)` 是个 bug

```ts
// 看着像同步操作:
void Queue.offer(queue, task)
```

实际上 `Queue.offer` 返回 `Effect<boolean>`。`void` 把它丢了 = 永远不会真的入队。

正确版:`Queue.offerUnsafe(queue, task)`(同步版)。

opencode 自家代码也有同样的踩坑历史(grep `Queue.offerUnsafe` 看)。这是 Effect 4 beta 的一个不友好 API。

### 收获 3:测试基础设施 vs 真实测试

我曾经为了让 test pass 想过"绕开 Bus 集成,直接 mock"。**stop**——这是 cheating。

真正的修法是用 opencode 自家的 `testEffect + provideTmpdirInstance`,让 watcher 和 test body 跑在同一个 Effect scope。Bus 自然共享。代码不动,测试改对。

如果当时图省事 mock 了,**有一个真 bug 永远不会被发现**:我的 `matches()` 函数在第一遍(无 content)就 reject 所有需要 contentIncludes 的 rule —— 任何带 contentIncludes 的 rule 在生产环境根本不会触发。这个 bug 只在端到端集成测试里能被抓出来。

## 关键架构图

```
┌────────────────────────────────────────────────────────────┐
│  file change                                               │
│       │                                                    │
│       ▼                                                    │
│  FileWatcher.Event.Updated  ─────►  LivingWatcher          │
│                                       │                    │
│                                       │ matchesPath +      │
│                                       │ (read file)        │
│                                       │ matchesContent     │
│                                       │ debounce           │
│                                       ▼                    │
│                                  Bus.publish(TaskSpawned)  │
│                                       │                    │
│                                       ▼                    │
│  ┌────────────────────────────────────────────────────┐    │
│  │  LivingPool                                        │    │
│  │  ─ subscribe(TaskSpawned) → enqueue                │    │
│  │  ─ semaphore(N=3)                                  │    │
│  │  ─ runner(task) ─────────────────────────────────► │ ───┐
│  └────────────────────────────────────────────────────┘    │
│                                                            │
│  ┌────────────────────────────────────────────────────┐    │
│  │  LivingSpec                                        │ ◄──┘
│  │  ─ getRule(name)                                   │
│  │  ─ snap.track() → forkPoint                        │
│  │  ─ for i in N:                                     │
│  │      Session.create + SessionPrompt.prompt → LLM   │
│  │      snap.diff → diff                              │
│  │      LivingVerifier.run(typecheck/test/...)        │
│  │      Bus.publish(BranchCompleted)                  │
│  │      snap.restore(forkPoint)                       │
│  │  ─ LivingArbiter.arbitrate(scores)                 │
│  │  ─ Bus.publish(SuggestionReady or TaskFinished)    │
│  └────────────────────────────────────────────────────┘    │
│                       │                                    │
│                       ▼                                    │
│  ┌────────────────────────────────────────────────────┐    │
│  │  LivingSuggestions                                 │    │
│  │  ─ subscribe(SuggestionReady) → record             │    │
│  │  ─ list / get                                      │    │
│  │  ─ accept → git apply  OR  git branch + commit     │    │
│  │  ─ reject → SuggestionResponded(rejected) + log    │    │
│  └────────────────────────────────────────────────────┘    │
└────────────────────────────────────────────────────────────┘
```

## 数字

- **代码量**:`src/living/` 13 个文件 ~1500 行 TypeScript
- **测试**:51 cases / 0 fail / 121 expect calls,unit + integration 全覆盖
- **CLI**:7 个子命令(rules / trigger / run / watch / suggest{list,show,accept,reject})
- **HTTP routes**:6 个 `/living/*` 端点(rules / suggestions CRUD / trigger / run)
- **真 LLM 用 Codex**(OpenAI ChatGPT subscription),cost = 0(订阅 quota)
- **从设计到 demo 跑通**:~6 个 working day(part-time)

## 还没做的(老实说)

1. **真并行** N branch:目前 N>=2 时串行(snapshot 互斥)。真并行需要 `git worktree add` 物理隔离,工作量 1-2 周。设计 doc 在 [`docs/fork-design/02-roadmap.md`](./02-roadmap.md)。
2. **TUI sidebar panel**:server route 已有,但 SolidJS+opentui panel 没写。这是 1 天工作量,留给下一波。
3. **AST-aware verifier**:目前 verifier 都靠 spawn 子进程跑。tree-sitter 直接做 syntactic check 会快 100×,但要 1 周接入。
4. **Suggestion 有效期**:目前 pending 永远活着,内存累积。应该加 TTL。

## 想法

这套东西真正的价值不是"我做了一个 cool feature",而是**展示了一种工程视角**:

- "AI 同事比人类同事差"的根因是**调度模型不对**——把 LLM 当成 RPC,而不是当成可以并行 / 可以推测 / 可以审 / 可以拒绝的工作单元
- 业界很多 AI agent 项目把"用了 LLM"当成最终目标。**真正的差异化在 LLM 周围的工程**:speculation、verification、arbitration、acceptance flow、isolation、observability
- Effect 这种"过度工程"的框架,在 single-script 玩具里看是负担。但在**真要管 40+ services × N 个并发目录 × multi-process** 的项目里是救命稻草。值得学

## 资源

- 完整代码:[GitHub link]
- 设计 doc:`docs/fork-design/00-design-living-spec.md`
- opencode 上游:https://github.com/anomalyco/opencode
- 反馈/讨论:[your contact]

如果你也在做 AI agent / dev tooling,我们聊聊。
