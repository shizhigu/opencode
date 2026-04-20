/**
 * C4 acceptance test: orchestration loop with restart.
 *
 * Mocks the SubagentRunner + DiffProvider + JudgeRunner so we can drive
 * the loop deterministically without spinning up a real LLM or git
 * worktree. The point of this test is to lock in the LOOP behavior:
 *
 *   - first attempt fails criteria → restart with previous feedback
 *     threaded into the next subagent prompt
 *   - second attempt meets criteria → success, branch returned, attempts
 *     log captures both attempts
 *   - all attempts fail → max_iterations_reached error with lastFeedback
 *   - subagent produces no diff → recorded as "no_diff" status, restart
 *   - Started + AttemptStarted + AttemptCompleted + Finished events
 *     fire in the right order with the right payloads
 *
 * renderSubagentPrompt is also tested as a pure helper.
 */

import { describe, expect, it as plainIt } from "bun:test"
import { Effect, Layer } from "effect"
import { provideTmpdirInstance } from "../fixture/fixture"
import { testEffect } from "../lib/effect"
import { Bus } from "../../src/bus"
import * as CrossSpawnSpawner from "../../src/effect/cross-spawn-spawner"
import { GoalDriven, type DiffProvider, type SubagentRunner, renderSubagentPrompt } from "../../src/multi-agent/goal-driven"
import { Criteria } from "../../src/multi-agent/criteria"
import { MultiAgentEvent } from "../../src/multi-agent/event"

const layer = GoalDriven.layer.pipe(
  Layer.provideMerge(Criteria.defaultLayer),
  Layer.provideMerge(Bus.layer),
  Layer.provideMerge(CrossSpawnSpawner.defaultLayer),
)

const it = testEffect(layer)

const FORK = "fork-point"

function fakeDiffProvider(diffs: string[], opts?: { preflight?: { ok: false; reason: string } }): DiffProvider {
  let cursor = 0
  return {
    preflight: () =>
      opts?.preflight ? Effect.succeed(opts.preflight) : Effect.succeed({ ok: true as const }),
    start: () => Effect.succeed(FORK),
    diff: () =>
      Effect.sync(() => {
        const value = diffs[cursor] ?? ""
        cursor++
        return value
      }),
    reset: () => Effect.void,
    commitWinner: ({ branch }) => Effect.succeed({ ok: true as const, commit: "abcdef1234567890" + branch }),
  }
}

function fakeSubagentRunner(): SubagentRunner {
  // Always reports "completed". The diff content (controlled by diff
  // provider above) is what makes a turn pass or fail criteria.
  return () => Effect.succeed({ status: "completed" as const, sessionID: "ses_fake" })
}

describe("renderSubagentPrompt (pure)", () => {
  plainIt("includes goal, definition of done, and previous feedback when present", () => {
    const prompt = renderSubagentPrompt({
      goal: "make foo fast",
      criteria: { command: ["bun", "test"], describe: "no regressions" },
      previousAttempts: [
        { index: 0, feedback: "introduced an off-by-one" },
        { index: 1, feedback: "still failing edge case at n=0" },
      ],
    })
    expect(prompt).toContain("Goal: make foo fast")
    expect(prompt).toContain("`bun test` exits 0")
    expect(prompt).toContain("no regressions")
    expect(prompt).toContain("Attempt 1: introduced an off-by-one")
    expect(prompt).toContain("Attempt 2: still failing edge case at n=0")
    expect(prompt).toContain("Try a different approach")
  })

  plainIt("omits previous-attempts section on first run", () => {
    const prompt = renderSubagentPrompt({
      goal: "x",
      criteria: { command: ["true"] },
      previousAttempts: [],
    })
    expect(prompt).not.toContain("Previous attempts")
    expect(prompt).not.toContain("Try a different approach")
  })
})

