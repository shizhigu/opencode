/**
 * LivingWatcher:订阅 file watcher 事件,匹配 living rules,emit TaskSpawned。
 *
 * 关键行为:
 *   - 订阅 FileWatcher.Event.Updated
 *   - 对每条 rule 检查 file glob,命中则读文件做 contentIncludes 检查
 *   - 命中 → emit Event.TaskSpawned
 *   - per-(rule,file) 维护 debounce,避免狂触发
 *
 * 这一层不调 LLM、不开 session,只做"路由"。后续 LivingPool 接 TaskSpawned 真正跑任务。
 */

import path from "path"
import { Context, Effect, Layer, Stream } from "effect"
import { AppFileSystem } from "@opencode-ai/shared/filesystem"
import { Bus } from "@/bus"
import { InstanceState } from "@/effect"
import { Flag } from "@/flag/flag"
import { FileWatcher } from "@/file/watcher"
import { Instance } from "@/project/instance"
import { Log } from "@/util"
import { Event } from "./event"
import { findMatchedLine, matches, matchesPath, type Rule } from "./rule"
import { LivingLoader } from "./loader"
import { TaskID } from "./schema"

const log = Log.create({ service: "living.watcher" })

interface State {
  rules: Rule[]
  lastFire: Map<string, number> // key = `${ruleName}::${file}`
}

export interface Interface {
  readonly init: () => Effect.Effect<void>
  readonly rules: () => Effect.Effect<Rule[]>
  readonly getRule: (name: string) => Effect.Effect<Rule | undefined>
  /**
   * 同步推一个 file change 给 watcher 做评估(测试用,生产走 FileWatcher 订阅)。
   */
  readonly evaluate: (input: { file: string; event: "add" | "change" | "unlink" }) => Effect.Effect<void>
  /**
   * 主动重载 rules(用户加了新 .opencode/living/foo.md 后调)。
   */
  readonly reload: () => Effect.Effect<void>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/LivingWatcher") {}

function debounceKey(ruleName: string, file: string) {
  return `${ruleName}::${file}`
}

const evaluateOne = Effect.fn("LivingWatcher.evaluateOne")(function* (
  state: State,
  fs: AppFileSystem.Interface,
  bus: Bus.Interface,
  input: { file: string; event: "add" | "change" | "unlink" },
) {
  if (input.event === "unlink") return
  const dir = Instance.directory
  const relativeFile = path.relative(dir, input.file)
  // 任何路径在 living/ 自身的不响应,防递归
  if (relativeFile.startsWith(".opencode/living/") || relativeFile.startsWith(".opencode/living-runs/")) return

  // 先 path-only 粗筛(无 IO),再按需读 content 做精筛
  const candidates = state.rules.filter((r) => matchesPath(r, { file: input.file, relativeFile }))
  if (candidates.length === 0) return

  // 只有当至少一条规则需要 contentIncludes,才读文件
  const needContent = candidates.some((r) => r.match.contentIncludes !== undefined)
  let content: string | undefined
  if (needContent) {
    content = yield* fs.readFileString(input.file).pipe(Effect.catch(() => Effect.succeed("")))
  }

  for (const rule of candidates) {
    if (!matches(rule, { file: input.file, relativeFile, content })) continue
    const key = debounceKey(rule.name, input.file)
    const now = Date.now()
    const last = state.lastFire.get(key) ?? 0
    if (now - last < rule.debounceMs) {
      log.info("debounced", { rule: rule.name, file: relativeFile, sinceMs: now - last })
      continue
    }
    state.lastFire.set(key, now)
    const matchedLine = findMatchedLine(content, rule.match.contentIncludes)
    const taskID = TaskID.ascending()
    log.info("rule matched", { rule: rule.name, file: relativeFile, taskID })
    yield* bus.publish(Event.TaskSpawned, {
      taskID,
      ruleName: rule.name,
      agent: rule.agent,
      targetFile: input.file,
      speculation: rule.speculation,
    })
    // 任务详情(template / matchedLine)将在 LivingPool 内自行获取(rule + file content)
    void matchedLine
  }
})

export const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const bus = yield* Bus.Service
    const fs = yield* AppFileSystem.Service
    const enabled = yield* Flag.OPENCODE_EXPERIMENTAL_LIVING

    const state = yield* InstanceState.make<State>(
      Effect.fn("LivingWatcher.state")(function* () {
        const initialRules = enabled
          ? yield* LivingLoader.loadAll({ fs }).pipe(Effect.catch(() => Effect.succeed([] as Rule[])))
          : []
        const value: State = {
          rules: initialRules,
          lastFire: new Map(),
        }

        if (enabled && initialRules.length > 0) {
          yield* Effect.forkScoped(
            bus.subscribe(FileWatcher.Event.Updated).pipe(
              Stream.runForEach((evt) =>
                evaluateOne(value, fs, bus, evt.properties).pipe(
                  Effect.catchCause((cause) => {
                    log.warn("evaluate failed", { error: String(cause) })
                    return Effect.void
                  }),
                ),
              ),
            ),
          )
          log.info("living watcher armed", { rules: initialRules.length })
        } else if (enabled) {
          log.info("living enabled but no rules found", {})
        }
        return value
      }),
    )

    return Service.of({
      init: Effect.fn("LivingWatcher.init")(function* () {
        if (!enabled) return
        yield* InstanceState.get(state)
      }),
      rules: Effect.fn("LivingWatcher.rules")(function* () {
        const s = yield* InstanceState.get(state)
        return s.rules
      }),
      getRule: Effect.fn("LivingWatcher.getRule")(function* (name: string) {
        const s = yield* InstanceState.get(state)
        return s.rules.find((r) => r.name === name)
      }),
      evaluate: Effect.fn("LivingWatcher.evaluate")(function* (input) {
        const s = yield* InstanceState.get(state)
        yield* evaluateOne(s, fs, bus, input)
      }),
      reload: Effect.fn("LivingWatcher.reload")(function* () {
        const s = yield* InstanceState.get(state)
        const next = yield* LivingLoader.loadAll({ fs }).pipe(Effect.catch(() => Effect.succeed([] as Rule[])))
        s.rules = next
        s.lastFire.clear()
        log.info("rules reloaded", { count: next.length })
      }),
    })
  }),
)

export const defaultLayer = Layer.suspend(() =>
  layer.pipe(Layer.provide(Bus.layer), Layer.provide(AppFileSystem.defaultLayer)),
)

export * as LivingWatcher from "./watcher"
