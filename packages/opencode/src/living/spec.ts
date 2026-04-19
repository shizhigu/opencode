/**
 * LivingSpec:接 LivingPool 给的任务,fork N 条 speculation 分支跑。
 *
 * 第一版骨架:
 *   - run(task) 串行跑 N 条 branch(每条独立 child session,独立 git snapshot)
 *   - 每条跑完调 LivingVerifier
 *   - 喂结果给 LivingArbiter,emit SuggestionReady
 *
 * W3 之前 placeholder 实现是:logs only。完整实现需对接 Session.Service + Snapshot.Service + LivingVerifier。
 */

import { Context, Effect, Layer } from "effect"
import { Bus } from "@/bus"
import { InstanceState } from "@/effect"
import { Log } from "@/util"
import { Event } from "./event"
import { LivingPool, type QueuedTask } from "./pool"
import { LivingVerifier } from "./verifier"
import { TaskID } from "./schema"

const log = Log.create({ service: "living.spec" })

export interface Interface {
  readonly init: () => Effect.Effect<void>
  /** 直接跑一条 task(测试/手动用)。生产走 LivingPool 自动派发。 */
  readonly run: (task: QueuedTask) => Effect.Effect<void>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/LivingSpec") {}

export const layer: Layer.Layer<
  Service,
  never,
  Bus.Service | LivingPool.Service | LivingVerifier.Service
> = Layer.effect(
  Service,
  Effect.gen(function* () {
    const bus = yield* Bus.Service
    const pool = yield* LivingPool.Service

    const runImpl = Effect.fn("LivingSpec.run")(function* (task: QueuedTask) {
      log.info("speculative run start (placeholder)", { task })
      // TODO(W3): 对接 Session/Snapshot 真正 fork N 个 branch
      yield* bus.publish(Event.TaskFinished, {
        taskID: TaskID.make(task.taskID),
        status: "completed",
        reason: "placeholder runner — speculation not yet wired",
      })
    })

    yield* InstanceState.make<{ ready: boolean }>(
      Effect.fn("LivingSpec.state")(function* () {
        yield* pool.setRunner(runImpl)
        log.info("living spec attached as pool runner")
        return { ready: true }
      }),
    )

    return Service.of({
      init: Effect.fn("LivingSpec.init")(function* () {
        // ensure InstanceState init has fired
        yield* pool.init()
      }),
      run: runImpl,
    })
  }),
)

export const defaultLayer = layer.pipe(
  Layer.provide(Bus.layer),
  Layer.provide(LivingPool.defaultLayer),
  Layer.provide(LivingVerifier.defaultLayer),
)

export * as LivingSpec from "./spec"
