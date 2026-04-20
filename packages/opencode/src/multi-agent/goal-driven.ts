/**
 * GoalDriven multi-agent harness.
 *
 * Engineered counterpart to the Goal-Driven prompt template
 * (https://github.com/lidangzzz/Goal-Driven). Same semantics — subagent
 * works toward a goal, master verifies against criteria, restart on
 * failure — but with deterministic orchestration in code instead of
 * relying on the master LLM to faithfully implement the loop in its head.
 *
 * Spec: packages/opencode/specs/multi-agent/goal-driven.md
 *
 * This file (C1) is the scaffold: Service trait, Layer wiring, no-op
 * `run` placeholder. C2-C7 fill in the criteria evaluator, the
 * orchestration loop, worktree isolation, and the public Tool wrapper.
 */

import { Context, Effect, Layer } from "effect"
import { Bus } from "@/bus"
import { Log } from "@/util"
import { Event } from "./event"
import type { CriteriaResult } from "./event"
import { TaskID } from "./schema"

const log = Log.create({ service: "multi-agent.goal-driven" })

/**
 * Tool / agent-friendly input. Mirrors the public-interface block in
 * the spec. `criteria` carries either a command (deterministic), a
 * description (LLM-judged), or both (AND-ed by default).
 */
export interface GoalDrivenInput {
  /** North-star objective for the subagent (natural language). */
  goal: string
  /** What "done" means. Provide command, describe, or both. */
  criteria: {
    /** Shell command run from the attempt's worktree; exit 0 = met. */
    command?: string[]
    /** Free-text description used by the judge evaluator. */
    describe?: string
    /** When both command + describe given, require both to pass. Default true. */
    requireBoth?: boolean
  }
  /** Hard cap on attempts. Default 5, ceiling 20. */
  maxIterations?: number
  /** Subagent persona. Default "build". */
  agent?: string
  /** Model override, "providerID/modelID". Default subagent's default. */
  model?: string
  /** Restart subagent if it goes this many minutes without activity. Default 5. */
  idleMinutes?: number
}

export interface AttemptLog {
  index: number
  attemptID: string
  status: "criteria_met" | "criteria_failed" | "subagent_idle" | "timeout" | "no_diff"
  criteria: CriteriaResult
  feedback?: string
  diffSize: number
  durationMs: number
}

export interface GoalDrivenResult {
  iterations: number
  /** Pre-committed branch name like `goal-driven/<short>` containing the winning diff. */
  branch: string
  /** Unified diff of the winning attempt vs the fork point. */
  finalDiff: string
  attempts: AttemptLog[]
  /** Human-readable, one-paragraph summary suitable for the chat LLM to relay. */
  summary: string
}

export type GoalDrivenError =
  | { type: "max_iterations_reached"; lastFeedback: string; bestAttempt: AttemptLog | undefined }
  | { type: "no_diff"; reason: string }
  | { type: "infrastructure"; reason: string }

export interface Interface {
  /**
   * Run the full Goal-Driven loop. Blocks until either criteria are met
   * (success) or `maxIterations` is exhausted (error). Bus events fire
   * for every state transition so a REPL or HTTP client can render
   * progress without polling.
   */
  readonly run: (
    input: GoalDrivenInput,
  ) => Effect.Effect<{ ok: true; result: GoalDrivenResult } | { ok: false; error: GoalDrivenError }>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/MultiAgent/GoalDriven") {}

const HARD_CAP_ITERATIONS = 20
const DEFAULT_ITERATIONS = 5
const DEFAULT_IDLE_MINUTES = 5
void HARD_CAP_ITERATIONS
void DEFAULT_ITERATIONS
void DEFAULT_IDLE_MINUTES

export const layer: Layer.Layer<Service, never, Bus.Service> = Layer.effect(
  Service,
  Effect.gen(function* () {
    const bus = yield* Bus.Service

    /**
     * C1 placeholder. Emits Started + Finished events so plumbing can be
     * smoke-tested, then returns infrastructure error. C4 replaces this
     * with the real orchestration loop.
     */
    const runImpl = Effect.fn("GoalDriven.run")(function* (input: GoalDrivenInput) {
      const taskID = TaskID.ascending()
      const maxIterations = Math.max(1, Math.min(HARD_CAP_ITERATIONS, input.maxIterations ?? DEFAULT_ITERATIONS))

      log.info("goal-driven start (skeleton — no real subagent yet)", {
        taskID,
        goal: input.goal.slice(0, 80),
        maxIterations,
      })

      yield* bus.publish(Event.Started, {
        taskID,
        goal: input.goal,
        maxIterations,
      })

      yield* bus.publish(Event.Finished, {
        taskID,
        status: "error" as const,
        iterations: 0,
        reason: "GoalDriven.run not implemented yet (C1 skeleton)",
      })

      return {
        ok: false as const,
        error: {
          type: "infrastructure" as const,
          reason: "GoalDriven.run not implemented yet (C1 skeleton)",
        },
      }
    })

    return Service.of({
      run: runImpl,
    })
  }),
)

export const defaultLayer = Layer.suspend(() => layer.pipe(Layer.provide(Bus.layer)))

export * as GoalDriven from "./goal-driven"
