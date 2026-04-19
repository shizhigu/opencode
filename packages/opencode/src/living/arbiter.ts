/**
 * Arbiter:输入 N 条 branch 完成后的 verifier 报告 + 元数据,输出"哪一条胜出 + 为什么"。
 *
 * 设计:纯函数 + 显式排序规则,方便 unit-test。
 *
 * 排序规则(从前往后,前面的赢):
 *   1. 必须 status === "completed"(failed/cancelled 直接出局)
 *   2. 必须所有 required verifier 都 pass
 *   3. 如果有 metric 类 verifier(比如 benchmark):metric 越小越好(默认假设是 latency 类)
 *      - 可通过 invertMetric=true 翻转(适合"准确率/吞吐"等越大越好的场景)
 *   4. tie-breaker:earlier completion 优先(time.completed 越小越好)
 */

import type { VerifierResult } from "./event"
import type { BranchID } from "./schema"

export interface BranchScore {
  branchID: BranchID
  status: "completed" | "failed" | "cancelled"
  verifiers: VerifierResult[]
  completedAt: number
  metricVerifierName?: string
  invertMetric?: boolean
}

export interface ArbitrationResult {
  winner?: BranchScore
  ranking: BranchScore[]
  rejected: { branch: BranchScore; reason: string }[]
}

const STATUS_REJECT_MSG = (s: string) => `branch status is "${s}", not "completed"`
const FAIL_MSG = (name: string) => `verifier "${name}" failed`

export function arbitrate(
  branches: BranchScore[],
  options: { requiredVerifiers?: string[] } = {},
): ArbitrationResult {
  const required = new Set(options.requiredVerifiers ?? [])
  const rejected: ArbitrationResult["rejected"] = []
  const eligible: BranchScore[] = []

  for (const b of branches) {
    if (b.status !== "completed") {
      rejected.push({ branch: b, reason: STATUS_REJECT_MSG(b.status) })
      continue
    }
    let blockReason: string | undefined
    for (const r of required) {
      const match = b.verifiers.find((v) => v.name === r)
      if (!match) {
        blockReason = `required verifier "${r}" missing`
        break
      }
      if (!match.pass) {
        blockReason = FAIL_MSG(r)
        break
      }
    }
    if (blockReason) {
      rejected.push({ branch: b, reason: blockReason })
      continue
    }
    eligible.push(b)
  }

  const ranking = [...eligible].sort((a, b) => {
    const aMetric = metricOf(a)
    const bMetric = metricOf(b)
    if (aMetric !== undefined && bMetric !== undefined) {
      const cmp = a.invertMetric || b.invertMetric ? bMetric - aMetric : aMetric - bMetric
      if (cmp !== 0) return cmp
    } else if (aMetric !== undefined) {
      return -1
    } else if (bMetric !== undefined) {
      return 1
    }
    return a.completedAt - b.completedAt
  })

  return {
    winner: ranking[0],
    ranking,
    rejected,
  }
}

function metricOf(b: BranchScore): number | undefined {
  if (!b.metricVerifierName) return undefined
  const v = b.verifiers.find((vr) => vr.name === b.metricVerifierName)
  if (!v || !v.pass) return undefined
  return v.metric
}

export * as LivingArbiter from "./arbiter"
