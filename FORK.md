# opencode fork — what's in it, what's new, why

This branch (`fork/living-spec`) extends [opencode](https://github.com/anomalyco/opencode) with three production-quality features built end-to-end against real Codex (gpt-5.4) plus two upstream bug-fix PRs. The work is intentionally focused on the **memory / tool chain / multi-agent harness** axes that opencode upstream doesn't deeply cover yet.

Built against opencode `dev` at the time of branching; rebases cleanly onto upstream.

---

## What this fork adds

### 1. Living Spec — speculative N-branch executor

Background continuous + parallel-speculation system:

- File watcher matches `.opencode/living/*.md` rules → spawns a task
- Each task runs N parallel LLM "branches" in snapshot-isolated git state
- Verifier (typecheck/test/custom command) runs per branch
- Pure-function arbiter picks the winner; suggestion is committed to a `living/<short>` git branch via plumbing — host worktree never touched
- Bus events drive a TUI sidebar panel + chat-REPL toast notifications

Started as a rule-driven daemon (`.opencode/living/<rule>.md` + file watcher); evolved into agent-callable tools (next section) once we realized conversational invocation was the more useful UX.

📄 Spec: [`packages/opencode/src/living/README.md`](packages/opencode/src/living/README.md), [`docs/fork-design/00-design-living-spec.md`](docs/fork-design/00-design-living-spec.md)

### 2. Two LLM-callable tools — `speculate` + `living_accept`

Surfaced the speculation engine as **plain `Tool.Def`s any agent gets by default**:

- **`speculate(task, files?, n?, agent?, skip_verifiers?)`** — runs N parallel attempts in isolated snapshot branches, runs verifiers, returns winner diff + `suggestionID`. The chat LLM picks when to use it ("for this perf optimization let me try 2 approaches in parallel").
- **`living_accept(suggestion_id)`** — commits the diff to `living/<task>-<short>` via git plumbing; user worktree stays clean. They cherry-pick or merge when ready.

Late-bind via `ctx.extra` rather than as a hard service dep on the `ToolRegistry` — avoids a `LivingSpec → SessionPrompt → ToolRegistry → speculate → LivingSpec` cycle. Same pattern (`setPromptRunner`) used by the multi-agent harness below.

### 3. Goal-Driven multi-agent harness — `goal_driven` tool

Engineered counterpart to the [Goal-Driven prompt template](https://github.com/lidangzzz/Goal-Driven). One subagent loops toward a clearly-defined goal until criteria pass or `max_iterations` is hit:

```
goal_driven({
  goal: "implement <X> so all tests in <file> pass",
  criteria: { command: ["bun", "test"], describe: "..."  },
  max_iterations: 5,
})
```

Differences vs the prompt template:

| | prompt template | this tool |
|---|---|---|
| `max_iterations` | soft hint to LLM | hard cap in code |
| Per-attempt context | inherits master conversation | fresh `Session` each restart |
| Master context pollution | every "still working…" tick fills master window | tool runs on a fiber; master gets one final summary |
| Worktree side-effects | left dirty on failure | `snapshot.restore` between attempts; preflight refuses on dirty worktree |
| Criteria evaluation | LLM interprets a string | typed: command (deterministic) + judge (LLM-as-evaluator) + `requireBoth` |

📄 Spec: [`packages/opencode/specs/multi-agent/goal-driven.md`](packages/opencode/specs/multi-agent/goal-driven.md)

### 4. `opencode chat` — inline streaming REPL

Claude Code-style chat that scrolls in the normal terminal buffer. Fills the gap between the full-screen TUI (`opencode`) and the one-shot CLI (`opencode run`):

- Persistent session, multi-turn context preserved
- Slash commands `/exit /clear /help /id`
- `\` line continuation, Ctrl+C aborts in-flight turn (REPL stays alive), Ctrl+D exits
- Pre-flight provider check with friendly auth hint
- All errors caught + rendered inline — REPL never crashes mid-session
- Spinner while the model is working
- **Inline progress bar for `goal_driven` runs**: `◐ goal_driven · attempt 2/5 · 1m4s · subagent running`
- **Markdown rendering** for assistant text: bold/italic/inline code/fenced code blocks/headers/lists/blockquotes — small ~150-line ANSI renderer, no extra deps
- Honors `OC_TARGET_DIR` env so dev-wrapper cd-trampolining doesn't break path resolution

---

## Try it

```bash
# clone + install
git clone --branch fork/living-spec https://github.com/shizhigu/opencode.git
cd opencode && bun install

# auth (uses ChatGPT subscription via opencode's Codex auth)
bun dev auth login

# inline chat REPL — the new entry point
script/oc-dev.sh chat

# from any project dir
script/oc-dev.sh chat --dir ~/some/repo
```

Inside the REPL, ask the agent things like:

```
You: 用 speculate 工具试 2 种方法优化 src/foo.ts 里的 X 函数
You: 用 goal_driven 修 slow.test.ts 的失败,criteria 是 command bun test
```

The chat LLM picks the right tool. Tool output renders inline; goal-driven shows a live `◐ attempt N/M · elapsed · status` line.

---

## End-to-end smokes (real Codex, real git)

Each smoke seeds a tmp git repo and runs `opencode run` against real Codex (gpt-5.4). Provable evidence that the harness is wired correctly.

```bash
script/goal-driven-smoke.sh           # broken add() + bun test → 1 iter, branch lands the fix
script/goal-driven-judge-smoke.sh     # add JSDoc → judge accepts → branch
script/goal-driven-multi-iter-smoke.sh # strict no-builtins → recursion + ternary, 1 iter
script/goal-driven-hard-smoke.sh      # full recursive-descent expr evaluator, 17 tests, 1 iter
```

All converge in 1 iteration — Codex is too capable to fail on solvable tasks. The orchestration loop's restart + feedback-threading code path is covered deterministically by mock-LLM unit tests in `packages/opencode/test/multi-agent/goal-driven-loop.test.ts`. We tried explicitly instructing the subagent to fail its first attempt — it refused (`script/goal-driven-instructed-restart-smoke.sh`, kept as evidence of gpt-5.4's RLHF discipline).

---

## Test coverage

| Module | Tests |
|---|---|
| `test/living/` (rules / arbiter / pool / spec / suggestions / watcher) | 51 |
| `test/multi-agent/` (criteria-cmd, criteria-judge, loop, diff-provider, skeleton) | 30 |
| `test/tool/` (speculate, living_accept, goal_driven shells) | 16 |
| `test/cli/chat-render.test.ts` | 18 |
| `test/server/stream-onerror.test.ts` (regression for upstream PR #23482) | 1 |
| **Total in fork-added test files** | **~116** |

Plus the entire upstream test suite still green (~2055 tests).

`bun typecheck` clean. `bun test` clean.

---

## Upstream contributions

Two PRs filed against `anomalyco/opencode` from this fork:

| PR | Status | Issue(s) closed |
|---|---|---|
| [#23482 fix(server): pass onError to hono streaming endpoints](https://github.com/anomalyco/opencode/pull/23482) | open | [#17521](https://github.com/anomalyco/opencode/issues/17521), [#10631](https://github.com/anomalyco/opencode/issues/10631), [#16925](https://github.com/anomalyco/opencode/issues/16925) |
| [#23505 fix(tui): use sync themeMode getter](https://github.com/anomalyco/opencode/pull/23505) | open | [#23504](https://github.com/anomalyco/opencode/issues/23504) |

The first one resolves a year-old class of bug (raw stack traces dumped to user terminal on user-input errors) by passing `onError` to the three `streamSSE()` / `stream()` callsites that lacked it. Includes a static regression test that scans `src/server/routes/**` and fails if any new streaming endpoint is added without `onError`.

The second is a one-line typecheck fix on `dev` itself — `waitForThemeMode` doesn't exist on the pinned `@opentui/core` version.

---

## Architecture notes

A few non-obvious patterns reused throughout this fork's code:

### Late-bind to break Layer cycles

opencode's Effect-4 `Layer` system requires every dependency to be acyclic. Several of our additions naturally form cycles:

- `LivingSpec → SessionPrompt → ToolRegistry → speculate-tool → LivingSpec`
- `Criteria → SessionPrompt → ToolRegistry → goal_driven-tool → Criteria`
- `GoalDriven → SessionPrompt → ToolRegistry → goal_driven-tool → GoalDriven`

The fix in each case: the "lower" service (`LivingSpec`, `Criteria`, `GoalDriven`) doesn't list `SessionPrompt` as a Layer dep. Instead it exposes a `setPromptRunner(fn)` / `setSubagentRunner(fn)` / `setJudgeRunner(fn)` method that `SessionPrompt.layer` calls at startup once both services exist. Same pattern as `LivingPool.setRunner` already in the codebase.

### `ctx.extra` for tool ↔ service injection

`Tool.Def.execute(args, ctx)` returns `Effect<ExecuteResult, never, never>` — no error channel, no service requirements. Tools therefore can't directly `yield* SomeService`. Pattern (also used by upstream's `task` tool with `promptOps`): `SessionPrompt.resolveTools` injects a `livingSpecOps` / `livingSuggestionsOps` / `goalDrivenOps` object into `ctx.extra`, and the tool reads from there. This keeps the `ToolRegistry`'s service deps minimal and avoids the same Layer-cycle problem above.

### Snapshot vs worktree isolation

v1 of `goal_driven` uses opencode's existing `Snapshot.Service` (per-project bare git repo) for fork-point + restore between attempts, plus git plumbing for the winning commit. Documented as future work in the spec: real `git worktree add`-per-attempt isolation, which would lift the "host worktree must be clean" preflight requirement at the cost of invalidating subagent path-aware tool config (LSP roots, MCP servers, etc.).

---

## What this fork doesn't do (yet)

- **Real `git worktree add`-per-attempt** for `goal_driven` — instead refuses on dirty worktree
- **Memory system** — persistent learning across sessions (originally on the roadmap; `goal_driven` ate the time budget)
- **Resume-from-attempt-N** for >24h Goal-Driven runs
- **Per-attempt token budgets** in addition to iteration cap
- **Cost tracking + warnings** before each restart
- **TUI integration** for `goal_driven` progress (the chat REPL has it; the SolidJS TUI does not yet)

---

## Commit narrative

```
ab957dbff feat(chat): markdown rendering for assistant text in REPL
3af198516 test(multi-agent): hard-task smoke — recursive-descent expr evaluator
98af3fe00 docs(multi-agent): smoke proving Codex refuses to fail on instruction
2999526b1 test(multi-agent): strict-criteria smoke
77cfaeec9 feat(chat): goal_driven progress + judge-mode smoke
0e48dc2f3 fix(multi-agent): preflight refuses goal_driven on dirty worktree
7d60a9c5c test(multi-agent): real-Codex integration smoke (passing)
54c37d640 feat(tool): goal_driven Tool.Def + SubagentRunner wiring
ed52c4da7 feat(multi-agent): snapshot-based DiffProvider + wiring
bfdd659d3 feat(multi-agent): orchestration loop with restart
3094d972b feat(multi-agent): criteria evaluator (judge mode)
42ba8c63a feat(multi-agent): criteria evaluator (command mode)
2be7f5390 feat(multi-agent): scaffold GoalDriven service + spec
f1564ef69 fix(server): pass onError to all hono streams (PR #23482)
957705438 feat(cli): add opencode chat — inline streaming REPL
9f45c124d feat(living): expose speculate + living_accept as agent tools
5781984c3 refactor(cli): extract run.ts streaming render to run-render.ts
+ 5 prior commits for the Living Spec base (rule-driven daemon)
```
