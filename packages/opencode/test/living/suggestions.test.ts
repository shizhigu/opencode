/**
 * 测 LivingSuggestions 的 record / list / accept(git apply) / reject 生命周期。
 *
 * accept 用真 `git apply`(在 tmp git repo fixture),验证 diff 被实际写到 worktree。
 */

import { describe, expect } from "bun:test"
import path from "path"
import fs from "fs/promises"
import { ConfigProvider, Effect, Layer } from "effect"
import { AppFileSystem } from "@opencode-ai/shared/filesystem"
import { provideTmpdirInstance } from "../fixture/fixture"
import { testEffect } from "../lib/effect"
import { Bus } from "../../src/bus"
import * as CrossSpawnSpawner from "../../src/effect/cross-spawn-spawner"
import { LivingSuggestions } from "../../src/living/suggestions"
import { LivingEvent } from "../../src/living/event"
import { TaskID, BranchID, SuggestionID } from "../../src/living/schema"

const livingConfigLayer = ConfigProvider.layer(
  ConfigProvider.fromUnknown({ OPENCODE_EXPERIMENTAL_LIVING: "true" }),
)

const layer = LivingSuggestions.layer.pipe(
  Layer.provideMerge(Bus.layer),
  Layer.provideMerge(AppFileSystem.defaultLayer),
  Layer.provide(livingConfigLayer),
  Layer.provideMerge(CrossSpawnSpawner.defaultLayer),
)

const it = testEffect(layer)

const SAMPLE_DIFF = (filename: string) => `--- a/${filename}
+++ b/${filename}
@@ -1,3 +1,3 @@
-export const x = 1
+export const x = 42
 export const y = 2
 export const z = 3
`

