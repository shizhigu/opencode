# Living Spec — Roadmap

> 本 doc 列出 W5+ 的工程项,每条带设计草案。MVP(W1-W4)的内容在 `00-design-living-spec.md`。

## 已交付(W1-W4)

| 项                                                        | 状态 | 文件                               |
| --------------------------------------------------------- | ---- | ---------------------------------- |
| Rule 解析(markdown frontmatter + body 模板)               | ✅   | `living/rule.ts`                   |
| Loader(扫 `.opencode/living/*.md`)                        | ✅   | `living/loader.ts`                 |
| Watcher(订阅 FileWatcher → emit TaskSpawned)              | ✅   | `living/watcher.ts`                |
| Pool(concurrency-bounded queue + runner injection)        | ✅   | `living/pool.ts`                   |
| Verifier(serial fast-fail spec runner)                    | ✅   | `living/verifier.ts`               |
| Arbiter(纯函数评分 + winner)                              | ✅   | `living/arbiter.ts`                |
| Spec(N branch + Snapshot 隔离 + LLM 驱动)                 | ✅   | `living/spec.ts`                   |
| Suggestions(record + accept(git apply / branch) + reject) | ✅   | `living/suggestions.ts`            |
| CLI(7 subcommands)                                        | ✅   | `cli/cmd/living.ts`                |
| Server routes(`/living/*` 6 端点)                         | ✅   | `server/routes/instance/living.ts` |
| 测试(51 cases)                                            | ✅   | `test/living/`                     |
| Demo 脚本 + README + Blog                                 | ✅   | `script/living-demo.sh` 等         |

## W5:真并行 N 个 branch(via git worktree)

### 现状

`spec.ts` 当前实现是**串行 N 条 branch**:每条跑完 `snap.restore(forkPoint)` 把 worktree 重置,下一条才开始。原因是 snapshot system 用同一个物理 worktree,并发改文件会互踩。

```ts
// 现在(串行):
for (let i = 0; i < N; i++) {
  yield* runBranch(...)            // 阻塞
  yield* snap.restore(forkPoint)
}
```

### 设计

用 `git worktree add` 给每条 branch **物理隔离一份代码**:

```
原 worktree:  /Users/me/myrepo/                    (用户在编辑)
branch 0 wt:  $TMPDIR/living/<task-id>/branch-0/   (各跑各的)
branch 1 wt:  $TMPDIR/living/<task-id>/branch-1/
branch 2 wt:  $TMPDIR/living/<task-id>/branch-2/
```

每条 branch:

1. `git worktree add <wt-dir> HEAD` — checkout 同 commit 到独立目录
2. `Instance.provide({directory: wt-dir}, () => runBranchInside())` — 让 LLM 看到这个新目录
3. SessionPrompt + LLM 在该目录改文件
4. `git diff HEAD` 在该目录拿 diff
5. Verifier `cwd: wt-dir` 跑 typecheck/test
6. `git worktree remove --force <wt-dir>`

并行用 `Effect.all([...branches], { concurrency: N })`。

### 难点

1. **Instance.provide 嵌套**:`Instance.provide` 里调 `Project.fromDirectory` 会失败如果 worktree 不是个完整的 opencode project(没有 `.opencode/`)。要么从父 instance 继承,要么 stub 出一个 minimal project info。
2. **Session 在新 directory**:Session.create 不直接接受 directory 参数,从 Instance ALS 读。需要 wrap 整个 branch effect 在 Instance.provide 里。
3. **SessionPrompt 的 dependencies**:tool registry / formatter / lsp 都是 InstanceState,会在新 instance 重新初始化。代价不算小。
4. **Cleanup robustness**:branch 跑挂了要保证 worktree 删掉,否则磁盘累积。`Effect.acquireRelease` 套住。

### 工作量估计

5-8 天(包括测试 + edge case 处理)。值得做的原因:**N=3 的速度从 3×T 降到 max(T)**。这是 demo 视频里"5 个 spinner 同时转"的关键。

### 优先级

**高**。这是 Living Spec 真正的"WOW"功能。最值得下一个 sprint 做。

---

## W6:TUI sidebar panel

### 现状

server routes 已经有(`/living/rules`, `/living/suggestions`, `/living/suggestions/:id/accept` 等),但 TUI 没有 panel 显示。所有交互目前在 CLI。

### 设计

参考 `cli/cmd/tui/feature-plugins/sidebar/lsp.tsx` 的模式,新建 `living.tsx`:

```tsx
function View({ api }) {
  const theme = () => api.theme.current
  const rules = createMemo(() => api.state.living.rules()) // 新增 sync state
  const suggestions = createMemo(() => api.state.living.suggestions())
  const tasks = createMemo(() => api.state.living.activeTasks())

  return (
    <box>
      <text fg={theme().text}>
        <b>Living</b>
      </text>
      <For each={rules()}>{(r) => <text fg={theme().textMuted}>• {r.name}</text>}</For>

      <Show when={tasks().length > 0}>
        <text fg={theme().text}>
          <b>Active</b>
        </text>
        <For each={tasks()}>
          {(t) => (
            <box flexDirection="row">
              <Spinner />
              <text>{t.ruleName}</text>
            </box>
          )}
        </For>
      </Show>

      <Show when={suggestions().length > 0}>
        <text fg={theme().success}>
          <b>Suggestions ({suggestions().length})</b>
        </text>
        <For each={suggestions()}>
          {(s) => (
            <box>
              <text>
                {s.id.slice(-8)} — {s.diff.split("\n").length} lines
              </text>
              <text fg={theme().textMuted}>{s.verifiers.map((v) => `${v.name}=${v.pass ? "✓" : "✗"}`).join(" ")}</text>
            </box>
          )}
        </For>
      </Show>
    </box>
  )
}
```

