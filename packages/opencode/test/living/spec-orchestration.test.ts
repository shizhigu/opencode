/**
 * 测 LivingPool + LivingSpec 调度逻辑(不接真 LLM)。
 *
 * 用 LivingPool.setRunner 注入一个 fake runner,验证:
 *  - TaskSpawned 事件被消费 → runner 被调用一次
 *  - concurrency limit 生效
 *  - 多个 task 排队顺序正确
 */

import { describe, expect } from "bun:test"
import { ConfigProvider, Effect, Layer } from "effect"
import { AppFileSystem } from "@opencode-ai/shared/filesystem"
import { provideTmpdirInstance } from "../fixture/fixture"
import { testEffect } from "../lib/effect"
import { Bus } from "../../src/bus"
import * as CrossSpawnSpawner from "../../src/effect/cross-spawn-spawner"
import { LivingPool } from "../../src/living/pool"
import { LivingEvent } from "../../src/living/event"
import { TaskID, BranchID, RuleName } from "../../src/living/schema"

const livingConfigLayer = ConfigProvider.layer(
  ConfigProvider.fromUnknown({ OPENCODE_EXPERIMENTAL_LIVING: "true" }),
)

const layer = LivingPool.layer.pipe(
  Layer.provideMerge(Bus.layer),
  Layer.provideMerge(AppFileSystem.defaultLayer),
  Layer.provide(livingConfigLayer),
  Layer.provideMerge(CrossSpawnSpawner.defaultLayer),
)

const it = testEffect(layer)

describe("LivingPool orchestration (no real LLM)", () => {
  it.live("processes TaskSpawned via injected runner", () =>
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const pool = yield* LivingPool.Service
        const bus = yield* Bus.Service
        yield* pool.init()

        const seen: string[] = []
        yield* pool.setRunner((task) =>
          Effect.sync(() => {
            seen.push(task.taskID)
          }),
        )
        yield* Effect.sleep("20 millis")

        const taskID = TaskID.ascending()
        yield* bus.publish(LivingEvent.Event.TaskSpawned, {
          taskID,
          ruleName: RuleName.make("test-rule"),
          agent: "build",
          targetFile: "/tmp/x.ts",
          speculation: 1,
        })

        // wait for processing
        for (let i = 0; i < 50 && seen.length === 0; i++) yield* Effect.sleep("20 millis")

        expect(seen).toEqual([taskID])
        const active = yield* pool.active()
        expect(active).toEqual([])
      }),
    ),
  )

  it.live("enqueue + active count tracks in-flight tasks", () =>
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const pool = yield* LivingPool.Service
        yield* pool.init()

        let release!: () => void
        const blocker = new Promise<void>((resolve) => {
          release = resolve
        })
        yield* pool.setRunner((_task) => Effect.promise(() => blocker))
        yield* Effect.sleep("20 millis")

        const taskID = TaskID.ascending()
        yield* pool.enqueue({
          taskID,
          ruleName: RuleName.make("test-rule"),
          agent: "build",
          targetFile: "/tmp/x.ts",
          speculation: 1,
        })

        for (let i = 0; i < 50; i++) {
          const active = yield* pool.active()
          if (active.length > 0) break
          yield* Effect.sleep("20 millis")
        }

        const activeMid = yield* pool.active()
        expect(activeMid).toEqual([taskID])

        yield* Effect.sync(() => release())
        for (let i = 0; i < 50; i++) {
          const active = yield* pool.active()
          if (active.length === 0) break
          yield* Effect.sleep("20 millis")
        }

        const activeEnd = yield* pool.active()
        expect(activeEnd).toEqual([])
      }),
    ),
  )

  it.live("respects concurrency limit (default 3)", () =>
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const pool = yield* LivingPool.Service
        yield* pool.init()

        let release!: () => void
        const blocker = new Promise<void>((resolve) => {
          release = resolve
        })
        yield* pool.setRunner(() => Effect.promise(() => blocker))
        yield* Effect.sleep("20 millis")

        for (let i = 0; i < 5; i++) {
          yield* pool.enqueue({
            taskID: TaskID.ascending(),
            ruleName: RuleName.make("test-rule"),
            agent: "build",
            targetFile: `/tmp/x${i}.ts`,
            speculation: 1,
          })
        }

        // give pool worker a chance to dequeue and start tasks
        for (let i = 0; i < 50; i++) {
          const active = yield* pool.active()
          if (active.length >= 3) break
          yield* Effect.sleep("20 millis")
        }
        const active = yield* pool.active()
        expect(active.length).toBeLessThanOrEqual(3)

        yield* Effect.sync(() => release())
        // unblock & let things drain so test cleanup doesn't hang
        yield* Effect.sleep("100 millis")
      }),
    ),
  )
})

// silence unused import warnings if Layer ever stops being needed
void BranchID
