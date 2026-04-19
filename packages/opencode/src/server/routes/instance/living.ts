/**
 * Living Spec server routes:
 *   GET    /living/rules                       — discovered rules
 *   GET    /living/suggestions                 — pending suggestions
 *   GET    /living/suggestions/:id             — single suggestion (with diff)
 *   POST   /living/suggestions/:id/accept      — apply (or commit-to-branch)
 *   POST   /living/suggestions/:id/reject      — discard
 *   POST   /living/trigger                     — manually fire a file change
 *   POST   /living/run                         — run named rule on a file
 *
 * Hono routes for the Living Spec system. Lets TUI/web clients show pending
 * suggestions and react to them, mirroring the CLI surface.
 */

import { describeRoute, resolver, validator } from "hono-openapi"
import { Hono } from "hono"
import z from "zod"
import { LivingWatcher } from "@/living/watcher"
import { LivingSuggestions } from "@/living/suggestions"
import { LivingSpec } from "@/living/spec"
import { TaskID, RuleName, SuggestionID } from "@/living/schema"
import { jsonRequest } from "./trace"

const VerifierResultSchema = z.object({
  name: z.string(),
  pass: z.boolean(),
  metric: z.number().optional(),
  log: z.string(),
  durationMs: z.number(),
})

const RuleSchema = z.object({
  name: z.string(),
  source: z.string(),
  agent: z.string(),
  match: z.object({
    fileGlob: z.string(),
    contentIncludes: z.string().optional(),
  }),
  speculation: z.number(),
  timeoutMs: z.number(),
  debounceMs: z.number(),
  template: z.string(),
})

const SuggestionSchema = z.object({
  id: z.string(),
  taskID: z.string(),
  branchID: z.string(),
  diff: z.string(),
  verifiers: z.array(VerifierResultSchema),
  createdAt: z.number(),
})

