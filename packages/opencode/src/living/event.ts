import z from "zod"
import { BusEvent } from "@/bus/bus-event"
import { TaskID, BranchID, SuggestionID, RuleName } from "./schema"

const verifierResult = z.object({
  name: z.string(),
  pass: z.boolean(),
  metric: z.number().optional(),
  log: z.string(),
  durationMs: z.number(),
})
export type VerifierResult = z.infer<typeof verifierResult>

const taskSpawnedShape = z.object({
  taskID: TaskID,
  ruleName: RuleName,
  agent: z.string(),
  targetFile: z.string(),
  speculation: z.number(),
})

const branchStartedShape = z.object({
  taskID: TaskID,
  branchID: BranchID,
  index: z.number(),
  approach: z.string().optional(),
})

const branchCompletedShape = z.object({
  taskID: TaskID,
  branchID: BranchID,
  status: z.union([z.literal("completed"), z.literal("failed"), z.literal("cancelled")]),
  diff: z.string().optional(),
  verifiers: z.array(verifierResult).default([]),
  errorMessage: z.string().optional(),
})

const suggestionReadyShape = z.object({
  taskID: TaskID,
  suggestionID: SuggestionID,
  branchID: BranchID,
  diff: z.string(),
  verifiers: z.array(verifierResult).default([]),
})

const suggestionRespondedShape = z.object({
  suggestionID: SuggestionID,
  reply: z.union([z.literal("accepted"), z.literal("rejected")]),
  feedback: z.string().optional(),
})

const taskFinishedShape = z.object({
  taskID: TaskID,
  status: z.union([z.literal("completed"), z.literal("failed"), z.literal("cancelled")]),
  winningBranchID: BranchID.optional(),
  reason: z.string().optional(),
})

export const Event = {
  TaskSpawned: BusEvent.define("living.task.spawned", taskSpawnedShape),
  BranchStarted: BusEvent.define("living.branch.started", branchStartedShape),
  BranchCompleted: BusEvent.define("living.branch.completed", branchCompletedShape),
  SuggestionReady: BusEvent.define("living.suggestion.ready", suggestionReadyShape),
  SuggestionResponded: BusEvent.define("living.suggestion.responded", suggestionRespondedShape),
  TaskFinished: BusEvent.define("living.task.finished", taskFinishedShape),
}

export * as LivingEvent from "./event"
