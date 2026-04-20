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
import { renderJudgePrompt, parseJudgeResponse } from "./judge-prompt"

const log = Log.create({ service: "multi-agent.criteria" })

/** Maximum bytes of stderr to keep per failed command. */
const STDERR_TAIL_LIMIT = 4000
/** Default per-command timeout in ms. Long because verifier suites can be slow. */
const DEFAULT_COMMAND_TIMEOUT_MS = 120_000

export interface CriteriaInput {
  /** Shell command run in `cwd`; exit 0 = met. */
  command?: string[]
  /** Free-text describe used by the judge evaluator. */
  describe?: string
  /** Goal context — passed to the judge so it knows what the work is for. */
  goal?: string
  /** Diff to evaluate (judge mode). When omitted in judge mode, judge reports met=false. */
  diff?: string
  /** Working directory for command + base for judge's view. */
  cwd: string
  /** ms; 0 = unlimited. Default 120000. */
  commandTimeoutMs?: number
  /** When both command + describe given, default true: both must pass. */
  requireBoth?: boolean
  /** Optional agent name to use for the judge LLM session. */
  judgeAgent?: string
  /** Optional model override for the judge LLM, "providerID/modelID". */
  judgeModel?: string
}

/**
 * Late-bound LLM caller. SessionPrompt.layer wires this in at startup
 * (mirroring LivingSpec.setPromptRunner) so Criteria.layer doesn't have
 * a hard dep on SessionPrompt — that would create a cycle:
 *   Criteria → SessionPrompt → ToolRegistry → goal_driven tool →
 *   GoalDriven → Criteria
 */
export type JudgeRunner = (input: {
  systemPrompt: string
  userPrompt: string
  agent?: string
  model?: string
}) => Effect.Effect<{ text: string }>

export interface Interface {
  /** Run whichever evaluators are configured and combine per requireBoth. */
  readonly evaluate: (input: CriteriaInput) => Effect.Effect<CriteriaResult>
  /** SessionPrompt.layer attaches the real LLM caller here at startup. */
  readonly setJudgeRunner: (fn: JudgeRunner) => Effect.Effect<void>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/MultiAgent/Criteria") {}

export const layer: Layer.Layer<Service, never, ChildProcessSpawner.ChildProcessSpawner> = Layer.effect(
  Service,
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner

    /**
     * Default placeholder. Stays in place until SessionPrompt.layer init
     * calls setJudgeRunner. Returning met=false here means describe-only
     * criteria can't accidentally pass before the runner is wired up.
     */
    let judgeRunner: JudgeRunner = () =>
      Effect.succeed({
        text: '{"met":false,"reasoning":"judge runner not attached (SessionPrompt.layer should wire it)"}',
      })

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

      const judgePart = hasDescribe
        ? yield* (() => {
            const prompt = renderJudgePrompt({
              goal: input.goal ?? "(no explicit goal provided)",
              describe: input.describe!,
              diff: input.diff ?? "",
            })
            return judgeRunner({
              systemPrompt: prompt.systemPrompt,
              userPrompt: prompt.userPrompt,
              agent: input.judgeAgent,
              model: input.judgeModel,
            }).pipe(
              Effect.map(({ text }) => {
                const parsed = parseJudgeResponse(text)
                if (parsed.ok) {
                  return {
                    ran: true,
                    verdict: parsed.verdict.met ? ("met" as const) : ("not_met" as const),
                    reasoning: parsed.verdict.reasoning,
                  }
                }
                return {
                  ran: true,
                  verdict: "parse_error" as const,
                  reasoning: parsed.reason,
                }
              }),
              Effect.catchCause((cause: unknown) =>
                Effect.succeed({
                  ran: true,
                  verdict: "error" as const,
                  reasoning: `judge runner failed: ${String(cause).slice(0, 500)}`,
                }),
              ),
            )
          })()
        : undefined

      const commandMet = commandPart === undefined ? true : commandPart.exit === 0
      const judgeMet = judgePart === undefined ? true : judgePart.verdict === "met"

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

    return Service.of({
      evaluate: evaluateImpl,
      setJudgeRunner: (fn) =>
        Effect.sync(() => {
          judgeRunner = fn
          log.info("judge runner attached")
        }),
    })
  }),
)

export const defaultLayer = layer.pipe(Layer.provide(CrossSpawnSpawner.defaultLayer))

export * as Criteria from "./criteria"