需要新增的部分:

1. **TUI sync state**(`cli/cmd/tui/context/sync.tsx`):
   ```ts
   living: {
     rules: Rule[]
     suggestions: Suggestion[]
     activeTasks: { taskID, ruleName, branchProgress }[]
   }
   ```
2. **SSE event handler**:订阅 `LivingEvent.{TaskSpawned,BranchStarted,BranchCompleted,SuggestionReady,SuggestionResponded,TaskFinished}`,各自更新 sync state
3. **Internal plugin 注册**:加到 `cli/cmd/tui/plugin/internal.ts` 的 `INTERNAL_TUI_PLUGINS` 数组
4. **Keybind**:点击 suggestion → 弹 dialog 显示 diff + 接受/拒绝按钮

### 工作量估计

1-2 天。主要在 sync state 集成 + dialog UI 这两块。

### 优先级

**中**。CLI 已经能用,TUI 是 demo 视频和 UX 完善的关键。但用户能用 CLI 跑通 demo,所以 W5 优先于 W6。

---

## W7:Suggestion lifecycle 改进

### 项

1. **TTL**:pending suggestion 默认 24h 后自动 GC,防止内存累积
2. **持久化**:重启后从 SQLite 恢复 pending suggestions(目前只在 InstanceState memory)
3. **去重**:同一文件 + 同一 rule 重复触发时,把旧的 pending 自动 reject
4. **Bulk accept**:`opencode living suggest accept --all-passing`
5. **Suggestion → real PR**:可选的 `git push origin living/<id>` + `gh pr create`

### 工作量

各 0.5-1 天,可以拆成多个 PR。

---

## W8:AST-aware verifier(基于 tree-sitter)

### 现状

`verifier.ts` 都靠 spawn 子进程跑命令(typecheck = `bun run typecheck`,test = `bun test`)。冷启动 ~1s,跑完 5-30s。

### 设计

引入 [`web-tree-sitter`](https://www.npmjs.com/package/web-tree-sitter)(opencode 已经在用,bash.ts 里),做 in-process 检查:

- `syntax`:文件 parse 通过 = pass(catch 编辑器写崩的 case)
- `imports`:check imported symbols exist(轻量 LSP-like)
- `complexity`:cyclomatic complexity 不增加(防止"为了 perf 写得更复杂")
- `lines`:diff 不超过 N 行(防止 LLM 把整个文件重写)

每个 verifier sub-ms。允许 verifier 链:fast → slow,fast 全过才跑 slow。

### 工作量

1 周(tree-sitter wasm 加载 + 各语言 grammar 注入)。

### 优先级

**中低**。当前 verifier 满足 80% 场景。这是 polish。

---

## W9:Multi-agent dialogue

### 现状

每条 speculation branch 是**单 agent 单 session**,LLM 一次性写完 diff。

### 设计

让一条 branch 内可以有 **agent dialogue**:

- `implementer` agent 写第一版
- `reviewer` agent 看 diff 提 N 条 feedback
- `implementer` 修
- 来回 K 轮收敛

Rule frontmatter 加:

```yaml
dialogue:
  rounds: 3
  agents:
    implementer: build
    reviewer: explore
```

### 工作量

1-2 周。需要新建 Conversation 抽象套在多个 Session 上。

### 优先级

**中**。这是个 paper-able feature(multi-agent debate 是热门 research),但实现重。可以作为 second blog post 的素材。

---

## W10:Performance + observability

1. **OTEL**:每条 branch 打 span,在 Jaeger 里能看完整 trace
2. **Metrics**:每个 rule 的命中率、平均 LLM 时延、verifier pass rate、accept rate 统计
3. **Dashboard**:`opencode living stats` CLI / web UI 看历史
4. **Cost tracking**:per-rule token 消耗(虽然 codex sub 是 0 美元)

### 工作量

3-5 天。

### 优先级

**低**。等真有用户用一段时间再做(没数据没意义)。

---

## 优先级总结

| 优先级                | 项                          |
| --------------------- | --------------------------- |
| **P0**(立即)          | W5 真并行                   |
| **P1**(下一个 sprint) | W6 TUI panel,W7 lifecycle   |
| **P2**(再下一个)      | W9 dialogue,W8 AST verifier |
| **P3**(锦上添花)      | W10 observability           |

## 上游 PR 候选

挑独立性强、可单独 merge 的部分给 opencode upstream:

| 候选                                            | 理由                            | 难度 |
| ----------------------------------------------- | ------------------------------- | ---- |
| `Queue.offerUnsafe` 替换 `void Queue.offer`     | bug fix(我已经在自家发现并修了) | 低   |
| `testEffect + provideTmpdirInstance` 模式文档化 | docs PR,降低新人贡献门槛        | 低   |
| Server 加 `/living/*` routes                    | 独立 feature,不影响其他         | 中   |
| `LivingWatcher` 整套作为 experimental feature   | 完整 PR                         | 高   |

最容易拿到 first contribution credit 的就是第一个。

## 个人节奏建议

- 这周完成 W5(真并行),录 demo 视频
- 下周提 PR(挑 1-2 个上游候选)
- 同时投出去博客 + 简历更新
- 收到面试就跑面试,有时间再做 W6

不要追求一次性把 W5-W10 全做完——**stop criterion 是"已经能讲一个完整的故事"**,过了那条线再继续是边际收益递减。
