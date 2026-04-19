/**
 * LivingSuggestions:接收 Spec 出炉的 SuggestionReady,在 InstanceState 内挂账。
 * 用户通过 CLI / TUI accept/reject 时,apply 或 discard。
 *
 * Apply 用 `git apply` 把 unified diff 打回 worktree(用 git 而不是手写 patch 算法,
 * 因为 git apply 处理 hunk fuzz / line-ending / file rename 已经足够鲁棒)。
 */

import { Context, Effect, Layer, Stream } from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/unstable/process"
import * as CrossSpawnSpawner from "@/effect/cross-spawn-spawner"
import { Bus } from "@/bus"
import { InstanceState } from "@/effect"
import { Instance } from "@/project/instance"
import { Log } from "@/util"
import { Event, type VerifierResult } from "./event"
import { SuggestionID, TaskID, BranchID } from "./schema"

const log = Log.create({ service: "living.suggestions" })

export interface PendingSuggestion {
  id: SuggestionID
  taskID: TaskID
  branchID: BranchID
  diff: string
  verifiers: VerifierResult[]
  createdAt: number
}

interface State {
  pending: Map<SuggestionID, PendingSuggestion>
}

export interface Interface {
  readonly init: () => Effect.Effect<void>
  readonly list: () => Effect.Effect<PendingSuggestion[]>
  readonly get: (id: SuggestionID) => Effect.Effect<PendingSuggestion | undefined>
  readonly accept: (id: SuggestionID, feedback?: string) => Effect.Effect<{ applied: boolean; error?: string }>
  readonly reject: (id: SuggestionID, feedback?: string) => Effect.Effect<{ removed: boolean }>
  readonly clear: () => Effect.Effect<void>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/LivingSuggestions") {}

export const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const bus = yield* Bus.Service
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner

    const applyDiff = Effect.fn("LivingSuggestions.applyDiff")(function* (diff: string) {
      const proc = ChildProcess.make("git", ["apply", "--whitespace=nowarn", "-"], {
        cwd: Instance.directory,
        extendEnv: true,
        stdin: Stream.make(new TextEncoder().encode(diff)),
      })
      const exec = Effect.scoped(
        Effect.gen(function* () {
          const handle = yield* spawner.spawn(proc)
          const stdoutP = Stream.mkString(Stream.decodeText(handle.stdout))
          const stderrP = Stream.mkString(Stream.decodeText(handle.stderr))
          const [stdout, stderr] = yield* Effect.all([stdoutP, stderrP], { concurrency: 2 })
          const exit = yield* handle.exitCode
          return { exit: exit as number, stdout, stderr }
        }),
      )
      return yield* exec.pipe(
        Effect.catch((cause) =>
          Effect.succeed({
            exit: -1,
            stdout: "",
            stderr: cause instanceof Error ? cause.message : String(cause),
          }),
        ),
      )
    })

    const state = yield* InstanceState.make<State>(
      Effect.fn("LivingSuggestions.state")(function* () {
        const value: State = { pending: new Map() }

        // 订阅 SuggestionReady → 入账
        yield* bus.subscribeCallback(Event.SuggestionReady, (evt) => {
          const p = evt.properties
          value.pending.set(p.suggestionID, {
            id: p.suggestionID,
            taskID: p.taskID,
            branchID: p.branchID,
            diff: p.diff,
            verifiers: p.verifiers,
            createdAt: Date.now(),
          })
          log.info("suggestion recorded", { id: p.suggestionID, diffLines: p.diff.split("\n").length })
        })

        return value
      }),
    )

    return Service.of({
      init: Effect.fn("LivingSuggestions.init")(function* () {
        yield* InstanceState.get(state)
      }),
      list: Effect.fn("LivingSuggestions.list")(function* () {
        const s = yield* InstanceState.get(state)
        return [...s.pending.values()].sort((a, b) => b.createdAt - a.createdAt)
      }),
      get: Effect.fn("LivingSuggestions.get")(function* (id) {
        const s = yield* InstanceState.get(state)
        return s.pending.get(id)
      }),
      accept: Effect.fn("LivingSuggestions.accept")(function* (id, feedback) {
        const s = yield* InstanceState.get(state)
        const sug = s.pending.get(id)
        if (!sug) return { applied: false, error: "suggestion not found" }
        const result = yield* applyDiff(sug.diff)
        if (result.exit !== 0) {
          log.warn("git apply failed", { id, exit: result.exit, stderr: result.stderr })
          return { applied: false, error: result.stderr || `git apply exit ${result.exit}` }
        }
        s.pending.delete(id)
        yield* bus.publish(Event.SuggestionResponded, { suggestionID: id, reply: "accepted" as const, feedback })
        log.info("suggestion accepted + applied", { id })
        return { applied: true }
      }),
      reject: Effect.fn("LivingSuggestions.reject")(function* (id, feedback) {
        const s = yield* InstanceState.get(state)
        const removed = s.pending.delete(id)
        if (removed) {
          yield* bus.publish(Event.SuggestionResponded, { suggestionID: id, reply: "rejected" as const, feedback })
          log.info("suggestion rejected", { id, feedback })
        }
        return { removed }
      }),
      clear: Effect.fn("LivingSuggestions.clear")(function* () {
        const s = yield* InstanceState.get(state)
        s.pending.clear()
      }),
    })
  }),
)

export const defaultLayer = Layer.suspend(() => layer.pipe(Layer.provide(Bus.layer), Layer.provide(CrossSpawnSpawner.defaultLayer)))

export * as LivingSuggestions from "./suggestions"
