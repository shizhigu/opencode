/**
 * C3 acceptance test: judge-mode criteria evaluator.
 *
 * The judge runner is late-bound (SessionPrompt.layer wires the real one
 * at startup; before that, a placeholder returns met=false). To unit
 * test the evaluator without spinning up SessionPrompt + an LLM, we
 * inject a mock runner via setJudgeRunner.
 *
 * Coverage:
 *   - LLM returns clean JSON met=true → result.met=true
 *   - LLM returns JSON met=false with reasoning → result.met=false, feedback contains reasoning
 *   - LLM wraps JSON in markdown code fences → still parses
 *   - LLM returns garbage → met=false, feedback explains parse failure
 *   - LLM throws → met=false, feedback explains the runner crash
 *   - requireBoth=true with command pass + judge pass → met=true
 *   - requireBoth=true with command pass + judge fail → met=false
 *
 * Plus the pure helpers in judge-prompt.ts:
 *   - renderJudgePrompt produces all three fields and truncates oversized diffs
 *   - parseJudgeResponse handles the bare-JSON, fenced, and garbage cases
 */

import { describe, expect, it as plainIt } from "bun:test"
import { Effect, Layer } from "effect"
import { provideTmpdirInstance } from "../fixture/fixture"
import { testEffect } from "../lib/effect"
import { Criteria, type JudgeRunner } from "../../src/multi-agent/criteria"
import { renderJudgePrompt, parseJudgeResponse } from "../../src/multi-agent/judge-prompt"
import * as CrossSpawnSpawner from "../../src/effect/cross-spawn-spawner"

const layer = Criteria.layer.pipe(Layer.provideMerge(CrossSpawnSpawner.defaultLayer))
const it = testEffect(layer)

const mockRunner = (text: string): JudgeRunner => () => Effect.succeed({ text })
const failingRunner = (msg: string): JudgeRunner => () => Effect.die(new Error(msg))

describe("Criteria.evaluate (judge mode)", () => {
  it.live("clean JSON met=true → met=true", () =>
    provideTmpdirInstance((cwd) =>
      Effect.gen(function* () {
        const criteria = yield* Criteria.Service
        yield* criteria.setJudgeRunner(mockRunner('{"met":true,"reasoning":"all good"}'))
        const result = yield* criteria.evaluate({
          describe: "everything works",
          goal: "make it work",
          diff: "+++ a\n--- b\n+x\n",
          cwd,
        })
        expect(result.met).toBe(true)
        expect(result.judge?.verdict).toBe("met")
        expect(result.judge?.reasoning).toBe("all good")
      }),
    ),
  )

  it.live("JSON met=false → met=false, feedback contains reasoning", () =>
    provideTmpdirInstance((cwd) =>
      Effect.gen(function* () {
        const criteria = yield* Criteria.Service
        yield* criteria.setJudgeRunner(
          mockRunner('{"met":false,"reasoning":"the function still has the old bug"}'),
        )
        const result = yield* criteria.evaluate({
          describe: "no bugs",
          diff: "+++ a\n",
          cwd,
        })
        expect(result.met).toBe(false)
        expect(result.feedback).toContain("the function still has the old bug")
      }),
    ),
  )

  it.live("JSON wrapped in markdown fences → still parses", () =>
    provideTmpdirInstance((cwd) =>
      Effect.gen(function* () {
        const criteria = yield* Criteria.Service
        yield* criteria.setJudgeRunner(
          mockRunner('Sure! Here is the verdict:\n```json\n{"met":true,"reasoning":"looks fine"}\n```\nDone.'),
        )
        const result = yield* criteria.evaluate({
          describe: "something",
          diff: "+x\n",
          cwd,
        })
        expect(result.met).toBe(true)
      }),
    ),
  )

  it.live("garbage response → met=false, feedback explains parse failure", () =>
    provideTmpdirInstance((cwd) =>
      Effect.gen(function* () {
        const criteria = yield* Criteria.Service
        yield* criteria.setJudgeRunner(mockRunner("I think this is fine, ship it."))
        const result = yield* criteria.evaluate({
          describe: "x",
          diff: "+y\n",
          cwd,
        })
        expect(result.met).toBe(false)
        expect(result.judge?.verdict).toBe("parse_error")
      }),
    ),
  )

  it.live("runner throws → met=false, feedback mentions runner failure", () =>
    provideTmpdirInstance((cwd) =>
      Effect.gen(function* () {
        const criteria = yield* Criteria.Service
        yield* criteria.setJudgeRunner(failingRunner("LLM API down"))
        const result = yield* criteria.evaluate({
          describe: "x",
          diff: "+y\n",
          cwd,
        })
        expect(result.met).toBe(false)
        expect(result.feedback).toContain("LLM API down")
      }),
    ),
  )

  it.live("requireBoth=true + both pass → met=true", () =>
    provideTmpdirInstance((cwd) =>
      Effect.gen(function* () {
        const criteria = yield* Criteria.Service
        yield* criteria.setJudgeRunner(mockRunner('{"met":true,"reasoning":"ok"}'))
        const result = yield* criteria.evaluate({
          command: ["true"],
          describe: "x",
          diff: "+y\n",
          cwd,
          requireBoth: true,
        })
        expect(result.met).toBe(true)
      }),
    ),
  )

  it.live("requireBoth=true + command pass + judge fail → met=false", () =>
    provideTmpdirInstance((cwd) =>
      Effect.gen(function* () {
        const criteria = yield* Criteria.Service
        yield* criteria.setJudgeRunner(mockRunner('{"met":false,"reasoning":"missing edge case"}'))
        const result = yield* criteria.evaluate({
          command: ["true"],
          describe: "x",
          diff: "+y\n",
          cwd,
          requireBoth: true,
        })
        expect(result.met).toBe(false)
        expect(result.feedback).toContain("missing edge case")
      }),
    ),
  )
})

describe("judge-prompt pure helpers", () => {
  plainIt("renderJudgePrompt fills systemPrompt + userPrompt + combined", () => {
    const p = renderJudgePrompt({ goal: "G", describe: "D", diff: "+x\n" })
    expect(p.systemPrompt.length).toBeGreaterThan(50)
    expect(p.userPrompt).toContain("Goal: G")
    expect(p.userPrompt).toContain("D")
    expect(p.userPrompt).toContain("+x")
    expect(p.combined).toContain(p.systemPrompt)
    expect(p.combined).toContain(p.userPrompt)
  })

  plainIt("renderJudgePrompt truncates oversized diffs", () => {
    const huge = "x".repeat(20_000)
    const p = renderJudgePrompt({ goal: "G", describe: "D", diff: huge })
    expect(p.userPrompt).toContain("[diff truncated")
    expect(p.userPrompt.length).toBeLessThan(huge.length)
  })

  plainIt("parseJudgeResponse handles bare JSON, fenced, and garbage", () => {
    expect(parseJudgeResponse('{"met":true,"reasoning":"r"}')).toEqual({
      ok: true,
      verdict: { met: true, reasoning: "r" },
    })
    expect(parseJudgeResponse('```json\n{"met":false,"reasoning":"x"}\n```')).toEqual({
      ok: true,
      verdict: { met: false, reasoning: "x" },
    })
    expect(parseJudgeResponse("just some text")).toEqual({
      ok: false,
      reason: expect.stringContaining("non-JSON or invalid schema"),
    })
    expect(parseJudgeResponse('{"missing":"reasoning","met":true}')).toEqual({
      ok: false,
      reason: expect.stringContaining("non-JSON or invalid schema"),
    })
  })
})
