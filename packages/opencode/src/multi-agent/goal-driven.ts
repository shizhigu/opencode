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
 * C4: real orchestration loop. SubagentRunner + DiffProvider are
 * late-bound (set by SessionPrompt.layer / Snapshot.Service at startup
 * via setSubagentRunner / setDiffProvider) so this layer doesn't pull
 * SessionPrompt or Snapshot into its R, which would re-create the
 * Criteria → SessionPrompt → ToolRegistry → goal_driven → GoalDriven
 * cycle. C5 will add per-attempt git worktree isolation by replacing
 * the snapshot-based DiffProvider with a worktree-aware one.
 */

import { Context, Effect, Layer } from "effect"
import { Bus } from "@/bus"
import { Log } from "@/util"
import { Event } from "./event"
import type { CriteriaResult } from "./event"
import { Criteria } from "./criteria"
import { TaskID, AttemptID } from "./schema"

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
  /** Total attempt time budget in ms. Default 300000 (5 min). */
  attemptTimeoutMs?: number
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

/**
 * Late-bound LLM driver. SessionPrompt.layer wires this in at startup
 * so GoalDriven doesn't take a hard dep on SessionPrompt (would create
 * the cycle described in the file header). The runner spawns / drives
 * a subagent session for one attempt and resolves when the subagent
 * goes idle or hits its timeout.
 */
export type SubagentRunner = (input: {
  prompt: string
  agent: string
  model?: string
  /** Per-attempt wall-clock budget. Runner must enforce. */
  timeoutMs: number
}) => Effect.Effect<{ status: "completed" | "idle" | "timeout"; sessionID?: string }>

/**
 * Late-bound diff capture. C4 uses Snapshot.Service which compares the
 * shared worktree against a fork-point. C5 swaps this out for a
 * worktree-per-attempt diff provider so attempts don't fight each
 * other. The orchestrator only sees this interface either way.
 */
export type DiffProvider = {
  /**
   * Pre-attempt safety check. Returns ok if it's safe to mutate the
   * worktree (git repo present, no uncommitted changes that could be
   * clobbered by snapshot.restore between attempts). On a `not_safe`
   * verdict the orchestrator refuses to run and surfaces `reason` to
   * the user verbatim — it must be human-readable + actionable.
   */
  preflight: () => Effect.Effect<{ ok: true } | { ok: false; reason: string }>
  /** Capture the fork point at task start. Returns an opaque token. */
  start: () => Effect.Effect<string>
  /** Compute unified diff vs the fork point at the end of an attempt. */
  diff: (forkPoint: string) => Effect.Effect<string>
  /** Roll the worktree back to the fork point between attempts. */
  reset: (forkPoint: string) => Effect.Effect<void>
  /** Final commit of the winning attempt to a `goal-driven/<short>` branch. */
  commitWinner: (input: {
    forkPoint: string
    diff: string
    branch: string
    message: string
  }) => Effect.Effect<{ ok: true; commit: string } | { ok: false; error: string }>
}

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

  readonly setSubagentRunner: (fn: SubagentRunner) => Effect.Effect<void>
  readonly setDiffProvider: (provider: DiffProvider) => Effect.Effect<void>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/MultiAgent/GoalDriven") {}

const HARD_CAP_ITERATIONS = 20
const DEFAULT_ITERATIONS = 5
const DEFAULT_ATTEMPT_TIMEOUT_MS = 300_000

/**
 * Render the message we send to each fresh subagent session. Pure
 * function so it's unit-testable. The subagent gets:
 *   - the goal verbatim
 *   - a one-line summary of what previous attempts did wrong (NOT the
 *     full chat history — Goal-Driven philosophy: fresh context per
 *     restart, just enough memory to avoid repeating mistakes)
 *   - a description of what "done" looks like, derived from criteria
 */
export function renderSubagentPrompt(input: {
  goal: string
  criteria: GoalDrivenInput["criteria"]
  previousAttempts: { index: number; feedback: string }[]
}): string {
  const lines: string[] = []
  lines.push(`Goal: ${input.goal}`)
  lines.push("")
  lines.push("Definition of done:")
  if (input.criteria.command) {
    lines.push(`  - shell command \`${input.criteria.command.join(" ")}\` exits 0`)
  }
  if (input.criteria.describe) {
    lines.push(`  - ${input.criteria.describe}`)
  }
  if (input.previousAttempts.length > 0) {
    lines.push("")
    lines.push("Previous attempts to learn from (most recent last):")
    for (const a of input.previousAttempts) {
      lines.push(`  - Attempt ${a.index + 1}: ${a.feedback}`)
    }
    lines.push("")
    lines.push("Try a different approach this time. Do not repeat the failed paths above.")
  }
  lines.push("")
  lines.push(
    "Work toward the goal directly. Edit files, run commands, and verify your work. When you believe the criteria are satisfied, stop and report.",
  )
  return lines.join("\n")
}

