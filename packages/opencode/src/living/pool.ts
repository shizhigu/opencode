/**
 * LivingPool:concurrency-bounded background worker。
 *
 * 接收 LivingEvent.TaskSpawned,把任务排队,有空闲槽位就跑。
 * 在 v1 里:每个任务直接 forward 给 LivingSpec.run(taskID, ...)。
 *
 * 第一版只暴露:
 *   - enqueue(task) → 排队
 *   - active() → 当前在跑的 task 数
 *   - waiting() → 等待中的数
 * 真实绑 Bus.subscribe(TaskSpawned) → enqueue 在 W3 写完整版之前用 init() 触发。
 */

import { Context, Effect, Layer, Queue, Semaphore } from "effect"
import { Flag } from "@/flag/flag"
import { Log } from "@/util"
import { InstanceState } from "@/effect"
import { Bus } from "@/bus"
import { Event } from "./event"

const log = Log.create({ service: "living.pool" })

export interface QueuedTask {
  taskID: string
  ruleName: string
  agent: string
  targetFile: string
  speculation: number
}

interface State {
  queue: Queue.Queue<QueuedTask>
  semaphore: Semaphore.Semaphore
  active: Set<string>
  /**
   * 真实执行函数:由 LivingSpec 在装配时注入。
   * 占位实现是日志 + 立即结束。
   */
  runner: (task: QueuedTask) => Effect.Effect<void>
}

export interface Interface {
  readonly init: () => Effect.Effect<void>
  readonly enqueue: (task: QueuedTask) => Effect.Effect<void>
  readonly active: () => Effect.Effect<string[]>
  readonly waiting: () => Effect.Effect<number>
  readonly setRunner: (fn: (task: QueuedTask) => Effect.Effect<void>) => Effect.Effect<void>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/LivingPool") {}

const placeholderRunner = (task: QueuedTask) =>
  Effect.gen(function* () {
    log.info("placeholder runner: task received but no LivingSpec attached", { task })
    yield* Effect.void
  })

export const layer: Layer.Layer<Service, never, Bus.Service> = Layer.effect(
  Service,
  Effect.gen(function* () {
    const bus = yield* Bus.Service
    const concurrency = Flag.OPENCODE_LIVING_CONCURRENCY

    const state = yield* InstanceState.make<State>(
      Effect.fn("LivingPool.state")(function* () {
        const queue = yield* Queue.unbounded<QueuedTask>()
        const semaphore = yield* Effect.sync(() => Semaphore.makeUnsafe(concurrency))
        const value: State = {
          queue,
          semaphore,
          active: new Set(),
          runner: placeholderRunner,
        }

        // 后台 worker:从 queue 取任务,等 semaphore,跑 runner,释放
        yield* Effect.forkScoped(
          Effect.forever(
            Effect.gen(function* () {
              const task = yield* Queue.take(queue)
              yield* Effect.forkScoped(
                value.semaphore.withPermits(1)(
                  Effect.gen(function* () {
                    value.active.add(task.taskID)
                    log.info("running task", { taskID: task.taskID, agent: task.agent })
                    try {
                      yield* value.runner(task).pipe(
                        Effect.catchCause((cause) => {
                          log.error("task runner failed", { taskID: task.taskID, cause: String(cause) })
                          return Effect.void
                        }),
                      )
                    } finally {
                      value.active.delete(task.taskID)
                    }
                  }),
                ),
              )
            }),
          ),
        )

        // 订阅 TaskSpawned → enqueue
        // subscribeCallback 内部已 forkScoped,这里只把 unsub 句柄扔掉。
        yield* bus.subscribeCallback(Event.TaskSpawned, (evt) => {
          const props = evt.properties
          Queue.offerUnsafe(queue, {
            taskID: props.taskID,
            ruleName: props.ruleName,
            agent: props.agent,
            targetFile: props.targetFile,
            speculation: props.speculation,
          })
        })

        log.info("living pool armed", { concurrency })
        return value
      }),
    )

    return Service.of({
      init: Effect.fn("LivingPool.init")(function* () {
        yield* InstanceState.get(state)
      }),
      enqueue: Effect.fn("LivingPool.enqueue")(function* (task) {
        const s = yield* InstanceState.get(state)
        Queue.offerUnsafe(s.queue, task)
      }),
      active: Effect.fn("LivingPool.active")(function* () {
        const s = yield* InstanceState.get(state)
        return [...s.active]
      }),
      waiting: Effect.fn("LivingPool.waiting")(function* () {
        const s = yield* InstanceState.get(state)
        return yield* Queue.size(s.queue)
      }),
      setRunner: Effect.fn("LivingPool.setRunner")(function* (fn) {
        const s = yield* InstanceState.get(state)
        s.runner = fn
      }),
    })
  }),
)

export const defaultLayer = layer.pipe(Layer.provide(Bus.layer))

export * as LivingPool from "./pool"
