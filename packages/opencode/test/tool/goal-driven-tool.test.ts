/**
 * Unit test for the goal_driven Tool.Def shell.
 *
 * Mirrors the speculate-tool.test.ts pattern: mock GoalDrivenOps via
 * ctx.extra so we can drive the tool without spinning up the real
 * orchestration loop. The point is to lock in the tool's input/output
 * contract — parameter validation, success rendering, error rendering,
 * and the "ops missing" failure mode.
 */

import { describe, expect } from "bun:test"
import { Effect, Layer } from "effect"
import { provideTmpdirInstance } from "../fixture/fixture"
import { testEffect } from "../lib/effect"
import { GoalDrivenTool, type GoalDrivenOps } from "../../src/tool/goal_driven"
import * as Tool from "../../src/tool/tool"
import { Truncate } from "../../src/tool"
import { Agent } from "../../src/agent/agent"
import * as CrossSpawnSpawner from "../../src/effect/cross-spawn-spawner"
import type { GoalDrivenResult, GoalDrivenError, GoalDrivenInput } from "../../src/multi-agent/goal-driven"

const layer = Layer.mergeAll(Truncate.defaultLayer, Agent.defaultLayer, CrossSpawnSpawner.defaultLayer)
const it = testEffect(layer)

function makeCtx(extra: Record<string, unknown>) {
  return {
    sessionID: "ses_x" as never,
    messageID: "msg_x" as never,
    agent: "build",
    abort: new AbortController().signal,
    callID: "call_x",
    extra,
    messages: [],
    metadata: () => Effect.void,
    ask: () => Effect.void,
  } as unknown as Tool.Context
}

describe("goal_driven tool", () => {
  it.live("renders winner output when ops.run succeeds", () =>
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const fakeResult: GoalDrivenResult = {
          iterations: 2,
          branch: "goal-driven/abc-123",
          finalDiff: "--- a\n+++ b\n@@ -1 +1 @@\n-x\n+y\n",
          attempts: [
            {
              index: 0,
              attemptID: "gatt_one" as never,
              status: "criteria_failed",
              criteria: { met: false, feedback: "first try wrong" },
              feedback: "first try wrong",
              diffSize: 10,
              durationMs: 1000,
            },
            {
              index: 1,
              attemptID: "gatt_two" as never,
              status: "criteria_met",
              criteria: { met: true },
              diffSize: 14,
              durationMs: 1500,
            },
          ],
          summary: "Goal achieved in 2/5 attempt(s). Committed to branch `goal-driven/abc-123`.",
        }
        const captured: { input?: GoalDrivenInput } = {}
        const ops: GoalDrivenOps = {
          run: (input) => {
            captured.input = input
            return Effect.succeed({ ok: true as const, result: fakeResult })
          },
        }

        const def = yield* Effect.flatMap(GoalDrivenTool, Tool.init)
        const result = yield* def.execute(
          {
            goal: "make foo work",
            criteria: { command: ["bun", "test"] },
            max_iterations: 5,
            attempt_timeout_minutes: 3,
          },
          makeCtx({ goalDrivenOps: ops }),
        )

        // Captured params surface to the underlying ops correctly.
        expect(captured.input?.goal).toBe("make foo work")
        expect(captured.input?.criteria.command).toEqual(["bun", "test"])
        expect(captured.input?.maxIterations).toBe(5)
        expect(captured.input?.attemptTimeoutMs).toBe(3 * 60_000)

        // Output rendering.
        expect(result.title).toBe("goal_driven: 2 iter → goal-driven/abc-123")
        expect(result.output).toContain("Branch: goal-driven/abc-123")
        expect(result.output).toContain("Iterations: 2")
        expect(result.output).toContain("--- Winner Diff")
        expect(result.output).toContain("git cherry-pick")
        expect(result.metadata).toMatchObject({
          iterations: 2,
          branch: "goal-driven/abc-123",
        })
      }),
    ),
  )

  it.live("renders helpful guidance when max_iterations_reached", () =>
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const err: GoalDrivenError = {
          type: "max_iterations_reached",
          lastFeedback: "test still failing on n=0",
          bestAttempt: {
            index: 4,
            attemptID: "gatt_best" as never,
            status: "criteria_failed",
            criteria: { met: false, feedback: "test still failing on n=0" },
            diffSize: 200,
            durationMs: 2000,
          },
        }
        const ops: GoalDrivenOps = { run: () => Effect.succeed({ ok: false as const, error: err }) }

        const def = yield* Effect.flatMap(GoalDrivenTool, Tool.init)
        const result = yield* def.execute(
          { goal: "x", criteria: { command: ["true"] } },
          makeCtx({ goalDrivenOps: ops }),
        )

        expect(result.title).toContain("exhausted")
        expect(result.output).toContain("test still failing on n=0")
        expect(result.output).toContain("rephrase the goal")
        expect(result.metadata.errorType).toBe("max_iterations_reached")
      }),
    ),
  )

  it.live("renders infrastructure error verbatim", () =>
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const ops: GoalDrivenOps = {
          run: () =>
            Effect.succeed({
              ok: false as const,
              error: { type: "infrastructure" as const, reason: "diff provider unavailable" },
            }),
        }
        const def = yield* Effect.flatMap(GoalDrivenTool, Tool.init)
        const result = yield* def.execute(
          { goal: "x", criteria: { command: ["true"] } },
          makeCtx({ goalDrivenOps: ops }),
        )
        expect(result.title).toContain("infrastructure")
        expect(result.output).toContain("diff provider unavailable")
        expect(result.metadata.errorType).toBe("infrastructure")
      }),
    ),
  )

  it.live("dies if goalDrivenOps not provided", () =>
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const def = yield* Effect.flatMap(GoalDrivenTool, Tool.init)
        const exit = yield* Effect.exit(
          def.execute({ goal: "x", criteria: { command: ["true"] } }, makeCtx({})),
        )
        expect(exit._tag).toBe("Failure")
        const cause: any = exit._tag === "Failure" ? exit.cause : undefined
        const flat = JSON.stringify(cause, (_k, v) => (v instanceof Error ? v.message : v))
        expect(flat).toContain("requires goalDrivenOps")
      }),
    ),
  )

  it.live("rejects criteria with neither command nor describe", () =>
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const ops: GoalDrivenOps = { run: () => Effect.succeed({ ok: true as const, result: {} as never }) }
        const def = yield* Effect.flatMap(GoalDrivenTool, Tool.init)
        // Tool.execute throws on validation failure; capture via Exit.
        const exit = yield* Effect.exit(
          def.execute(
            { goal: "x", criteria: {} as never },
            makeCtx({ goalDrivenOps: ops }),
          ),
        )
        expect(exit._tag).toBe("Failure")
      }),
    ),
  )
})
