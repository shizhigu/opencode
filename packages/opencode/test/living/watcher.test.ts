/**
 * 集成测试 LivingWatcher.
 *
 * 用 opencode 内部的 testEffect + provideTmpdirInstance:
 *  - 单一 Effect scope 把 watcher 和 test body 跑在一起
 *  - Bus.Service 是共享 instance(否则两边走两个 PubSub 谁也看不到谁)
 *  - tmpdir 自动清理 + Instance.provide 自动绑定 ALS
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
import { LivingWatcher } from "../../src/living/watcher"
import { LivingEvent } from "../../src/living/event"

const livingConfigLayer = ConfigProvider.layer(
  ConfigProvider.fromUnknown({ OPENCODE_EXPERIMENTAL_LIVING: "true" }),
)

const node = CrossSpawnSpawner.defaultLayer
// provideMerge keeps Bus + AppFileSystem in the resulting layer's service set,
// so test body can `yield* Bus.Service` and 跟 watcher 共享同一 instance。
const layer = LivingWatcher.layer.pipe(
  Layer.provideMerge(Bus.layer),
  Layer.provideMerge(AppFileSystem.defaultLayer),
  Layer.provide(livingConfigLayer),
  Layer.provideMerge(node),
)

const it = testEffect(layer)

async function writeRule(dir: string, name: string, body: string) {
  const livingDir = path.join(dir, ".opencode", "living")
  await fs.mkdir(livingDir, { recursive: true })
  await fs.writeFile(path.join(livingDir, `${name}.md`), body, "utf8")
}

describe("LivingWatcher (integration)", () => {
  it.live("loads rules from .opencode/living and exposes them", () =>
    provideTmpdirInstance((dir) =>
      Effect.gen(function* () {
        yield* Effect.promise(() =>
          writeRule(
            dir,
            "demo",
            `---
match:
  fileGlob: "**/*.ts"
agent: build
---
do something
`,
          ),
        )
        const svc = yield* LivingWatcher.Service
        const rules = yield* svc.rules()
        expect(rules).toHaveLength(1)
        expect(rules[0].name as string).toBe("demo")
        expect(rules[0].agent).toBe("build")
      }),
    ),
  )

  it.live("evaluates a file change against rule and publishes TaskSpawned", () =>
    provideTmpdirInstance((dir) =>
      Effect.gen(function* () {
        yield* Effect.promise(() =>
          writeRule(
            dir,
            "todo-opt",
            `---
match:
  fileGlob: "**/*.ts"
  contentIncludes: "TODO: optimize"
agent: build
speculation: 2
---
optimize {{file}}
`,
          ),
        )
        const targetFile = path.join(dir, "src", "foo.ts")
        yield* Effect.promise(async () => {
          await fs.mkdir(path.dirname(targetFile), { recursive: true })
          await fs.writeFile(targetFile, "// TODO: optimize this query\nexport const q = 1\n", "utf8")
        })

        const svc = yield* LivingWatcher.Service
        const bus = yield* Bus.Service
        let received: any
        const unsub = yield* bus.subscribeCallback(LivingEvent.Event.TaskSpawned, (evt) => {
          received = evt.properties
        })
        yield* Effect.sleep("20 millis")
        yield* svc.evaluate({ file: targetFile, event: "change" })
        // poll up to 2s
        for (let i = 0; i < 100 && !received; i++) yield* Effect.sleep("20 millis")
        unsub()

        expect(received).toBeDefined()
        expect(received.ruleName).toBe("todo-opt")
        expect(received.agent).toBe("build")
        expect(received.targetFile).toBe(targetFile)
        expect(received.speculation).toBe(2)
        expect(received.taskID).toMatch(/^ltsk_/)
      }),
    ),
  )

  it.live("does not publish when contentIncludes does not match", () =>
    provideTmpdirInstance((dir) =>
      Effect.gen(function* () {
        yield* Effect.promise(() =>
          writeRule(
            dir,
            "todo-opt",
            `---
match:
  fileGlob: "**/*.ts"
  contentIncludes: "TODO: optimize"
