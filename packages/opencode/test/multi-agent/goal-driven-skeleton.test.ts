/**
 * C1 acceptance test for the GoalDriven skeleton.
 *
 * The full orchestration loop (C4-C6) is not implemented yet; this test
 * just locks in the wiring:
 *
 * 1. The Service can be yielded from its Layer.
 * 2. Calling .run() with a minimal input emits BOTH a Started event and
 *    a Finished event on the Bus, in that order.
 * 3. The result is the expected `not implemented yet` infrastructure
 *    error shape so callers don't accidentally use the placeholder as
 *    if it worked.
 *
 * When C4 lands, this test stays — Started + Finished must always fire
 * regardless of internal implementation.
 */

import { describe, expect } from "bun:test"
import { Effect, Layer } from "effect"
import { provideTmpdirInstance } from "../fixture/fixture"
import { testEffect } from "../lib/effect"
import { Bus } from "../../src/bus"
import * as CrossSpawnSpawner from "../../src/effect/cross-spawn-spawner"
import { GoalDriven } from "../../src/multi-agent"
import { Criteria } from "../../src/multi-agent/criteria"
import { MultiAgentEvent } from "../../src/multi-agent/event"

const layer = GoalDriven.layer.pipe(
  Layer.provideMerge(Criteria.defaultLayer),
  Layer.provideMerge(Bus.layer),
  Layer.provideMerge(CrossSpawnSpawner.defaultLayer),
)

const it = testEffect(layer)

describe("GoalDriven C1 skeleton", () => {
  it.live("emits Started + Finished events and returns infra error", () =>
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const goalDriven = yield* GoalDriven.Service
        const bus = yield* Bus.Service

        const seen: string[] = []
        yield* bus.subscribeCallback(MultiAgentEvent.Event.Started, () => {
          seen.push("started")
        })
        yield* bus.subscribeCallback(MultiAgentEvent.Event.Finished, () => {
          seen.push("finished")
        })

        // Allow subscribers to wire up before we publish.
        yield* Effect.sleep("20 millis")

        const outcome = yield* goalDriven.run({
          goal: "trivial: confirm wiring",
          criteria: { command: ["true"] },
          maxIterations: 1,
        })

        expect(outcome.ok).toBe(false)
        if (!outcome.ok) {
          expect(outcome.error.type).toBe("infrastructure")
          if (outcome.error.type === "infrastructure") {
            // C1 said "not implemented yet"; C4 says "diff provider unavailable"
            // both are acceptable infrastructure-level signals — what matters is
            // the wiring (events + result shape), not the message.
            expect(outcome.error.reason.length).toBeGreaterThan(0)
          }
        }

        // Event delivery is async; give the bus a tick to drain.
        for (let i = 0; i < 50 && seen.length < 2; i++) {
          yield* Effect.sleep("20 millis")
        }
        expect(seen).toEqual(["started", "finished"])
      }),
    ),
  )
})
