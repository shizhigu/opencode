import { describe, expect, test } from "bun:test"
import { arbitrate, type BranchScore } from "../../src/living/arbiter"
import { BranchID } from "../../src/living/schema"

function branch(input: {
  id: string
  status?: BranchScore["status"]
  metricVerifierName?: string
  invertMetric?: boolean
  completedAt: number
  verifiers: { name: string; pass: boolean; metric?: number }[]
}): BranchScore {
  return {
    branchID: BranchID.make(input.id),
    status: input.status ?? "completed",
    completedAt: input.completedAt,
    metricVerifierName: input.metricVerifierName,
    invertMetric: input.invertMetric,
    verifiers: input.verifiers.map((v) => ({
      name: v.name,
      pass: v.pass,
      metric: v.metric,
      log: "",
      durationMs: 0,
    })),
  }
}

describe("LivingArbiter.arbitrate", () => {
  test("returns winner=undefined for empty input", () => {
    const r = arbitrate([])
    expect(r.winner).toBeUndefined()
    expect(r.ranking).toEqual([])
    expect(r.rejected).toEqual([])
  })

  test("non-completed branches are rejected", () => {
    const a = branch({ id: "lbr_a", status: "failed", completedAt: 1, verifiers: [] })
    const b = branch({ id: "lbr_b", status: "cancelled", completedAt: 2, verifiers: [] })
    const r = arbitrate([a, b])
    expect(r.winner).toBeUndefined()
    expect(r.rejected).toHaveLength(2)
    expect(r.rejected[0].reason).toContain("failed")
    expect(r.rejected[1].reason).toContain("cancelled")
  })

  test("required verifiers must all pass", () => {
    const a = branch({
      id: "lbr_a",
      completedAt: 1,
      verifiers: [
        { name: "typecheck", pass: true },
        { name: "test", pass: false },
      ],
    })
    const b = branch({
      id: "lbr_b",
      completedAt: 2,
      verifiers: [
        { name: "typecheck", pass: true },
        { name: "test", pass: true },
      ],
    })
    const r = arbitrate([a, b], { requiredVerifiers: ["typecheck", "test"] })
    expect(r.winner?.branchID).toBe(b.branchID)
    expect(r.rejected).toHaveLength(1)
    expect(r.rejected[0].branch.branchID).toBe(a.branchID)
    expect(r.rejected[0].reason).toContain("test")
  })

  test("missing required verifier rejects branch", () => {
    const a = branch({ id: "lbr_a", completedAt: 1, verifiers: [{ name: "typecheck", pass: true }] })
    const r = arbitrate([a], { requiredVerifiers: ["test"] })
    expect(r.winner).toBeUndefined()
    expect(r.rejected[0].reason).toContain('verifier "test"')
  })

  test("metric tie-broken by earlier completion", () => {
    const earlier = branch({ id: "lbr_e", completedAt: 100, verifiers: [{ name: "v", pass: true }] })
    const later = branch({ id: "lbr_l", completedAt: 200, verifiers: [{ name: "v", pass: true }] })
    const r = arbitrate([later, earlier])
    expect(r.winner?.branchID).toBe(earlier.branchID)
    expect(r.ranking[0].branchID).toBe(earlier.branchID)
    expect(r.ranking[1].branchID).toBe(later.branchID)
  })

  test("smaller metric wins by default", () => {
    const slow = branch({
      id: "lbr_slow",
      completedAt: 100,
      metricVerifierName: "bench",
      verifiers: [{ name: "bench", pass: true, metric: 800 }],
    })
    const fast = branch({
      id: "lbr_fast",
      completedAt: 200,
      metricVerifierName: "bench",
      verifiers: [{ name: "bench", pass: true, metric: 100 }],
    })
    const r = arbitrate([slow, fast])
    expect(r.winner?.branchID).toBe(fast.branchID)
  })

  test("invertMetric makes larger win", () => {
    const lowAcc = branch({
      id: "lbr_low",
      completedAt: 100,
      metricVerifierName: "acc",
      invertMetric: true,
      verifiers: [{ name: "acc", pass: true, metric: 0.7 }],
    })
    const hiAcc = branch({
      id: "lbr_hi",
      completedAt: 200,
      metricVerifierName: "acc",
      invertMetric: true,
      verifiers: [{ name: "acc", pass: true, metric: 0.95 }],
    })
    const r = arbitrate([lowAcc, hiAcc])
    expect(r.winner?.branchID).toBe(hiAcc.branchID)
  })

  test("branch with metric beats branch without metric", () => {
    const noMetric = branch({ id: "lbr_no", completedAt: 100, verifiers: [{ name: "v", pass: true }] })
    const withMetric = branch({
      id: "lbr_y",
      completedAt: 200,
      metricVerifierName: "bench",
      verifiers: [{ name: "bench", pass: true, metric: 50 }],
    })
    const r = arbitrate([noMetric, withMetric])
    expect(r.winner?.branchID).toBe(withMetric.branchID)
  })

  test("only completed + passing verifiers form ranking", () => {
    const ok = branch({
      id: "lbr_ok",
      completedAt: 100,
      verifiers: [{ name: "v", pass: true }],
    })
    const failedStatus = branch({
      id: "lbr_failed",
      status: "failed",
      completedAt: 50,
      verifiers: [{ name: "v", pass: true }],
    })
    const failedVerifier = branch({
      id: "lbr_v",
      completedAt: 60,
      verifiers: [{ name: "v", pass: false }],
    })
    const r = arbitrate([ok, failedStatus, failedVerifier], { requiredVerifiers: ["v"] })
    expect(r.ranking).toHaveLength(1)
    expect(r.ranking[0].branchID).toBe(ok.branchID)
    expect(r.rejected).toHaveLength(2)
  })
})
