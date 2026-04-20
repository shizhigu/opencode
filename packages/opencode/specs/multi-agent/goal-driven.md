# Goal-Driven multi-agent harness

> Engineered counterpart to the [Goal-Driven prompt template](https://github.com/lidangzzz/Goal-Driven). Same semantics, but turned into a first-class opencode tool with deterministic orchestration, hard cost ceilings, worktree isolation, and observable progress — instead of relying on the master LLM to faithfully implement the loop in its own head.

## Goal of this feature

Ship a `goal_driven(goal, criteria, max_iterations?)` tool that any agent can call from chat. Internally it runs an LLM **subagent** in an isolated git worktree, periodically checks the user-supplied **criteria**, restarts the subagent with a fresh context if criteria fail, and returns success once criteria are met (or hits the iteration cap).

## Criteria for "done"

This feature itself ships when:

- `bun typecheck` is green on the multi-agent module + tool
- `bun test test/multi-agent/` covers: criteria evaluator (command + judge), restart loop with mock LLM, worktree isolation
- `bun test test/tool/goal-driven-tool.test.ts` covers the Tool.Def shell (input → ops → output, mock ops)
- `script/goal-driven-smoke.sh` runs end-to-end with real Codex on a fixture task and exits 0:
  - fixture: optimize `slow.ts` until `bun test slow.test.ts` exits 0 (real test we author)
  - assert: criteria pass within `max_iterations`, ≥1 attempt landed on a `goal-driven/` git branch, host worktree clean

## Why "engineered" over the prompt template

| Property | Prompt template | This tool |
|---|---|---|
| `max_iterations` enforcement | soft hint to the LLM | hard cap in code |
| Per-attempt context | inherits master conversation | fresh `Session` each restart |
| Master context pollution | every "still working…" tick fills master window | tool runs on a fiber; master gets one final summary |
| Worktree side-effects | left in current cwd on failure | each attempt in own worktree, dropped on failure |
| Criteria evaluation | LLM interprets a string | typed: command (deterministic) + judge (LLM-as-evaluator) |
| Composability | text only | callable from any agent, chainable with `speculate` / `living_accept` |
| Cost ceiling | none | `max_iterations` × per-attempt token budget |

## Public interface

```ts
goal_driven(input: {
  goal: string                                       // natural language, the north star
  criteria: {
    command?: string[]                               // deterministic check, exit 0 = met
    describe?: string                                // judged by an evaluator LLM
    requireBoth?: boolean                            // when both given, both must pass (default true)
  }
  max_iterations?: number                            // default 5, hard cap 20
  agent?: string                                     // subagent role (default "build")
  model?: string                                     // override the subagent's model
  idle_minutes?: number                              // restart subagent if no activity for N min (default 5)
}): Effect<
  | { ok: true; result: GoalDrivenResult }
  | { ok: false; error: GoalDrivenError }
>

interface GoalDrivenResult {
  iterations: number
  finalDiff: string
  branch: string                                    // "goal-driven/<short>" pre-committed branch
  attempts: AttemptLog[]                            // per-iteration: outcome, criteria result, brief feedback
  summary: string                                   // human-readable
}

interface AttemptLog {
  index: number
  branchID: string
  status: "criteria_met" | "criteria_failed" | "subagent_idle" | "timeout"
  criteria: CriteriaResult
  feedback?: string                                 // what the next attempt should fix
  diffSize: number
  durationMs: number
}

type GoalDrivenError =
  | { type: "max_iterations_reached"; lastFeedback: string; bestAttempt: AttemptLog }
  | { type: "no_diff"; reason: string }             // subagent never edited anything
  | { type: "infrastructure"; reason: string }      // worktree, git, snapshot failure
```

## Architecture

```
                 ┌─ chat LLM (master) ─────────────────────┐
                 │  calls goal_driven(goal, criteria, ...)  │
                 │  blocks until tool returns                │
                 └────────────────┬─────────────────────────┘
                                  │
                                  ▼
              ┌─────────────────────────────────────────────┐
              │   GoalDriven.Service.run (Effect fiber)     │
              │                                              │
              │   forkPoint = snap.track()                   │
              │   for i in 0..max_iterations:                │
              │     worktree = createWorktree(forkPoint)     │
              │     subagent = sessions.create(...)          │
              │     bus.publish(AttemptStarted)              │
              │                                              │
              │     prompt = render(goal, prevAttempts)      │
              │     subagentResult = sessionPrompt.prompt({  │
              │       sessionID: subagent.id,                │
              │       agent: input.agent,                    │
              │       parts: [{ type: "text", text: prompt}] │
              │     }).timeout(idle_minutes * 60s)           │
              │                                              │
              │     diff = snap.diff(forkPoint, in worktree) │
              │     criteriaResult = evaluator.check(        │
              │       { goal, criteria, diff, worktree }     │
              │     )                                         │
              │     bus.publish(AttemptCompleted, {...})     │
              │                                              │
              │     if criteriaResult.met:                   │
              │       commit diff to goal-driven/<short>     │
              │       return { ok: true, ... }               │
              │     else:                                    │
              │       prevAttempts.push({ feedback })        │
              │       drop worktree                          │
              │                                              │
              │   return { ok: false,                        │
              │     error: max_iterations_reached, ... }     │
              └──────────────────────────────────────────────┘
```

## Key design decisions

### 1. Master is the chat LLM, not a separate "master agent" service

The Goal-Driven prompt template assumes the master is a distinct LLM persona that watches the subagent. We collapse that: **the chat LLM (already talking to the user) IS the master**. Its only "master" responsibility is calling `goal_driven(...)` once with sane goal + criteria, then waiting for the result. This keeps the chat context clean — no orchestration noise leaks into the conversation.

### 2. Subagent gets fresh context every restart

Each iteration creates a brand new `Session` with no message history. The subagent is told:

```
Goal: <user-supplied goal>
Criteria: <serialized criteria>

Previous attempts (most recent last):
  Attempt 1: <feedback or "no diff produced">
  Attempt 2: <feedback>
  ...

Work toward the goal. Stop when you believe criteria are satisfied.
```

This is closer to Goal-Driven's "restart with same name" pattern. We don't carry the failed attempt's chat history forward — just a one-line summary of what didn't work. This avoids the subagent doubling down on a wrong path because its context is full of justifications for it.

### 3. Snapshot-based isolation in v1, real worktree-per-attempt as future work

The orchestrator talks to a `DiffProvider` interface (start/diff/reset/commitWinner) — concrete implementations are pluggable. v1 ships a snapshot-based provider that uses opencode's existing `Snapshot.Service`:

- `start()` calls `snapshot.track()` to capture a fork token
- `diff(forkPoint)` calls `snapshot.diff(forkPoint)` to get the unified diff vs the fork
- `reset(forkPoint)` calls `snapshot.restore(forkPoint)` to roll the host worktree back between attempts
- `commitWinner(...)` uses git plumbing (apply --cached → write-tree → commit-tree → update-ref) to land the winning diff on a fresh `goal-driven/<short>` branch — same pattern as `LivingSuggestions.commitToBranch`

Why not real `git worktree add` per attempt:

- opencode subagents already run in the user's project (path-aware tools, LSP roots, MCP server config, etc.). Spinning up a fresh worktree per attempt would invalidate all of that.
- Goal-Driven is sequential (one attempt at a time), so there's no race between attempts in the shared worktree — the snapshot restore is enough to make each attempt see a clean slate.
- Real worktree isolation is captured in "Out of scope for v1" below.

The DiffProvider abstraction means a future implementation (real worktree, ephemeral container, etc.) can swap in without changing the orchestration loop.

### 4. Criteria types

```ts
{ command: ["bun", "test"] }                                    // deterministic
{ describe: "the React component renders without errors" }      // LLM-judged
{ command: [...], describe: "...", requireBoth: true }          // both, AND-ed (default)
```

Command mode is preferred — it's reproducible and cheap. Judge mode is the escape hatch for "I can't write a script for this" cases. When both are given (the recommended pattern), command provides a hard floor and judge catches softer regressions.

### 5. `goal-driven/` branches accumulate as a trail

Each successful run pre-commits to `goal-driven/<short-id>`. Multiple runs leave multiple branches. The user can `git log --all --oneline | grep goal-driven` to audit history. Failed iterations DO NOT leave branches — only the winning attempt's diff is committed.

### 6. Preflight refuses on dirty worktree

Because v1 uses snapshot-based isolation (the host worktree is mutated by each subagent attempt and rolled back via `snapshot.restore`), starting on a dirty worktree could clobber the user's uncommitted work. The orchestrator therefore calls `DiffProvider.preflight()` before the very first attempt. The snapshot provider checks:

1. cwd is inside a git worktree (`git rev-parse --is-inside-work-tree`)
2. HEAD exists (the winning attempt is committed parented at HEAD)
3. `git status --porcelain` is empty (no uncommitted or untracked changes)

On any failure the orchestrator returns an `infrastructure` error with a human-readable, actionable reason — no LLM tokens are billed. This restriction will lift when worktree-per-attempt isolation lands (see "Out of scope for v1").

### 7. Idle detection drives restart

If the subagent's session goes 5 minutes (configurable) without any new message-part event, the orchestrator assumes it's stuck and restarts. This catches:

- Hallucinated completion (subagent says "I'm done!" but `criteria` not met → check criteria, fail, restart)
- Dead loop (subagent stuck reading the same file forever → idle timeout → restart)
- Real completion (subagent stops because it's done → check criteria, met → return success)

## Bus events

```ts
GoalDriven.Event.Started        { taskID, goal, max_iterations }
GoalDriven.Event.AttemptStarted { taskID, attemptIndex, branchID, worktreePath }
GoalDriven.Event.AttemptCompleted { taskID, attemptIndex, status, criteria, feedback?, diffSize }
GoalDriven.Event.Finished       { taskID, status: "success" | "exhausted", iterations }
```

REPL subscribes and renders a progress line. Headless API can stream them via the existing SSE event endpoint.

## What we explicitly DO NOT do

- **No reviewer/critic agent.** The user explicitly rejected the adversarial pair pattern. Goal-Driven philosophy is "subagent works, master verifies via criteria" — no third-party reviewer in the loop.
- **No recursive subagent spawning.** v1 is one subagent at a time. The subagent has the existing `task` tool already if it wants to spin off short subtasks, but `goal_driven` itself is not recursively callable from inside a `goal_driven` subagent (would risk runaway cost).
- **No infinite runs.** `max_iterations` is a hard cap (default 5, ceiling 20). For 300-hour Goal-Driven runs in the original spirit, we'd need to add resume-from-attempt-N support and persistent state — not in v1.
- **No automatic accept to user worktree.** Like `speculate`, we commit to a `goal-driven/<short>` branch. The chat LLM tells the user; user decides when to merge.

## Composability

The chat LLM can chain:

```
goal_driven (run for 5 attempts till tests pass)
   ↓ returns { branch: "goal-driven/abc123", finalDiff: ... }
living_accept (or user's manual git cherry-pick / git merge)
```

Or:

```
speculate (try N approaches, pick best)
   ↓ returns winner with verifier output
goal_driven (refine the winner until extra criteria pass)
```

These compositions are not hard-coded; they emerge from the chat LLM choosing tools.

## Out of scope for v1, future work

- Real `git worktree add` per attempt (parallel attempts; subagent dev servers + installs that don't disturb the host worktree)
- Resume-from-attempt-N for >24h runs
- Per-attempt token budgets (in addition to iteration count)
- Live REPL progress dashboard (will land in REPL polish phase)
- A "manager" agent that decides between speculate / iterate / goal_driven based on task shape
- Cost tracking + warnings before each restart
