/**
 * C2 acceptance test: command-mode criteria evaluator.
 *
 * Covers the four behaviors the orchestration loop will rely on:
 *
 *   - exit 0 → met=true, no feedback
 *   - exit non-zero → met=false, feedback contains stderr tail
 *   - timeout → met=false, feedback mentions the timeout
 *   - no command + no describe → met=true (caller is responsible for
 *     validating they configured at least one — evaluator must not
 *     crash, since GoalDriven may legitimately call with describe-only
 *     once C3 lands)
 *
 * The judge placeholder in this commit returns met=false; we test that
 * a describe-only configuration reports met=false (so describe-only
 * callers can't accidentally treat the placeholder as success).
 */

import { describe, expect } from "bun:test"
import { Effect, Layer } from "effect"
import { provideTmpdirInstance } from "../fixture/fixture"
import { testEffect } from "../lib/effect"
import { Criteria } from "../../src/multi-agent/criteria"
import * as CrossSpawnSpawner from "../../src/effect/cross-spawn-spawner"

const layer = Criteria.layer.pipe(Layer.provideMerge(CrossSpawnSpawner.defaultLayer))
const it = testEffect(layer)

describe("Criteria.evaluate (command mode)", () => {
  it.live("exit 0 → met=true, no feedback", () =>
    provideTmpdirInstance((cwd) =>
      Effect.gen(function* () {
        const criteria = yield* Criteria.Service
        const result = yield* criteria.evaluate({
          command: ["true"],
          cwd,
        })
        expect(result.met).toBe(true)
        expect(result.feedback).toBeUndefined()
        expect(result.command?.exit).toBe(0)
      }),
    ),
  )

  it.live("exit non-zero → met=false, feedback carries stderr tail", () =>
    provideTmpdirInstance((cwd) =>
      Effect.gen(function* () {
        const criteria = yield* Criteria.Service
        const result = yield* criteria.evaluate({
          command: ["sh", "-c", "echo 'something broke' 1>&2; exit 7"],
          cwd,
        })
        expect(result.met).toBe(false)
        expect(result.command?.exit).toBe(7)
        expect(result.feedback).toContain("exited 7")
        expect(result.feedback).toContain("something broke")
      }),
    ),
  )

  it.live("timeout → met=false, feedback mentions timeout", () =>
    provideTmpdirInstance((cwd) =>
      Effect.gen(function* () {
        const criteria = yield* Criteria.Service
        const result = yield* criteria.evaluate({
          command: ["sh", "-c", "sleep 5"],
          cwd,
          commandTimeoutMs: 200,
        })
        expect(result.met).toBe(false)
        expect(result.feedback).toContain("timed out")
      }),
    ),
  )

  it.live("describe-only → met=false until C3 (judge is a placeholder)", () =>
    provideTmpdirInstance((cwd) =>
      Effect.gen(function* () {
        const criteria = yield* Criteria.Service
        const result = yield* criteria.evaluate({
          describe: "the codebase has zero TODO comments",
          cwd,
        })
        expect(result.met).toBe(false)
        expect(result.feedback).toContain("judge")
      }),
    ),
  )

  it.live("requireBoth=true with command pass + judge placeholder → met=false", () =>
    provideTmpdirInstance((cwd) =>
      Effect.gen(function* () {
        const criteria = yield* Criteria.Service
        const result = yield* criteria.evaluate({
          command: ["true"],
          describe: "softer check",
          cwd,
          requireBoth: true,
        })
        // command pass alone isn't enough when both required
        expect(result.met).toBe(false)
      }),
    ),
  )

  it.live("requireBoth=false with command pass + judge placeholder → met=true", () =>
    provideTmpdirInstance((cwd) =>
      Effect.gen(function* () {
        const criteria = yield* Criteria.Service
        const result = yield* criteria.evaluate({
          command: ["true"],
          describe: "softer check",
          cwd,
          requireBoth: false,
        })
        // OR semantics: command alone passes
        expect(result.met).toBe(true)
      }),
    ),
  )

  it.live("no command + no describe → met=true (degenerate)", () =>
    provideTmpdirInstance((cwd) =>
      Effect.gen(function* () {
        const criteria = yield* Criteria.Service
        const result = yield* criteria.evaluate({ cwd })
        expect(result.met).toBe(true)
      }),
    ),
  )
})
