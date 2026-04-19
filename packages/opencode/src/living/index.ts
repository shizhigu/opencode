/**
 * Living Spec — Continuous + Speculative Agent System.
 *
 * 这一个 module 入口只做 namespace 转发,实际实现都在 sibling 文件:
 *   schema.ts    — IDs
 *   rule.ts      — Rule parsing + matching
 *   loader.ts    — discover .opencode/living/*.md
 *   event.ts     — Bus event 定义
 *   watcher.ts   — file change → TaskSpawned
 *   pool.ts      — concurrency-bounded queue
 *   spec.ts      — speculative N-branch executor (skeleton, W3 完整实现)
 *   verifier.ts  — typecheck/lint/test/bench pipeline (helpers ready, presets W4)
 *   arbiter.ts   — pure scoring + winner selection
 *
 * 装配:用 Living.defaultLayer 把所有 service 一次性接进 AppLayer。
 */

import { Layer } from "effect"
import { LivingWatcher } from "./watcher"
import { LivingPool } from "./pool"
import { LivingSpec } from "./spec"
import { LivingVerifier } from "./verifier"
import { LivingSuggestions } from "./suggestions"

export { LivingWatcher } from "./watcher"
export { LivingPool } from "./pool"
export { LivingSpec } from "./spec"
export { LivingVerifier } from "./verifier"
export { LivingSuggestions } from "./suggestions"
export { LivingArbiter } from "./arbiter"
export { LivingRule } from "./rule"
export { LivingLoader } from "./loader"
export { LivingEvent } from "./event"

export const defaultLayer = Layer.mergeAll(
  LivingWatcher.defaultLayer,
  LivingPool.defaultLayer,
  LivingSpec.defaultLayer,
  LivingVerifier.defaultLayer,
  LivingSuggestions.defaultLayer,
)