describe("LivingSuggestions", () => {
  it.live("records SuggestionReady → list returns it", () =>
    provideTmpdirInstance(
      (dir) =>
        Effect.gen(function* () {
          const store = yield* LivingSuggestions.Service
          const bus = yield* Bus.Service
          yield* store.init()
          yield* Effect.sleep("20 millis")

          const suggestionID = SuggestionID.ascending()
          const taskID = TaskID.ascending()
          const branchID = BranchID.ascending()
          yield* bus.publish(LivingEvent.Event.SuggestionReady, {
            suggestionID,
            taskID,
            branchID,
            diff: SAMPLE_DIFF("foo.ts"),
            verifiers: [],
          })
          yield* Effect.sleep("50 millis")

          const list = yield* store.list()
          expect(list).toHaveLength(1)
          expect(list[0].id).toBe(suggestionID)
          expect(list[0].diff).toContain("export const x = 42")
          void dir
        }),
      { git: true },
    ),
  )

  it.live("accept applies diff via git apply", () =>
    provideTmpdirInstance(
      (dir) =>
        Effect.gen(function* () {
          const store = yield* LivingSuggestions.Service
          const bus = yield* Bus.Service
          yield* store.init()
          yield* Effect.sleep("20 millis")

          // seed file + commit (so git apply has a base)
          const target = path.join(dir, "foo.ts")
          yield* Effect.promise(async () => {
            await fs.writeFile(target, "export const x = 1\nexport const y = 2\nexport const z = 3\n", "utf8")
            const { $ } = await import("bun")
            await $`git add foo.ts && git commit -q -m "seed"`.cwd(dir)
          })

          const suggestionID = SuggestionID.ascending()
          yield* bus.publish(LivingEvent.Event.SuggestionReady, {
            suggestionID,
            taskID: TaskID.ascending(),
            branchID: BranchID.ascending(),
            diff: SAMPLE_DIFF("foo.ts"),
            verifiers: [],
          })
          yield* Effect.sleep("50 millis")

          const result = yield* store.accept(suggestionID, undefined)
          expect(result.applied).toBe(true)

          const after = yield* Effect.promise(() => fs.readFile(target, "utf8"))
          expect(after).toContain("export const x = 42")

          const list = yield* store.list()
          expect(list).toHaveLength(0)
        }),
      { git: true },
    ),
  )

  it.live("reject removes suggestion + emits SuggestionResponded", () =>
    provideTmpdirInstance(
      (dir) =>
        Effect.gen(function* () {
          const store = yield* LivingSuggestions.Service
          const bus = yield* Bus.Service
          yield* store.init()
          yield* Effect.sleep("20 millis")

          const suggestionID = SuggestionID.ascending()
          yield* bus.publish(LivingEvent.Event.SuggestionReady, {
            suggestionID,
            taskID: TaskID.ascending(),
            branchID: BranchID.ascending(),
            diff: SAMPLE_DIFF("foo.ts"),
            verifiers: [],
          })
          yield* Effect.sleep("50 millis")

          let responded: { reply: string; feedback?: string } | undefined
          const unsub = yield* bus.subscribeCallback(LivingEvent.Event.SuggestionResponded, (e) => {
            responded = { reply: e.properties.reply, feedback: e.properties.feedback }
          })

          const result = yield* store.reject(suggestionID, "diff is wrong")
          expect(result.removed).toBe(true)
          yield* Effect.sleep("50 millis")
          unsub()

          expect(responded?.reply).toBe("rejected")
          expect(responded?.feedback).toBe("diff is wrong")

          const list = yield* store.list()
          expect(list).toHaveLength(0)
          void dir
        }),
      { git: true },
    ),
  )

  it.live("accept on missing id returns error", () =>
    provideTmpdirInstance(
      () =>
        Effect.gen(function* () {
          const store = yield* LivingSuggestions.Service
          yield* store.init()

          const result = yield* store.accept(SuggestionID.make("lsug_nonexistent_zzzzzzzzzzzzzzzzz"), undefined)
          expect(result.applied).toBe(false)
          expect(result.error).toBeDefined()
        }),
      { git: true },
    ),
  )

  it.live("accept --branch creates a new git branch + commit, leaves worktree clean", () =>
    provideTmpdirInstance(
      (dir) =>
        Effect.gen(function* () {
          const store = yield* LivingSuggestions.Service
          const bus = yield* Bus.Service
          yield* store.init()
          yield* Effect.sleep("20 millis")

          const target = path.join(dir, "foo.ts")
          yield* Effect.promise(async () => {
            await fs.writeFile(target, "export const x = 1\nexport const y = 2\nexport const z = 3\n", "utf8")
            const { $ } = await import("bun")
            await $`git add foo.ts && git commit -q -m "seed"`.cwd(dir)
          })

          const suggestionID = SuggestionID.ascending()
          yield* bus.publish(LivingEvent.Event.SuggestionReady, {
            suggestionID,
            taskID: TaskID.ascending(),
            branchID: BranchID.ascending(),
            diff: SAMPLE_DIFF("foo.ts"),
            verifiers: [],
          })
          yield* Effect.sleep("50 millis")

          const result = yield* store.accept(suggestionID, { commitToBranch: true })
          expect(result.applied).toBe(true)
          expect(result.branch).toBeDefined()
          expect(result.branch!.startsWith("living/")).toBe(true)
          expect(result.commit).toBeDefined()

          // worktree should be clean (no changes applied)
          const after = yield* Effect.promise(() => fs.readFile(target, "utf8"))
          expect(after).toContain("export const x = 1") // unchanged
          expect(after).not.toContain("export const x = 42")

          // but branch should have the commit
          const { $ } = yield* Effect.promise(() => import("bun"))
          const branchContent = yield* Effect.promise(async () => {
            const out = await $`git show ${result.branch}:foo.ts`.cwd(dir).text()
            return out
          })
          expect(branchContent).toContain("export const x = 42")
        }),
      { git: true },
    ),
  )

  it.live("accept --branch fails gracefully when branch already exists", () =>
    provideTmpdirInstance(
      (dir) =>
        Effect.gen(function* () {
          const store = yield* LivingSuggestions.Service
          const bus = yield* Bus.Service
          yield* store.init()
          yield* Effect.sleep("20 millis")

          const target = path.join(dir, "foo.ts")
          yield* Effect.promise(async () => {
            await fs.writeFile(target, "export const x = 1\nexport const y = 2\nexport const z = 3\n", "utf8")
            const { $ } = await import("bun")
            await $`git add foo.ts && git commit -q -m "seed"`.cwd(dir)
          })

          const sid = SuggestionID.ascending()
          yield* bus.publish(LivingEvent.Event.SuggestionReady, {
            suggestionID: sid,
            taskID: TaskID.ascending(),
            branchID: BranchID.ascending(),
            diff: SAMPLE_DIFF("foo.ts"),
            verifiers: [],
          })
          yield* Effect.sleep("50 millis")

          const r1 = yield* store.accept(sid, { commitToBranch: true })
          expect(r1.applied).toBe(true)

          // re-publish same id (won't happen in real flow but exercises branch-exists path)
          yield* bus.publish(LivingEvent.Event.SuggestionReady, {
            suggestionID: sid,
            taskID: TaskID.ascending(),
            branchID: BranchID.ascending(),
            diff: SAMPLE_DIFF("foo.ts"),
            verifiers: [],
          })
          yield* Effect.sleep("50 millis")

          const r2 = yield* store.accept(sid, { commitToBranch: true, branchPrefix: "living/" })
          expect(r2.applied).toBe(false)
          expect(r2.error).toContain("already exists")
        }),
      { git: true },
    ),
  )

  it.live("accept of malformed diff returns failure (git apply errors)", () =>
    provideTmpdirInstance(
      (dir) =>
        Effect.gen(function* () {
          const store = yield* LivingSuggestions.Service
          const bus = yield* Bus.Service
          yield* store.init()
          yield* Effect.sleep("20 millis")

          const suggestionID = SuggestionID.ascending()
          yield* bus.publish(LivingEvent.Event.SuggestionReady, {
            suggestionID,
            taskID: TaskID.ascending(),
            branchID: BranchID.ascending(),
            diff: "this is not a diff at all",
            verifiers: [],
          })
          yield* Effect.sleep("50 millis")

          const result = yield* store.accept(suggestionID, undefined)
          expect(result.applied).toBe(false)
          expect(result.error).toBeDefined()
          void dir
        }),
      { git: true },
    ),
  )
})
