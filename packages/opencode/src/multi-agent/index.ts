/**
 * Multi-agent harnesses.
 *
 * Sibling files:
 *   schema.ts         — branded IDs (TaskID, AttemptID)
 *   event.ts          — Bus event definitions
 *   goal-driven.ts    — Goal-Driven orchestration service (subagent + criteria + restart loop)
 *
 * Wire MultiAgent.defaultLayer into AppLayer to make GoalDriven.Service
 * available everywhere via Effect context.
 */

import { Layer } from "effect"
import { GoalDriven } from "./goal-driven"
import { Criteria } from "./criteria"

export { GoalDriven } from "./goal-driven"
export { Criteria } from "./criteria"
export { MultiAgentEvent } from "./event"

export const defaultLayer = Layer.mergeAll(GoalDriven.defaultLayer, Criteria.defaultLayer)