export const LivingRoutes = () =>
  new Hono()
    .get(
      "/rules",
      describeRoute({
        summary: "List Living rules",
        operationId: "living.rules.list",
        responses: {
          200: {
            description: "Discovered Living rules",
            content: { "application/json": { schema: resolver(z.array(RuleSchema)) } },
          },
        },
      }),
      async (c) =>
        jsonRequest("LivingRoutes.rules.list", c, function* () {
          const watcher = yield* LivingWatcher.Service
          const rules = yield* watcher.rules()
          return rules.map((r) => ({
            name: r.name as string,
            source: r.source,
            agent: r.agent,
            match: r.match,
            speculation: r.speculation,
            timeoutMs: r.timeoutMs,
            debounceMs: r.debounceMs,
            template: r.template,
          }))
        }),
    )
    .get(
      "/suggestions",
      describeRoute({
        summary: "List pending Living suggestions",
        operationId: "living.suggestions.list",
        responses: {
          200: {
            description: "Pending suggestions",
            content: { "application/json": { schema: resolver(z.array(SuggestionSchema)) } },
          },
        },
      }),
      async (c) =>
        jsonRequest("LivingRoutes.suggestions.list", c, function* () {
          const store = yield* LivingSuggestions.Service
          yield* store.init()
          const list = yield* store.list()
          return list.map((s) => ({
            id: s.id as string,
            taskID: s.taskID as string,
            branchID: s.branchID as string,
            diff: s.diff,
            verifiers: s.verifiers,
            createdAt: s.createdAt,
          }))
        }),
    )
    .get(
      "/suggestions/:id",
      describeRoute({
        summary: "Get a single Living suggestion",
        operationId: "living.suggestions.get",
        responses: {
          200: {
            description: "Suggestion",
            content: { "application/json": { schema: resolver(SuggestionSchema.optional()) } },
          },
        },
      }),
      validator("param", z.object({ id: z.string() })),
      async (c) =>
        jsonRequest("LivingRoutes.suggestions.get", c, function* () {
          const store = yield* LivingSuggestions.Service
          yield* store.init()
          const s = yield* store.get(SuggestionID.make(c.req.valid("param").id))
          if (!s) return null
          return {
            id: s.id as string,
            taskID: s.taskID as string,
            branchID: s.branchID as string,
            diff: s.diff,
            verifiers: s.verifiers,
            createdAt: s.createdAt,
          }
        }),
    )
    .post(
      "/suggestions/:id/accept",
      describeRoute({
        summary: "Accept a Living suggestion (apply diff or commit to branch)",
        operationId: "living.suggestions.accept",
        responses: {
          200: {
            description: "Result",
            content: {
              "application/json": {
                schema: resolver(
                  z.object({
                    applied: z.boolean(),
                    branch: z.string().optional(),
                    commit: z.string().optional(),
                    error: z.string().optional(),
                  }),
                ),
              },
            },
          },
        },
      }),
      validator("param", z.object({ id: z.string() })),
      validator(
        "json",
        z.object({
          feedback: z.string().optional(),
          commitToBranch: z.boolean().optional(),
          branchPrefix: z.string().optional(),
          commitMessage: z.string().optional(),
        }),
      ),
      async (c) =>
        jsonRequest("LivingRoutes.suggestions.accept", c, function* () {
          const store = yield* LivingSuggestions.Service
          yield* store.init()
          return yield* store.accept(SuggestionID.make(c.req.valid("param").id), c.req.valid("json"))
        }),
    )
    .post(
      "/suggestions/:id/reject",
      describeRoute({
        summary: "Reject (discard) a Living suggestion",
        operationId: "living.suggestions.reject",
        responses: {
          200: {
            description: "Result",
            content: {
              "application/json": { schema: resolver(z.object({ removed: z.boolean() })) },
            },
          },
        },
      }),
      validator("param", z.object({ id: z.string() })),
      validator("json", z.object({ feedback: z.string().optional() })),
      async (c) =>
        jsonRequest("LivingRoutes.suggestions.reject", c, function* () {
          const store = yield* LivingSuggestions.Service
          yield* store.init()
          return yield* store.reject(SuggestionID.make(c.req.valid("param").id), c.req.valid("json").feedback)
        }),
    )
    .post(
      "/trigger",
      describeRoute({
        summary: "Manually emit a file-change event for Living",
        operationId: "living.trigger",
        responses: {
          200: { description: "Triggered", content: { "application/json": { schema: resolver(z.boolean()) } } },
        },
      }),
      validator(
        "json",
        z.object({
          file: z.string(),
          event: z.union([z.literal("add"), z.literal("change"), z.literal("unlink")]).default("change"),
        }),
      ),
      async (c) =>
        jsonRequest("LivingRoutes.trigger", c, function* () {
          const watcher = yield* LivingWatcher.Service
          const body = c.req.valid("json")
          yield* watcher.evaluate({ file: body.file, event: body.event })
          return true
        }),
    )
    .post(
      "/run",
      describeRoute({
        summary: "Run a named rule against a file (bypass matching)",
        operationId: "living.run",
        responses: {
          200: { description: "Started", content: { "application/json": { schema: resolver(z.boolean()) } } },
        },
      }),
      validator(
        "json",
        z.object({
          rule: z.string(),
          file: z.string(),
          speculation: z.number().int().min(1).max(8).optional(),
        }),
      ),
      async (c) =>
        jsonRequest("LivingRoutes.run", c, function* () {
          const body = c.req.valid("json")
          const watcher = yield* LivingWatcher.Service
          const spec = yield* LivingSpec.Service
          const rule = yield* watcher.getRule(body.rule)
          if (!rule) return false
          yield* spec.run({
            taskID: TaskID.ascending(),
            ruleName: RuleName.make(rule.name),
            agent: rule.agent,
            targetFile: body.file,
            speculation: body.speculation ?? rule.speculation,
          })
          return true
        }),
    )
