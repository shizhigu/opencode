/**
 * 集成测试 LivingWatcher.
 *
 * 不依赖真实 file watcher binding —— 用 watcher.evaluate(...) 直接喂事件,
 * 验证规则匹配 → 发布 LivingEvent.TaskSpawned。
 */

import { describe, expect, test } from "bun:test"
import path from "path"
import fs from "fs/promises"
import { ConfigProvider, Deferred, Effect, Fiber, Layer, ManagedRuntime } from "effect"
import { tmpdir } from "../fixture/fixture"
import { Bus } from "../../src/bus"
import { Config } from "../../src/config"
import { Instance } from "../../src/project/instance"
import { LivingWatcher } from "../../src/living/watcher"
import { LivingEvent } from "../../src/living/event"

const livingConfigLayer = ConfigProvider.layer(
  ConfigProvider.fromUnknown({
    OPENCODE_EXPERIMENTAL_LIVING: "true",
  }),
)

async function withWatcher<A>(
  directory: string,
  body: (svc: LivingWatcher.Interface) => Promise<A>,
): Promise<A> {
  return Instance.provide({
    directory,
    fn: async () => {
      const layer: Layer.Layer<LivingWatcher.Service, never, never> = LivingWatcher.layer.pipe(
        Layer.provide(Bus.layer),
        Layer.provide(Config.defaultLayer),
        Layer.provide(livingConfigLayer),
      )
      const rt = ManagedRuntime.make(layer)
      try {
        return await rt.runPromise(LivingWatcher.Service.use((s) => Effect.promise(() => body(s))))
      } finally {
        await rt.dispose()
      }
    },
  })
}

async function withRule(opts: { dir: string; name: string; body: string }) {
  const livingDir = path.join(opts.dir, ".opencode", "living")
  await fs.mkdir(livingDir, { recursive: true })
  await fs.writeFile(path.join(livingDir, `${opts.name}.md`), opts.body, "utf8")
}

