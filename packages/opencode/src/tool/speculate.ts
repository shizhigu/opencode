import z from "zod"
import { Effect } from "effect"
import * as Tool from "./tool"
import DESCRIPTION from "./speculate.txt"
import type { LivingSpec } from "../living/spec"

const Parameters = z.object({
  task: z
    .string()
    .min(1)
    .describe("Natural-language description of the work to attempt. Be specific about success criteria."),
  files: z
    .array(z.string())
    .optional()
    .describe("Relevant files (paths) — given to each speculation as context. Optional but usually wanted."),
  n: z
    .number()
    .int()
    .min(1)
    .max(8)
    .optional()
    .describe(
      "Number of parallel speculations (1..8). Default 2. Higher = more LLM cost; only raise for genuinely ambiguous tasks.",
    ),
  agent: z
    .string()
    .optional()
    .describe("Which agent each speculation runs as (default 'build'). Use 'plan' if you want planning-only speculations."),
  required_verifiers: z
    .array(z.string())
    .optional()
    .describe(
      "Names of verifiers that MUST pass for a branch to be a candidate winner. Defaults to all verifiers (typecheck + test).",
    ),
  skip_verifiers: z
    .boolean()
    .optional()
    .describe(
      "Skip verifier execution entirely — branches win as long as they produced a diff. Use only when the working directory has no buildable project (sandbox, demo, scratch dir). For real repos, leave verifiers ON.",
    ),
})

export interface LivingSpecOps {
  speculate: LivingSpec.Interface["speculate"]
}

type Metadata = {
  suggestionID?: string
  branchID?: string
  totalBranches?: number
  passedBranches?: number
  diffLines?: number
  errorType?: string
}

export const SpeculateTool = Tool.define<typeof Parameters, Metadata, never>(
  "speculate",
  Effect.succeed({
    description: DESCRIPTION,
    parameters: Parameters,
    execute: (params: z.infer<typeof Parameters>, ctx: Tool.Context<Metadata>) =>
      Effect.gen(function* () {
        const ops = ctx.extra?.livingSpecOps as LivingSpecOps | undefined
        if (!ops) {
          return yield* Effect.fail(new Error("speculate tool requires livingSpecOps in ctx.extra"))
        }

        const outcome = yield* ops.speculate({
          task: params.task,
          files: params.files,
          n: params.n,
          agent: params.agent,
          requiredVerifiers: params.skip_verifiers ? [] : params.required_verifiers,
          verifiers: params.skip_verifiers ? [] : undefined,
        })

        if (!outcome.ok) {
          return {
            title: `speculate: ${outcome.error.type}`,
            output: [
              `Speculation finished without an applicable winner.`,
              ``,
              `Reason: ${outcome.error.reason}`,
              outcome.error.type === "no_winner"
                ? `(${(outcome.error as { totalBranches: number }).totalBranches} branch(es) attempted)`
                : "",
              ``,
              `Suggested next step: pick the most promising single approach yourself and apply it directly,`,
              `or split the task into smaller pieces with clearer success criteria before re-running speculate.`,
            ]
              .filter(Boolean)
              .join("\n"),
            metadata: {
              errorType: outcome.error.type,
            },
          }
        }

        const r = outcome.result
        const verifierLine = r.verifiers
          .map((v) => `${v.name}=${v.pass ? "pass" : "fail"}${v.metric !== undefined ? `(${v.metric})` : ""}`)
          .join(", ")

        const output = [
          r.summary,
          ``,
          `Suggestion ID: ${r.suggestionID as string}`,
          `Branch ID:     ${r.branchID as string}`,
          `Verifiers:     ${verifierLine || "none"}`,
          ``,
          `--- Winner Diff (${r.diff.split("\n").length} lines) ---`,
          r.diff,
          `--- end diff ---`,
          ``,
          `To commit this diff to a new git branch (without touching the user's worktree),`,
          `call the \`living_accept\` tool with suggestion_id="${r.suggestionID as string}".`,
          `If the user does not want this suggestion, no action is needed — it will sit pending until the session ends.`,
        ].join("\n")

        return {
          title: `speculate: ${r.passedBranches}/${r.totalBranches} passed`,
          output,
          metadata: {
            suggestionID: r.suggestionID as string,
            branchID: r.branchID as string,
            totalBranches: r.totalBranches,
            passedBranches: r.passedBranches,
            diffLines: r.diff.split("\n").length,
          },
        }
      }).pipe(Effect.orDie),
  }),
)
