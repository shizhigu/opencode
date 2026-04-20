import z from "zod"
import { Effect } from "effect"
import * as Tool from "./tool"
import DESCRIPTION from "./goal_driven.txt"
import type { GoalDriven } from "@/multi-agent/goal-driven"

const Parameters = z.object({
  goal: z
    .string()
    .min(1)
    .describe("North-star objective for the subagent in natural language. Concrete and specific beats clever."),
  criteria: z
    .object({
      command: z
        .array(z.string())
        .optional()
        .describe(
          "Shell command run from the host worktree; exit 0 = criteria met. Preferred over `describe` when expressible.",
        ),
      describe: z
        .string()
        .optional()
        .describe(
          "Natural-language acceptance description, judged by an evaluator LLM. Use for non-scriptable checks (UX, prose, spirit-of-refactor).",
        ),
      require_both: z
        .boolean()
        .optional()
        .describe(
          "When both command + describe are given, default true: both must pass. Set false for OR semantics (rarely useful).",
        ),
    })
    .refine((v) => !!(v.command?.length || v.describe), {
      message: "criteria requires at least one of command[] or describe",
    })
    .describe("How to verify the goal is met. At least one of command / describe is required."),
  max_iterations: z
    .number()
    .int()
    .min(1)
    .max(20)
    .optional()
    .describe(
      "Hard cap on attempts (1..20, default 5). Higher = more chances but more cost; raise only when criteria are strict and convergence is hard.",
    ),
  agent: z
    .string()
    .optional()
    .describe("Subagent persona (default 'build'). Use 'plan' for analysis-only goals."),
  attempt_timeout_minutes: z
    .number()
    .min(1)
    .max(60)
    .optional()
    .describe("Per-attempt wall-clock budget in minutes (default 5)."),
})

export interface GoalDrivenOps {
  run: GoalDriven.Interface["run"]
}

type Metadata = {
  iterations?: number
  branch?: string
  diffLines?: number
  errorType?: string
}

export const GoalDrivenTool = Tool.define<typeof Parameters, Metadata, never>(
  "goal_driven",
  Effect.succeed({
    description: DESCRIPTION,
    parameters: Parameters,
    execute: (params: z.infer<typeof Parameters>, ctx: Tool.Context<Metadata>) =>
      Effect.gen(function* () {
        const ops = ctx.extra?.goalDrivenOps as GoalDrivenOps | undefined
        if (!ops) {
          return yield* Effect.fail(new Error("goal_driven tool requires goalDrivenOps in ctx.extra"))
        }

        const outcome = yield* ops.run({
          goal: params.goal,
          criteria: {
            command: params.criteria.command,
            describe: params.criteria.describe,
            requireBoth: params.criteria.require_both,
          },
          maxIterations: params.max_iterations,
          agent: params.agent,
          attemptTimeoutMs: params.attempt_timeout_minutes ? params.attempt_timeout_minutes * 60_000 : undefined,
        })

        if (!outcome.ok) {
          if (outcome.error.type === "max_iterations_reached") {
            const totalAttempts =
              outcome.error.bestAttempt?.index !== undefined
                ? outcome.error.bestAttempt.index + 1
                : (params.max_iterations ?? 5)
            return {
              title: `goal_driven: exhausted (${totalAttempts} attempts)`,
              output: [
                `Subagent ran the full ${totalAttempts} attempt(s); criteria still not met.`,
                ``,
                `Last feedback from criteria: ${outcome.error.lastFeedback}`,
                ``,
                `Best attempt produced ${outcome.error.bestAttempt?.diffSize ?? 0} bytes of diff with status "${outcome.error.bestAttempt?.status ?? "unknown"}".`,
                ``,
                `Suggested next step: rephrase the goal more concretely, raise max_iterations, or split into smaller goals and run goal_driven on each.`,
              ].join("\n"),
              metadata: { errorType: "max_iterations_reached" },
            }
          }
          if (outcome.error.type === "no_diff") {
            return {
              title: `goal_driven: no diff`,
              output: `Subagent did not produce any code changes. Reason: ${outcome.error.reason}`,
              metadata: { errorType: "no_diff" },
            }
          }
          return {
            title: `goal_driven: infrastructure error`,
            output: `Goal-Driven harness failed before/during the run: ${outcome.error.reason}`,
            metadata: { errorType: "infrastructure" },
          }
        }

        const r = outcome.result
        const diffLines = r.finalDiff.split("\n").length

        return {
          title: `goal_driven: ${r.iterations} iter → ${r.branch}`,
          output: [
            r.summary,
            ``,
            `Branch: ${r.branch}`,
            `Iterations: ${r.iterations}`,
            `Diff lines: ${diffLines}`,
            ``,
            `Per-attempt log:`,
            ...r.attempts.map(
              (a) =>
                `  ${a.index + 1}. ${a.status} (${a.durationMs}ms, ${a.diffSize}B)${a.feedback ? ` — ${a.feedback.slice(0, 120)}` : ""}`,
            ),
            ``,
            `--- Winner Diff (${diffLines} lines) ---`,
            r.finalDiff,
            `--- end diff ---`,
            ``,
            `The host worktree was NOT modified. To bring this change in, the user can:`,
            `  git cherry-pick <commit-on-${r.branch}>   # or`,
            `  git merge ${r.branch}`,
          ].join("\n"),
          metadata: {
            iterations: r.iterations,
            branch: r.branch,
            diffLines,
          },
        }
      }).pipe(Effect.orDie),
  }),
)
