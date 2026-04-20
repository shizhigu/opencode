import z from "zod"
import { BusEvent } from "@/bus/bus-event"
import { TaskID, AttemptID } from "./schema"

export const criteriaResultShape = z.object({
  met: z.boolean(),
  feedback: z.string().optional(),
  command: z
    .object({
      ran: z.boolean(),
      exit: z.number().optional(),
      durationMs: z.number().optional(),
      stderr: z.string().optional(),
    })
    .optional(),
  judge: z
    .object({
      ran: z.boolean(),
      verdict: z.string().optional(),
      reasoning: z.string().optional(),
    })
    .optional(),
})
export type CriteriaResult = z.infer<typeof criteriaResultShape>

const startedShape = z.object({
  taskID: TaskID,
  goal: z.string(),
  maxIterations: z.number(),
})

const attemptStartedShape = z.object({
  taskID: TaskID,
  attemptID: AttemptID,
  index: z.number(),
  worktreePath: z.string(),
})

const attemptCompletedShape = z.object({
  taskID: TaskID,
  attemptID: AttemptID,
  index: z.number(),
  status: z.union([
    z.literal("criteria_met"),
    z.literal("criteria_failed"),
    z.literal("subagent_idle"),
    z.literal("timeout"),
    z.literal("no_diff"),
  ]),
  criteria: criteriaResultShape,
  feedback: z.string().optional(),
  diffSize: z.number(),
  durationMs: z.number(),
})

const finishedShape = z.object({
  taskID: TaskID,
  status: z.union([z.literal("success"), z.literal("exhausted"), z.literal("error")]),
  iterations: z.number(),
  branch: z.string().optional(),
  reason: z.string().optional(),
})

export const Event = {
  Started: BusEvent.define("multiagent.goal.started", startedShape),
  AttemptStarted: BusEvent.define("multiagent.goal.attempt.started", attemptStartedShape),
  AttemptCompleted: BusEvent.define("multiagent.goal.attempt.completed", attemptCompletedShape),
  Finished: BusEvent.define("multiagent.goal.finished", finishedShape),
}

export * as MultiAgentEvent from "./event"
