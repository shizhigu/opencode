/**
 * Speculate / living_accept tool 单元测试。
 *
 * 走 Tool.init → execute(ctx with fake livingSpecOps / livingSuggestionsOps),
 * 验证 tool 是 ctx.extra-driven 的薄壳:
 *   - 把参数转发给 ops.speculate / ops.accept
 *   - winner / no_winner / accept failure 三个分支都能产生合理 output
 *   - metadata 字段完整
 *
 * 不接真 LLM,不接真 git,只是 dispatch + 文案验证。
 */

import { describe, expect } from "bun:test"
import { Effect, Layer } from "effect"
import { provideTmpdirInstance } from "../fixture/fixture"
import { testEffect } from "../lib/effect"
import { SpeculateTool, type LivingSpecOps } from "../../src/tool/speculate"
import { LivingAcceptTool, type LivingSuggestionsOps } from "../../src/tool/living_accept"
import * as Tool from "../../src/tool/tool"
import { Truncate } from "../../src/tool"
import { Agent } from "../../src/agent/agent"
import * as CrossSpawnSpawner from "../../src/effect/cross-spawn-spawner"
import type { SuggestionID, BranchID } from "../../src/living/schema"
import type { SpeculateInput, SpeculateError, SpeculateResult } from "../../src/living/spec"
import type { AcceptOptions, AcceptResult } from "../../src/living/suggestions"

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

describe("speculate tool", () => {
  it.live("returns winner output when ops.speculate succeeds", () =>
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const fakeResult: SpeculateResult = {
          suggestionID: "sug_test123" as SuggestionID,
          branchID: "br_winner" as BranchID,
          diff: "--- a/foo.ts\n+++ b/foo.ts\n@@ -1 +1 @@\n-old\n+new\n",
          verifiers: [{ name: "typecheck", pass: true, log: "", durationMs: 0 }],
          totalBranches: 2,
          passedBranches: 1,
          summary: "Tried 2, 1 passed.",
        }
        const ops: LivingSpecOps = {
          speculate: (_input: SpeculateInput) => Effect.succeed({ ok: true as const, result: fakeResult }),
        }

        const def = yield* Effect.flatMap(SpeculateTool, Tool.init)
        const result = yield* def.execute(
          { task: "make foo faster", n: 2 },
          makeCtx({ livingSpecOps: ops }),
        )

        expect(result.title).toBe("speculate: 1/2 passed")
        expect(result.output).toContain("sug_test123")
        expect(result.output).toContain("br_winner")
        expect(result.output).toContain("typecheck=pass")
        expect(result.output).toContain("--- Winner Diff")
        expect(result.metadata).toMatchObject({
          suggestionID: "sug_test123",
          branchID: "br_winner",
          totalBranches: 2,
          passedBranches: 1,
        })
      }),
    ),
  )

  it.live("returns failure output when ops.speculate returns no_winner", () =>
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const err: SpeculateError = { type: "no_winner", reason: "0 of 2 branches passed", totalBranches: 2 }
        const ops: LivingSpecOps = { speculate: () => Effect.succeed({ ok: false as const, error: err }) }

        const def = yield* Effect.flatMap(SpeculateTool, Tool.init)
        const result = yield* def.execute({ task: "x" }, makeCtx({ livingSpecOps: ops }))

        expect(result.title).toBe("speculate: no_winner")
        expect(result.output).toContain("0 of 2 branches passed")
        expect(result.output).toContain("Suggested next step")
        expect(result.metadata.errorType).toBe("no_winner")
      }),
    ),
  )

  it.live("dies if livingSpecOps not provided", () =>
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const def = yield* Effect.flatMap(SpeculateTool, Tool.init)
        const exit = yield* Effect.exit(def.execute({ task: "x" }, makeCtx({})))
        expect(exit._tag).toBe("Failure")
        const cause: any = exit._tag === "Failure" ? exit.cause : undefined
        const flat = JSON.stringify(cause, (_k, v) => (v instanceof Error ? v.message : v))
        expect(flat).toContain("requires livingSpecOps")
      }),
    ),
  )
})

describe("living_accept tool", () => {
  it.live("commits and reports branch + commit on success", () =>
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const captured: { id?: string; opts?: AcceptOptions } = {}
        const ops: LivingSuggestionsOps = {
          accept: (id, opts) => {
            captured.id = id as unknown as string
            captured.opts = opts
            const r: AcceptResult = { applied: true, branch: "living/abc-123", commit: "deadbeef" }
            return Effect.succeed(r)
          },
        }

        const def = yield* Effect.flatMap(LivingAcceptTool, Tool.init)
        const result = yield* def.execute(
          { suggestion_id: "sug_abc", feedback: "looks good" },
          makeCtx({ livingSuggestionsOps: ops }),
        )

        expect(captured.id).toBe("sug_abc")
        expect(captured.opts?.commitToBranch).toBe(true)
        expect(captured.opts?.feedback).toBe("looks good")
        expect(result.title).toBe("committed to living/abc-123")
        expect(result.output).toContain("Branch: living/abc-123")
        expect(result.output).toContain("Commit: deadbeef")
        expect(result.output).toContain("git cherry-pick deadbeef")
        expect(result.metadata).toMatchObject({
          applied: true,
          branch: "living/abc-123",
          commit: "deadbeef",
        })
      }),
    ),
  )

  it.live("reports error on failed apply without throwing", () =>
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const ops: LivingSuggestionsOps = {
          accept: () =>
            Effect.succeed({ applied: false, error: "patch does not apply" } satisfies AcceptResult),
        }

        const def = yield* Effect.flatMap(LivingAcceptTool, Tool.init)
        const result = yield* def.execute(
          { suggestion_id: "sug_x" },
          makeCtx({ livingSuggestionsOps: ops }),
        )

        expect(result.title).toBe("living_accept: failed")
        expect(result.output).toContain("patch does not apply")
        expect(result.metadata.applied).toBe(false)
        expect(result.metadata.errorMessage).toBe("patch does not apply")
      }),
    ),
  )

  it.live("dies if livingSuggestionsOps not provided", () =>
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const def = yield* Effect.flatMap(LivingAcceptTool, Tool.init)
        const exit = yield* Effect.exit(def.execute({ suggestion_id: "x" }, makeCtx({})))
        expect(exit._tag).toBe("Failure")
        const cause: any = exit._tag === "Failure" ? exit.cause : undefined
        const flat = JSON.stringify(cause, (_k, v) => (v instanceof Error ? v.message : v))
        expect(flat).toContain("requires livingSuggestionsOps")
      }),
    ),
  )
})