agent: build
---
do
`,
          ),
        )
        const targetFile = path.join(dir, "src", "bar.ts")
        yield* Effect.promise(async () => {
          await fs.mkdir(path.dirname(targetFile), { recursive: true })
          await fs.writeFile(targetFile, "export const x = 1\n", "utf8")
        })

        const svc = yield* LivingWatcher.Service
        const bus = yield* Bus.Service
        let count = 0
        const unsub = yield* bus.subscribeCallback(LivingEvent.Event.TaskSpawned, () => {
          count++
        })
        yield* Effect.sleep("20 millis")
        yield* svc.evaluate({ file: targetFile, event: "change" })
        yield* Effect.sleep("150 millis")
        unsub()

        expect(count).toBe(0)
      }),
    ),
  )

  it.live("debounces repeat events to the same file/rule", () =>
    provideTmpdirInstance((dir) =>
      Effect.gen(function* () {
        yield* Effect.promise(() =>
          writeRule(
            dir,
            "debounce",
            `---
match:
  fileGlob: "**/*.ts"
agent: build
debounceMs: 1000
---
do
`,
          ),
        )
        const targetFile = path.join(dir, "src", "spam.ts")
        yield* Effect.promise(async () => {
          await fs.mkdir(path.dirname(targetFile), { recursive: true })
          await fs.writeFile(targetFile, "x", "utf8")
        })

        const svc = yield* LivingWatcher.Service
        const bus = yield* Bus.Service
        let count = 0
        const unsub = yield* bus.subscribeCallback(LivingEvent.Event.TaskSpawned, () => {
          count++
        })
        yield* Effect.sleep("20 millis")
        yield* svc.evaluate({ file: targetFile, event: "change" })
        yield* svc.evaluate({ file: targetFile, event: "change" })
        yield* svc.evaluate({ file: targetFile, event: "change" })
        yield* Effect.sleep("200 millis")
        unsub()

        expect(count).toBe(1)
      }),
    ),
  )

  it.live("ignores delete events", () =>
    provideTmpdirInstance((dir) =>
      Effect.gen(function* () {
        yield* Effect.promise(() =>
          writeRule(
            dir,
            "any-ts",
            `---
match:
  fileGlob: "**/*.ts"
agent: build
---
do
`,
          ),
        )
        const svc = yield* LivingWatcher.Service
        const bus = yield* Bus.Service
        let count = 0
        const unsub = yield* bus.subscribeCallback(LivingEvent.Event.TaskSpawned, () => {
          count++
        })
        yield* Effect.sleep("20 millis")
        yield* svc.evaluate({ file: path.join(dir, "x.ts"), event: "unlink" })
        yield* Effect.sleep("150 millis")
        unsub()
        expect(count).toBe(0)
      }),
    ),
  )

  it.live("ignores changes inside .opencode/living/", () =>
    provideTmpdirInstance((dir) =>
      Effect.gen(function* () {
        yield* Effect.promise(() =>
          writeRule(
            dir,
            "all-ts",
            `---
match:
  fileGlob: "**/*.ts"
agent: build
---
do
`,
          ),
        )
        const svc = yield* LivingWatcher.Service
        const bus = yield* Bus.Service
        let count = 0
        const unsub = yield* bus.subscribeCallback(LivingEvent.Event.TaskSpawned, () => {
          count++
        })
        yield* Effect.sleep("20 millis")
        yield* svc.evaluate({ file: path.join(dir, ".opencode", "living", "rogue.ts"), event: "change" })
        yield* Effect.sleep("150 millis")
        unsub()
        expect(count).toBe(0)
      }),
    ),
  )

  it.live("reload picks up newly added rules", () =>
    provideTmpdirInstance((dir) =>
      Effect.gen(function* () {
        const svc = yield* LivingWatcher.Service
        let rules = yield* svc.rules()
        expect(rules).toHaveLength(0)

        yield* Effect.promise(() =>
          writeRule(
            dir,
            "added",
            `---
match: { fileGlob: "**/*.ts" }
agent: build
---
do
`,
          ),
        )
        yield* svc.reload()
        rules = yield* svc.rules()
        expect(rules).toHaveLength(1)
        expect(rules[0].name as string).toBe("added")
      }),
    ),
  )

  it.live("malformed rule files are skipped, others still load", () =>
    provideTmpdirInstance((dir) =>
      Effect.gen(function* () {
        yield* Effect.promise(() =>
          writeRule(
            dir,
            "good",
            `---
match: { fileGlob: "**/*.ts" }
agent: build
---
do
`,
          ),
        )
        yield* Effect.promise(() =>
          writeRule(
            dir,
            "bad",
            `---
match: { fileGlob: "**/*.ts" }
# missing agent
---
do
`,
          ),
        )
        const svc = yield* LivingWatcher.Service
        const rules = yield* svc.rules()
        expect(rules).toHaveLength(1)
        expect(rules[0].name as string).toBe("good")
      }),
    ),
  )
})
