import z from "zod"
import { Effect } from "effect"
import * as Tool from "./tool"
import DESCRIPTION from "./living_accept.txt"
import type { LivingSuggestions } from "../living/suggestions"
import { SuggestionID } from "../living/schema"

const Parameters = z.object({
  suggestion_id: z
    .string()
    .min(1)
    .describe("The suggestionID returned by a prior `speculate` call."),
  feedback: z
    .string()
    .optional()
    .describe("Optional human note recorded with the acceptance event (audit / future learning signal)."),
  branch_prefix: z
    .string()
    .optional()
    .describe("Override the default 'living/' branch prefix. End with '/' if you want a directory-style name."),
  commit_message: z
    .string()
    .optional()
    .describe("Override the auto-generated commit message. Keep the first line ≤ 72 chars."),
})

export interface LivingSuggestionsOps {
  accept: LivingSuggestions.Interface["accept"]
}

type Metadata = {
  applied: boolean
  branch?: string
  commit?: string
  errorMessage?: string
}

export const LivingAcceptTool = Tool.define<typeof Parameters, Metadata, never>(
  "living_accept",
  Effect.succeed({
    description: DESCRIPTION,
    parameters: Parameters,
    execute: (params: z.infer<typeof Parameters>, ctx: Tool.Context<Metadata>) =>
      Effect.gen(function* () {
        const ops = ctx.extra?.livingSuggestionsOps as LivingSuggestionsOps | undefined
        if (!ops) {
          return yield* Effect.fail(new Error("living_accept tool requires livingSuggestionsOps in ctx.extra"))
        }

        yield* ctx.ask({
          permission: "living_accept",
          patterns: [params.suggestion_id],
          always: ["*"],
          metadata: {},
        })

        const result = yield* ops.accept(SuggestionID.make(params.suggestion_id), {
          feedback: params.feedback,
          commitToBranch: true,
          branchPrefix: params.branch_prefix,
          commitMessage: params.commit_message,
        })

        if (!result.applied) {
          return {
            title: "living_accept: failed",
            output: `Could not accept suggestion ${params.suggestion_id}: ${result.error ?? "unknown error"}`,
            metadata: {
              applied: false,
              errorMessage: result.error,
            },
          }
        }

        return {
          title: `committed to ${result.branch}`,
          output: [
            `Suggestion ${params.suggestion_id} committed.`,
            ``,
            `Branch: ${result.branch}`,
            `Commit: ${result.commit}`,
            ``,
            `The user's worktree was not touched. To bring this change into their working branch:`,
            `  git cherry-pick ${result.commit}`,
            `or to merge the whole speculative branch:`,
            `  git merge ${result.branch}`,
          ].join("\n"),
          metadata: {
            applied: true,
            branch: result.branch,
            commit: result.commit,
          },
        }
      }).pipe(Effect.orDie),
  }),
)