describe("GoalDriven.run orchestration loop", () => {
  it.live("first attempt fails, second passes → success with both attempts logged", () =>
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const goalDriven = yield* GoalDriven.Service
        const bus = yield* Bus.Service
        const events: string[] = []
        yield* bus.subscribeCallback(MultiAgentEvent.Event.Started, () => events.push("started"))
        yield* bus.subscribeCallback(MultiAgentEvent.Event.AttemptStarted, () => events.push("attempt_started"))
        yield* bus.subscribeCallback(MultiAgentEvent.Event.AttemptCompleted, (e) =>
          events.push("attempt_completed:" + e.properties.status),
        )
        yield* bus.subscribeCallback(MultiAgentEvent.Event.Finished, (e) =>
          events.push("finished:" + e.properties.status),
        )
        yield* Effect.sleep("20 millis")

        // First attempt's diff makes "false" criterion fail; second attempt's
        // diff has the magic string the criteria-mock will accept.
        // Since command is just `true` it always passes; we use describe + a
        // judge runner mock that flips on the second call to differentiate.
        let judgeCall = 0
        const criteriaSvc = yield* Criteria.Service
        yield* criteriaSvc.setJudgeRunner(() =>
          Effect.succeed({
            text:
              ++judgeCall === 1
                ? '{"met":false,"reasoning":"first attempt: no fix yet"}'
                : '{"met":true,"reasoning":"looks good now"}',
          }),
        )

        yield* goalDriven.setSubagentRunner(fakeSubagentRunner())
        yield* goalDriven.setDiffProvider(fakeDiffProvider(["+ first try\n", "+ second try\n"]))

        const outcome = yield* goalDriven.run({
          goal: "demo",
          criteria: { describe: "the change is correct", command: ["true"] },
          maxIterations: 5,
        })

        expect(outcome.ok).toBe(true)
        if (outcome.ok) {
          expect(outcome.result.iterations).toBe(2)
          expect(outcome.result.branch).toMatch(/^goal-driven\//)
          expect(outcome.result.attempts).toHaveLength(2)
          expect(outcome.result.attempts[0].status).toBe("criteria_failed")
          expect(outcome.result.attempts[1].status).toBe("criteria_met")
          expect(outcome.result.summary).toContain("2/5 attempt(s)")
        }

        // Wait for last event to drain
        for (let i = 0; i < 50 && !events.some((e) => e.startsWith("finished:")); i++) {
          yield* Effect.sleep("20 millis")
        }
        expect(events).toContain("started")
        expect(events.filter((e) => e === "attempt_started")).toHaveLength(2)
        expect(events).toContain("attempt_completed:criteria_failed")
        expect(events).toContain("attempt_completed:criteria_met")
        expect(events).toContain("finished:success")
      }),
    ),
  )

  it.live("all attempts fail → max_iterations_reached error", () =>
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const goalDriven = yield* GoalDriven.Service

        const criteriaSvc = yield* Criteria.Service
        yield* criteriaSvc.setJudgeRunner(() =>
          Effect.succeed({
            text: '{"met":false,"reasoning":"still wrong"}',
          }),
        )

        yield* goalDriven.setSubagentRunner(fakeSubagentRunner())
        yield* goalDriven.setDiffProvider(fakeDiffProvider(["+x\n", "+y\n", "+z\n"]))

        const outcome = yield* goalDriven.run({
          goal: "impossible task",
          criteria: { describe: "must be perfect", command: ["true"] },
          maxIterations: 3,
        })

        expect(outcome.ok).toBe(false)
        if (!outcome.ok) {
          expect(outcome.error.type).toBe("max_iterations_reached")
          if (outcome.error.type === "max_iterations_reached") {
            expect(outcome.error.lastFeedback).toContain("still wrong")
            expect(outcome.error.bestAttempt).toBeDefined()
          }
        }
      }),
    ),
  )

  it.live("subagent produces no diff → no_diff status, restart, eventually exhausted", () =>
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const goalDriven = yield* GoalDriven.Service

        yield* goalDriven.setSubagentRunner(fakeSubagentRunner())
        yield* goalDriven.setDiffProvider(fakeDiffProvider(["", "", ""]))

        const outcome = yield* goalDriven.run({
          goal: "x",
          criteria: { command: ["true"] },
          maxIterations: 2,
        })

        expect(outcome.ok).toBe(false)
        if (!outcome.ok && outcome.error.type === "max_iterations_reached") {
          expect(outcome.error.bestAttempt?.status).toBe("no_diff")
        }
      }),
    ),
  )

  it.live("threads previous-attempt feedback into the next subagent prompt", () =>
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const goalDriven = yield* GoalDriven.Service

        const criteriaSvc = yield* Criteria.Service
        let judgeCall = 0
        yield* criteriaSvc.setJudgeRunner(() =>
          Effect.succeed({
            text:
              ++judgeCall === 1
                ? '{"met":false,"reasoning":"missing thing X"}'
                : '{"met":true,"reasoning":"fixed thing X"}',
          }),
        )

        const promptsSeen: string[] = []
        yield* goalDriven.setSubagentRunner((input) => {
          promptsSeen.push(input.prompt)
          return Effect.succeed({ status: "completed" as const })
        })
        yield* goalDriven.setDiffProvider(fakeDiffProvider(["+a\n", "+b\n"]))

        yield* goalDriven.run({
          goal: "test feedback threading",
          criteria: { describe: "fixed", command: ["true"] },
          maxIterations: 3,
        })

        expect(promptsSeen).toHaveLength(2)
        // First prompt should NOT mention previous attempts.
        expect(promptsSeen[0]).not.toContain("Previous attempts")
        // Second prompt MUST include the first attempt's feedback.
        expect(promptsSeen[1]).toContain("Previous attempts")
        expect(promptsSeen[1]).toContain("missing thing X")
      }),
    ),
  )

  it.live("preflight refusal short-circuits the loop and surfaces the reason verbatim", () =>
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const goalDriven = yield* GoalDriven.Service
        yield* goalDriven.setSubagentRunner(fakeSubagentRunner())
        yield* goalDriven.setDiffProvider(
          fakeDiffProvider([], {
            preflight: { ok: false, reason: "worktree dirty: please commit or stash first" },
          }),
        )
        const outcome = yield* goalDriven.run({
          goal: "x",
          criteria: { command: ["true"] },
          maxIterations: 5,
        })
        expect(outcome.ok).toBe(false)
        if (!outcome.ok) {
          expect(outcome.error.type).toBe("infrastructure")
          if (outcome.error.type === "infrastructure") {
            expect(outcome.error.reason).toContain("worktree dirty")
          }
        }
      }),
    ),
  )

  it.live("infrastructure error when no diff provider attached", () =>
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const goalDriven = yield* GoalDriven.Service
        // Intentionally do NOT call setDiffProvider — placeholder dies.
        yield* goalDriven.setSubagentRunner(fakeSubagentRunner())

        const outcome = yield* goalDriven.run({
          goal: "x",
          criteria: { command: ["true"] },
          maxIterations: 2,
        })

        expect(outcome.ok).toBe(false)
        if (!outcome.ok) {
          expect(outcome.error.type).toBe("infrastructure")
        }
      }),
    ),
  )
})