const placeholderRunner: SubagentRunner = () =>
  Effect.die(new Error("GoalDriven: no subagent runner attached. SessionPrompt.layer should call setSubagentRunner."))

const placeholderDiff: DiffProvider = {
  preflight: () => Effect.succeed({ ok: false as const, reason: "GoalDriven: no diff provider attached" }),
  start: () => Effect.die(new Error("GoalDriven: no diff provider attached.")),
  diff: () => Effect.die(new Error("GoalDriven: no diff provider attached.")),
  reset: () => Effect.die(new Error("GoalDriven: no diff provider attached.")),
  commitWinner: () => Effect.die(new Error("GoalDriven: no diff provider attached.")),
}

export const layer: Layer.Layer<Service, never, Bus.Service | Criteria.Service> = Layer.effect(
  Service,
  Effect.gen(function* () {
    const bus = yield* Bus.Service
    const criteria = yield* Criteria.Service

    let subagentRunner: SubagentRunner = placeholderRunner
    let diffProvider: DiffProvider = placeholderDiff

    const runImpl = Effect.fn("GoalDriven.run")(function* (input: GoalDrivenInput) {
      const taskID = TaskID.ascending()
      const maxIterations = Math.max(1, Math.min(HARD_CAP_ITERATIONS, input.maxIterations ?? DEFAULT_ITERATIONS))
      const attemptTimeoutMs = input.attemptTimeoutMs ?? DEFAULT_ATTEMPT_TIMEOUT_MS
      const subagentName = input.agent ?? "build"

      log.info("goal-driven start", {
        taskID,
        goal: input.goal.slice(0, 100),
        maxIterations,
        criteria: { hasCommand: !!input.criteria.command, hasDescribe: !!input.criteria.describe },
      })

      yield* bus.publish(Event.Started, {
        taskID,
        goal: input.goal,
        maxIterations,
      })

      // Safety preflight. The snapshot-based diff provider mutates the
      // host worktree between attempts via snapshot.restore — that's only
      // safe if the worktree starts clean (otherwise the user's
      // uncommitted work could be lost). Refuse before the LLM bills
      // any tokens.
      const preflight = yield* diffProvider.preflight().pipe(
        Effect.catchCause((cause: unknown) =>
          Effect.succeed({ ok: false as const, reason: `preflight crashed: ${String(cause).slice(0, 200)}` }),
        ),
      )
      if (!preflight.ok) {
        yield* bus.publish(Event.Finished, {
          taskID,
          status: "error" as const,
          iterations: 0,
          reason: preflight.reason,
        })
        return {
          ok: false as const,
          error: { type: "infrastructure" as const, reason: preflight.reason },
        }
      }

      // Stage the fork point. If diff provider is unavailable, bail with
      // an infra error before the chat LLM commits to anything.
      const forkPoint = yield* diffProvider.start().pipe(
        Effect.catchCause((cause: unknown) => Effect.succeed(undefined as string | undefined)),
      )
      if (forkPoint === undefined) {
        const reason = "diff provider unavailable (GoalDriven.setDiffProvider not called)"
        yield* bus.publish(Event.Finished, { taskID, status: "error" as const, iterations: 0, reason })
        return {
          ok: false as const,
          error: { type: "infrastructure" as const, reason },
        }
      }

      // Working cwd for criteria evaluation. Real worktree integration
      // (C5) replaces this; today the diff provider's worktree IS the
      // host worktree so process.cwd() is fine.
      const attemptCwd = process.cwd()
      const attempts: AttemptLog[] = []
      const previousFeedback: { index: number; feedback: string }[] = []

      for (let i = 0; i < maxIterations; i++) {
        const attemptID = AttemptID.ascending()
        const startedAt = Date.now()

        yield* bus.publish(Event.AttemptStarted, {
          taskID,
          attemptID,
          index: i,
          worktreePath: attemptCwd,
        })

        const subagentPrompt = renderSubagentPrompt({
          goal: input.goal,
          criteria: input.criteria,
          previousAttempts: previousFeedback,
        })

        const runOutcome = yield* subagentRunner({
          prompt: subagentPrompt,
          agent: subagentName,
          model: input.model,
          timeoutMs: attemptTimeoutMs,
        }).pipe(
          Effect.catchCause((cause: unknown) =>
            Effect.succeed({ status: "idle" as const, sessionID: undefined, _err: String(cause).slice(0, 200) }),
          ),
        )

        const diff = yield* diffProvider.diff(forkPoint).pipe(
          Effect.catchCause(() => Effect.succeed("")),
        )
        const diffSize = diff.length

        const criteriaResult: CriteriaResult =
          diffSize === 0
            ? { met: false, feedback: "subagent produced no file changes" }
            : yield* criteria.evaluate({
                goal: input.goal,
                command: input.criteria.command,
                describe: input.criteria.describe,
                requireBoth: input.criteria.requireBoth,
                cwd: attemptCwd,
                diff,
              })

        let attemptStatus: AttemptLog["status"]
        if (diffSize === 0) attemptStatus = "no_diff"
        else if (criteriaResult.met) attemptStatus = "criteria_met"
        else if (runOutcome.status === "timeout") attemptStatus = "timeout"
        else if (runOutcome.status === "idle") attemptStatus = "subagent_idle"
        else attemptStatus = "criteria_failed"

        const attemptLog: AttemptLog = {
          index: i,
          attemptID,
          status: attemptStatus,
          criteria: criteriaResult,
          feedback: criteriaResult.feedback,
          diffSize,
          durationMs: Date.now() - startedAt,
        }
        attempts.push(attemptLog)

        yield* bus.publish(Event.AttemptCompleted, {
          taskID,
          attemptID,
          index: i,
          status: attemptStatus,
          criteria: criteriaResult,
          feedback: criteriaResult.feedback,
          diffSize,
          durationMs: attemptLog.durationMs,
        })

        if (criteriaResult.met) {
          // Winner: commit to a goal-driven branch and reset host worktree.
          const shortTask = (taskID as string).split("_").pop()?.slice(0, 6) ?? "tsk"
          const shortAttempt = (attemptID as string).split("_").pop()?.slice(0, 6) ?? "att"
          const branch = `goal-driven/${shortTask}-${shortAttempt}`
          const message = [
            `goal-driven: ${input.goal.slice(0, 60)}`,
            "",
            `Task: ${taskID as string}`,
            `Attempt: ${i + 1}/${maxIterations}`,
            criteriaResult.feedback ? `Criteria: ${criteriaResult.feedback}` : "Criteria: met",
          ].join("\n")
          const commit = yield* diffProvider.commitWinner({ forkPoint, diff, branch, message })
          if (!commit.ok) {
            const reason = `winning attempt produced diff but commit failed: ${commit.error}`
            yield* bus.publish(Event.Finished, { taskID, status: "error" as const, iterations: i + 1, reason })
            return {
              ok: false as const,
              error: { type: "infrastructure" as const, reason },
            }
          }
          // Best-effort restore — we don't want to leave the worktree dirty.
          yield* diffProvider.reset(forkPoint).pipe(Effect.catchCause(() => Effect.void))
          yield* bus.publish(Event.Finished, {
            taskID,
            status: "success" as const,
            iterations: i + 1,
            branch,
          })
          return {
            ok: true as const,
            result: {
              iterations: i + 1,
              branch,
              finalDiff: diff,
              attempts,
              summary: `Goal achieved in ${i + 1}/${maxIterations} attempt(s). Committed to branch \`${branch}\` (${commit.commit.slice(0, 8)}). Diff: ${diff.split("\n").length} lines.`,
            },
          }
        }

        // Failed attempt: roll back, push feedback into the next prompt.
        yield* diffProvider.reset(forkPoint).pipe(Effect.catchCause(() => Effect.void))
        previousFeedback.push({
          index: i,
          feedback: criteriaResult.feedback ?? `attempt ended with status ${attemptStatus} and no diff feedback`,
        })
        log.info("attempt did not meet criteria, restarting", {
          taskID,
          attemptIndex: i,
          status: attemptStatus,
          remaining: maxIterations - (i + 1),
        })
      }

      const lastFeedback = previousFeedback[previousFeedback.length - 1]?.feedback ?? "no attempts produced feedback"
      const bestAttempt = attempts.reduce<AttemptLog | undefined>((best, a) => {
        if (!best) return a
        // Prefer the attempt with the most non-zero diff that didn't fail catastrophically.
        if (a.status === "criteria_met") return a
        if (a.diffSize > best.diffSize) return a
        return best
      }, undefined)

      yield* bus.publish(Event.Finished, {
        taskID,
        status: "exhausted" as const,
        iterations: attempts.length,
        reason: `${attempts.length} attempt(s) exhausted: ${lastFeedback}`,
      })

      return {
        ok: false as const,
        error: {
          type: "max_iterations_reached" as const,
          lastFeedback,
          bestAttempt,
        },
      }
    })

    return Service.of({
      run: runImpl,
      setSubagentRunner: (fn) =>
        Effect.sync(() => {
          subagentRunner = fn
          log.info("subagent runner attached")
        }),
      setDiffProvider: (provider) =>
        Effect.sync(() => {
          diffProvider = provider
          log.info("diff provider attached")
        }),
    })
  }),
)

export const defaultLayer = Layer.suspend(() =>
  layer.pipe(Layer.provide(Bus.layer), Layer.provide(Criteria.defaultLayer)),
)

export * as GoalDriven from "./goal-driven"
