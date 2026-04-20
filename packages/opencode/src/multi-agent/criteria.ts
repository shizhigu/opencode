/**
 * Criteria evaluators for the GoalDriven harness.
 *
 * Two flavors per the spec (specs/multi-agent/goal-driven.md):
 *
 *   - command: spawn a shell command in the attempt's worktree;
 *     exit 0 = met, exit non-zero = failed (stderr → feedback)
 *   - judge: ask an LLM evaluator session whether the diff + worktree
 *     state matches the natural-language describe (lands in C3)
 *
 * This file (C2) ships the command evaluator + the shared
 * `evaluate(input)` entry point that combines whichever evaluators are
 * configured. Judge mode is wired up as a placeholder that returns
 * `{ met: false, feedback: "judge not implemented yet" }` until C3.
 *
 * `requireBoth` (default true): when both command + describe are
 * configured, BOTH must report met. When false, EITHER passing is
 * enough — useful for "command is the contract, but judge is a soft
 * additional check".
 */

import { Context, Effect, Layer, Stream } from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/unstable/process"
import * as CrossSpawnSpawner from "@/effect/cross-spawn-spawner"
import { Log } from "@/util"
import type { CriteriaResult } from "./event"

const log = Log.create({ service: "multi-agent.criteria" })

/** Maximum bytes of stderr to keep per failed command. */
const STDERR_TAIL_LIMIT = 4000
/** Default per-command timeout in ms. Long because verifier suites can be slow. */
const DEFAULT_COMMAND_TIMEOUT_MS = 120_000

export interface CriteriaInput {
  /** Shell command run in `cwd`; exit 0 = met. */
  command?: string[]
  /** Free-text describe used by the judge evaluator (C3). */
  describe?: string
  /** Working directory for command + base for judge's view. */
  cwd: string
  /** ms; 0 = unlimited. Default 120000. */
  commandTimeoutMs?: number
  /** When both command + describe given, default true: both must pass. */
  requireBoth?: boolean
}

export interface Interface {
  /** Run whichever evaluators are configured and combine per requireBoth. */
  readonly evaluate: (input: CriteriaInput) => Effect.Effect<CriteriaResult>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/MultiAgent/Criteria") {}

export const layer: Layer.Layer<Service, never, ChildProcessSpawner.ChildProcessSpawner> = Layer.effect(
  Service,
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner

    const runCommand = Effect.fn("Criteria.runCommand")(function* (input: {
      command: string[]
      cwd: string
      timeoutMs: number
    }) {
      const started = Date.now()
      const [argv0, ...args] = input.command
      if (!argv0) {
        return {
          ran: true,
          exit: -1,
          durationMs: 0,
          stderr: "criteria.command is empty",
        }
      }
      const proc = ChildProcess.make(argv0, args, {
        cwd: input.cwd,
        extendEnv: true,
        stdin: "ignore",
      })
      const exec = Effect.scoped(
        Effect.gen(function* () {
          const handle = yield* spawner.spawn(proc)
          const stdoutP = Stream.mkString(Stream.decodeText(handle.stdout))
          const stderrP = Stream.mkString(Stream.decodeText(handle.stderr))
          const [stdout, stderr] = yield* Effect.all([stdoutP, stderrP], { concurrency: 2 })
          const exit = yield* handle.exitCode
          return { exit: exit as number, stdout, stderr }
        }),
      )
      const exec2 = input.timeoutMs > 0 ? exec.pipe(Effect.timeout(`${input.timeoutMs} millis`)) : exec
      const result = yield* exec2.pipe(
        Effect.catch((cause) =>
          Effect.succeed({
            exit: -1,
            stdout: "",
            stderr:
              input.timeoutMs > 0
                ? `criteria.command timed out after ${input.timeoutMs}ms (${cause instanceof Error ? cause.message : String(cause)})`
                : `criteria.command failed: ${cause instanceof Error ? cause.message : String(cause)}`,
          }),
        ),
      )
      const durationMs = Date.now() - started
      const tailedStderr = (result.stderr + (result.stderr ? "\n" : "") + result.stdout).slice(-STDERR_TAIL_LIMIT)
      return {
        ran: true,
        exit: result.exit,
        durationMs,
        stderr: result.exit === 0 ? undefined : tailedStderr || undefined,
      }
    })

    const evaluateImpl = Effect.fn("Criteria.evaluate")(function* (input: CriteriaInput) {
      const hasCommand = (input.command?.length ?? 0) > 0
      const hasDescribe = (input.describe?.trim().length ?? 0) > 0
      const requireBoth = input.requireBoth ?? true

      // No criteria configured → trivially met (caller's responsibility to validate).
      if (!hasCommand && !hasDescribe) {
        log.warn("evaluate called with neither command nor describe — treating as met")
        return { met: true } satisfies CriteriaResult
      }

      const commandPart = hasCommand
        ? yield* runCommand({
            command: input.command!,
            cwd: input.cwd,
            timeoutMs: input.commandTimeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS,
          })
        : undefined

      // Judge mode placeholder until C3 lands.
      const judgePart = hasDescribe
        ? {
            ran: true,
            verdict: "not_implemented" as const,
            reasoning: "judge evaluator lands in C3",
          }
        : undefined

      const commandMet = commandPart === undefined ? true : commandPart.exit === 0
      // Until C3, judge effectively cannot pass — when it's the only signal we
      // must NOT report met just because nothing checked it.
      const judgeMet = judgePart === undefined ? true : false

      const met = requireBoth ? commandMet && judgeMet : commandMet || judgeMet

      const feedback: string[] = []
      if (commandPart && commandPart.exit !== 0) {
        feedback.push(`command exited ${commandPart.exit}: ${commandPart.stderr ?? "(no stderr)"}`)
      }
      if (judgePart) {
        feedback.push(`judge: ${judgePart.reasoning}`)
      }

      return {
        met,
        feedback: feedback.length ? feedback.join("\n") : undefined,
        command: commandPart,
        judge: judgePart,
      } satisfies CriteriaResult
    })

    return Service.of({ evaluate: evaluateImpl })
  }),
)

export const defaultLayer = layer.pipe(Layer.provide(CrossSpawnSpawner.defaultLayer))

export * as Criteria from "./criteria"