describe("LivingWatcher (integration)", () => {
  test("loads rules from .opencode/living and exposes them", async () => {
    await using tmp = await tmpdir()
    await withRule({
      dir: tmp.path,
      name: "demo",
      body: `---
match:
  fileGlob: "**/*.ts"
agent: build
---
do something
`,
    })
    await withWatcher(tmp.path, async (svc) => {
      const rules = await Effect.runPromise(svc.rules())
      expect(rules).toHaveLength(1)
      expect(rules[0].name).toBe("demo")
      expect(rules[0].agent).toBe("build")
    })
  })

  test("evaluates a file change against rule and publishes TaskSpawned", async () => {
    await using tmp = await tmpdir()
    await withRule({
      dir: tmp.path,
      name: "todo-opt",
      body: `---
match:
  fileGlob: "**/*.ts"
  contentIncludes: "TODO: optimize"
agent: build
speculation: 2
---
optimize {{file}}
`,
    })
    const targetFile = path.join(tmp.path, "src", "foo.ts")
    await fs.mkdir(path.dirname(targetFile), { recursive: true })
    await fs.writeFile(targetFile, "// TODO: optimize this query\nexport const q = 1\n", "utf8")

    await withWatcher(tmp.path, async (svc) => {
      const observed = await Effect.runPromise(
        Effect.gen(function* () {
          const deferred = yield* Deferred.make<{
            taskID: string
            ruleName: string
            agent: string
            targetFile: string
            speculation: number
          }>()
          const fiber = yield* Effect.forkScoped(
            Bus.Service.use((bus) =>
              bus.subscribeCallback(LivingEvent.Event.TaskSpawned, (evt) => {
                Deferred.doneUnsafe(deferred, Effect.succeed(evt.properties as any))
              }),
            ),
          )
          // give subscription a tick
          yield* Effect.sleep(50)
          yield* svc.evaluate({ file: targetFile, event: "change" })
          const result = yield* Deferred.await(deferred).pipe(Effect.timeout(2000))
          yield* Fiber.interrupt(fiber)
          return result
        }).pipe(Effect.provide(Bus.layer), Effect.scoped),
      )

      expect(observed.ruleName).toBe("todo-opt")
      expect(observed.agent).toBe("build")
      expect(observed.targetFile).toBe(targetFile)
      expect(observed.speculation).toBe(2)
      expect(observed.taskID).toMatch(/^ltsk_/)
    })
  })

  test("does not publish when contentIncludes does not match", async () => {
    await using tmp = await tmpdir()
    await withRule({
      dir: tmp.path,
      name: "todo-opt",
      body: `---
match:
  fileGlob: "**/*.ts"
  contentIncludes: "TODO: optimize"
agent: build
---
optimize {{file}}
`,
    })
    const targetFile = path.join(tmp.path, "src", "bar.ts")
    await fs.mkdir(path.dirname(targetFile), { recursive: true })
    await fs.writeFile(targetFile, "export const x = 1\n", "utf8")

    await withWatcher(tmp.path, async (svc) => {
      const seen = await Effect.runPromise(
        Effect.gen(function* () {
          let count = 0
          const fiber = yield* Effect.forkScoped(
            Bus.Service.use((bus) =>
              bus.subscribeCallback(LivingEvent.Event.TaskSpawned, () => {
                count++
              }),
            ),
          )
          yield* Effect.sleep(50)
          yield* svc.evaluate({ file: targetFile, event: "change" })
          yield* Effect.sleep(150)
          yield* Fiber.interrupt(fiber)
          return count
        }).pipe(Effect.provide(Bus.layer), Effect.scoped),
      )
      expect(seen).toBe(0)
    })
  })

  test("debounces repeat events to the same file/rule", async () => {
    await using tmp = await tmpdir()
    await withRule({
      dir: tmp.path,
      name: "debounce-rule",
      body: `---
match:
  fileGlob: "**/*.ts"
agent: build
debounceMs: 1000
---
do
`,
    })
    const targetFile = path.join(tmp.path, "src", "spam.ts")
    await fs.mkdir(path.dirname(targetFile), { recursive: true })
    await fs.writeFile(targetFile, "x", "utf8")

    await withWatcher(tmp.path, async (svc) => {
      const seen = await Effect.runPromise(
        Effect.gen(function* () {
          let count = 0
          const fiber = yield* Effect.forkScoped(
            Bus.Service.use((bus) =>
              bus.subscribeCallback(LivingEvent.Event.TaskSpawned, () => {
                count++
              }),
            ),
          )
          yield* Effect.sleep(50)
          yield* svc.evaluate({ file: targetFile, event: "change" })
          yield* svc.evaluate({ file: targetFile, event: "change" })
          yield* svc.evaluate({ file: targetFile, event: "change" })
          yield* Effect.sleep(150)
          yield* Fiber.interrupt(fiber)
          return count
        }).pipe(Effect.provide(Bus.layer), Effect.scoped),
      )
      expect(seen).toBe(1)
    })
  })

  test("ignores delete events", async () => {
    await using tmp = await tmpdir()
    await withRule({
      dir: tmp.path,
      name: "any-ts",
      body: `---
match:
  fileGlob: "**/*.ts"
agent: build
---
do
`,
    })
    await withWatcher(tmp.path, async (svc) => {
      const seen = await Effect.runPromise(
        Effect.gen(function* () {
          let count = 0
          const fiber = yield* Effect.forkScoped(
            Bus.Service.use((bus) =>
              bus.subscribeCallback(LivingEvent.Event.TaskSpawned, () => {
                count++
              }),
            ),
          )
          yield* Effect.sleep(50)
          yield* svc.evaluate({ file: path.join(tmp.path, "x.ts"), event: "unlink" })
          yield* Effect.sleep(150)
          yield* Fiber.interrupt(fiber)
          return count
        }).pipe(Effect.provide(Bus.layer), Effect.scoped),
      )
      expect(seen).toBe(0)
    })
  })

  test("ignores changes inside .opencode/living/", async () => {
    await using tmp = await tmpdir()
    await withRule({
      dir: tmp.path,
      name: "all-ts",
      body: `---
match:
  fileGlob: "**/*.ts"
agent: build
---
do
`,
    })
    const trickFile = path.join(tmp.path, ".opencode", "living", "rogue.ts")
    await withWatcher(tmp.path, async (svc) => {
      const seen = await Effect.runPromise(
        Effect.gen(function* () {
          let count = 0
          const fiber = yield* Effect.forkScoped(
            Bus.Service.use((bus) =>
              bus.subscribeCallback(LivingEvent.Event.TaskSpawned, () => {
                count++
              }),
            ),
          )
          yield* Effect.sleep(50)
          yield* svc.evaluate({ file: trickFile, event: "change" })
          yield* Effect.sleep(100)
          yield* Fiber.interrupt(fiber)
          return count
        }).pipe(Effect.provide(Bus.layer), Effect.scoped),
      )
      expect(seen).toBe(0)
    })
  })

  test("reload picks up newly added rules", async () => {
    await using tmp = await tmpdir()
    await withWatcher(tmp.path, async (svc) => {
      let rules = await Effect.runPromise(svc.rules())
      expect(rules).toHaveLength(0)

      await withRule({
        dir: tmp.path,
        name: "added",
        body: `---
match: { fileGlob: "**/*.ts" }
agent: build
---
do
`,
      })
      await Effect.runPromise(svc.reload())
      rules = await Effect.runPromise(svc.rules())
      expect(rules).toHaveLength(1)
      expect(rules[0].name).toBe("added")
    })
  })

  test("malformed rule files are skipped, others still load", async () => {
    await using tmp = await tmpdir()
    await withRule({
      dir: tmp.path,
      name: "good",
      body: `---
match: { fileGlob: "**/*.ts" }
agent: build
---
do
`,
    })
    await withRule({
      dir: tmp.path,
      name: "bad",
      body: `---
match: { fileGlob: "**/*.ts" }
# missing agent
---
do
`,
    })
    await withWatcher(tmp.path, async (svc) => {
      const rules = await Effect.runPromise(svc.rules())
      expect(rules).toHaveLength(1)
      expect(rules[0].name).toBe("good")
    })
  })
})
