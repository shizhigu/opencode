/**
 * LivingSpec:speculative N-branch executor。
 *
 * 暴露 2 种 entrypoint:
 *
 *   1. `run(task)`        — 走 LivingPool 的 rule-driven 路径(后台 watcher 触发用)
 *   2. `speculate(input)` — tool/agent 直接调用,inline 参数,同步返回 winner diff
 *
 * 内部都共用 runBranch 跑单条 speculation。
 */

import { Context, Effect, Layer } from "effect"
import { AppFileSystem } from "@opencode-ai/shared/filesystem"
import { Bus } from "@/bus"
import { InstanceState } from "@/effect"
import { Log } from "@/util"
import { Session } from "@/session"
import type { SessionPrompt } from "@/session/prompt"
import { Snapshot } from "@/snapshot"
import { MessageID } from "@/session/schema"
import { Event, type VerifierResult } from "./event"
import { LivingPool, type QueuedTask } from "./pool"
import { LivingVerifier, type VerifierSpec } from "./verifier"
import { LivingWatcher } from "./watcher"
import { arbitrate, type BranchScore } from "./arbiter"
import { findMatchedLine, render, type Rule } from "./rule"
import { TaskID, BranchID, SuggestionID } from "./schema"

const log = Log.create({ service: "living.spec" })

/**
 * Tool/Agent-friendly speculate input。**没有 rule、没有 pool**——直接告诉系统:
 *   "拿这段任务、找 N 个 LLM session 各自试一次、跑这些 verifier、把胜出的 diff 返回给我"。
 */
export interface SpeculateInput {
  /** 给 LLM 的任务描述(自然语言) */
  task: string
  /** 相关的文件路径(给 LLM 当 context 用)。可选。 */
  files?: string[]
  /** speculation 数(1..8),默认 2 */
  n?: number
  /** 跑哪个 agent(默认 "build") */
  agent?: string
  /** 模型 override,格式 "providerID/modelID";默认走 agent / session 当前模型 */
  model?: string
  /** 单 branch 总超时 ms(默认 180000) */
  timeoutMs?: number
  /** 自定义 verifier;不传走默认 typecheck+test */
  verifiers?: VerifierSpec[]
  /** required verifier names(不传 = 所有 verifier 都 required) */
  requiredVerifiers?: string[]
}

export interface SpeculateResult {
  /** 唯一 ID,后续 accept/reject 用 */
  suggestionID: SuggestionID
  /** 胜出 branch ID */
  branchID: BranchID
  /** unified diff 文本 */
  diff: string
  /** 各 verifier 的结果 */
  verifiers: VerifierResult[]
  /** 跑了几条 branch */
  totalBranches: number
  /** 通过 verifier 的 branch 数 */
  passedBranches: number
  /** 给 LLM/UI 的人类可读 summary */
  summary: string
}

export type SpeculateError =
  | { type: "no_winner"; reason: string; totalBranches: number }
  | { type: "no_changes"; reason: string }
  | { type: "snapshot_failed"; reason: string }

/**
 * 真实跑 LLM prompt 的函数。由 SessionPrompt.layer 在装配时通过 setPromptRunner 注入。
 * 用 late-binding 避免 LivingSpec → SessionPrompt → ToolRegistry → LivingSpec 的 layer 级循环。
 */
export type PromptRunner = (input: SessionPrompt.PromptInput) => Effect.Effect<unknown>

export interface Interface {
  readonly init: () => Effect.Effect<void>
  /** SessionPrompt.layer 启动后回调,装上真实的 prompt runner。 */
  readonly setPromptRunner: (fn: PromptRunner) => Effect.Effect<void>
  /** 直接跑一条 task(rule-driven,LivingPool 调度)。 */
  readonly run: (task: QueuedTask) => Effect.Effect<void>
  /**
   * Tool-friendly speculate。同步跑 N branch,返回胜出 diff 或 error。
   * 也会发 Bus event(SuggestionReady),让 TUI sidebar / suggestions store 接到。
   */
  readonly speculate: (input: SpeculateInput) => Effect.Effect<
    { ok: true; result: SpeculateResult } | { ok: false; error: SpeculateError }
  >
}

export class Service extends Context.Service<Service, Interface>()("@opencode/LivingSpec") {}

/** 默认 verifier preset:typecheck → test。 */
function defaultVerifiers(cwd: string): VerifierSpec[] {
  return [
    { name: "typecheck", command: ["bun", "run", "typecheck"], cwd, timeoutMs: 90_000 },
    { name: "test", command: ["bun", "test", "--bail"], cwd, timeoutMs: 120_000 },
  ]
}

function verifiersFor(rule: Rule, cwd: string): { specs: VerifierSpec[]; required: string[] } {
  if (!rule.verifiers || rule.verifiers.length === 0) {
    const specs = defaultVerifiers(cwd)
    return { specs, required: specs.map((s) => s.name) }
  }
  const specs = rule.verifiers.map((v) => ({
    name: v.name,
    command: v.command,
    cwd: v.cwd ?? cwd,
    timeoutMs: v.timeoutMs,
  }))
  const explicit = rule.verifiers.filter((v) => v.required).map((v) => v.name)
  const required = explicit.length > 0 ? explicit : specs.map((s) => s.name)
  return { specs, required }
}

export const layer: Layer.Layer<
  Service,
  never,
  | Bus.Service
  | LivingPool.Service
  | LivingVerifier.Service
  | LivingWatcher.Service
  | Session.Service
  | Snapshot.Service
  | AppFileSystem.Service
> = Layer.effect(
  Service,
  Effect.gen(function* () {
    const bus = yield* Bus.Service
    const pool = yield* LivingPool.Service
    const verifier = yield* LivingVerifier.Service
    const watcher = yield* LivingWatcher.Service
    const sessions = yield* Session.Service
    const snap = yield* Snapshot.Service

    /**
     * 真实 prompt runner。SessionPrompt.layer 启动后会通过 setPromptRunner 把它替换掉。
     * 在装上之前调任何 speculate/run 都会走这个 placeholder,直接 fail-fast。
     */
    let promptRunner: PromptRunner = () =>
      Effect.die(new Error("LivingSpec: no prompt runner attached. SessionPrompt.layer should call setPromptRunner."))
    const fsys: AppFileSystem.Interface = yield* AppFileSystem.Service

    /**
     * 跑单条 branch:开 child session、发 prompt、收 diff、跑 verifier。
     * 参数全 inline,既支持 rule-driven 也支持 tool-driven。
     */
    const runBranch = Effect.fn("LivingSpec.runBranch")(function* (input: {
      taskID: TaskID
      branchID: BranchID
      index: number
      title: string
      agent: string
      model?: string
      taskPrompt: string
      timeoutMs: number
      verifierSpecs: VerifierSpec[]
      forkPoint: string | undefined
    }) {
      yield* bus.publish(Event.BranchStarted, {
        taskID: input.taskID,
        branchID: input.branchID,
        index: input.index,
      })

      const child = yield* sessions
        .create({
          title: input.title,
          permission: [{ permission: "*", pattern: "*", action: "allow" as const }],
        })
        .pipe(Effect.orDie)
      log.info("created branch session", { taskID: input.taskID, branchID: input.branchID, sessionID: child.id })

      const model = input.model
        ? (() => {
            const [providerID, ...rest] = input.model!.split("/")
            return { providerID: providerID as never, modelID: rest.join("/") as never }
          })()
        : undefined

      const promptResult = yield* promptRunner({
        sessionID: child.id,
        messageID: MessageID.ascending(),
        agent: input.agent,
        model,
        parts: [{ type: "text" as const, text: input.taskPrompt }],
      }).pipe(
          Effect.timeout(`${input.timeoutMs} millis`),
          Effect.catch((cause) => {
            log.warn("branch prompt failed", { taskID: input.taskID, branchID: input.branchID, cause: String(cause) })
            return Effect.succeed(undefined)
          }),
        )

      const completedAt = Date.now()
      if (!promptResult) {
        const score: BranchScore = { branchID: input.branchID, status: "failed", completedAt, verifiers: [] }
        yield* bus.publish(Event.BranchCompleted, {
          taskID: input.taskID,
          branchID: input.branchID,
          status: "failed" as const,
          verifiers: [],
          errorMessage: "LLM prompt failed or timed out",
        })
        return { score, diff: undefined as string | undefined }
      }

      const diff = input.forkPoint
        ? yield* snap.diff(input.forkPoint).pipe(Effect.catch(() => Effect.succeed("")))
        : ""

      if (!diff || diff.trim().length === 0) {
        const score: BranchScore = { branchID: input.branchID, status: "failed", completedAt, verifiers: [] }
        yield* bus.publish(Event.BranchCompleted, {
          taskID: input.taskID,
          branchID: input.branchID,
          status: "failed" as const,
          verifiers: [],
          errorMessage: "branch produced no file changes",
        })
        return { score, diff: undefined }
      }

      const verifiers = yield* verifier.run(input.verifierSpecs)
      void fsys

      // 没配 verifier 就直接放行(diff 已经存在);配了就要全 pass。
      const allPass = input.verifierSpecs.length === 0 || verifiers.every((v) => v.pass)
      const score: BranchScore = {
        branchID: input.branchID,
        status: allPass ? "completed" : "failed",
        completedAt,
        verifiers,
      }

      yield* bus.publish(Event.BranchCompleted, {
        taskID: input.taskID,
        branchID: input.branchID,
        status: score.status,
        diff,
        verifiers,
        errorMessage: allPass ? undefined : `${verifiers.filter((v) => !v.pass).length} verifier(s) failed`,
      })

      return { score, diff }
    })

    /** 内部 helper:跑 N 条 branch,返回结果,负责 fork-point 隔离。 */
    const runBranches = Effect.fn("LivingSpec.runBranches")(function* (input: {
      taskID: TaskID
      n: number
      titlePrefix: string
      agent: string
      model?: string
      taskPrompt: string
      timeoutMs: number
      verifierSpecs: VerifierSpec[]
      forkPoint: string | undefined
    }) {
      const results: { score: BranchScore; diff?: string }[] = []
      for (let i = 0; i < input.n; i++) {
        const branchID = BranchID.ascending()
        const result = yield* runBranch({
          taskID: input.taskID,
          branchID,
          index: i,
          title: `${input.titlePrefix} #${i + 1}`,
          agent: input.agent,
          model: input.model,
          taskPrompt: input.taskPrompt,
          timeoutMs: input.timeoutMs,
          verifierSpecs: input.verifierSpecs,
          forkPoint: input.forkPoint,
        })
        results.push(result)
        if (input.forkPoint && i < input.n - 1) {
          yield* snap.restore(input.forkPoint).pipe(Effect.catch(() => Effect.void))
        }
      }
      return results
    })

    // ─────────── tool-friendly entry ───────────
    const speculateImpl = Effect.fn("LivingSpec.speculate")(function* (input: SpeculateInput) {
      const taskID = TaskID.ascending()
      const n = Math.max(1, Math.min(8, input.n ?? 2))
      const agent = input.agent ?? "build"
      const timeoutMs = input.timeoutMs ?? 180_000
      const verifierSpecs = input.verifiers ?? defaultVerifiers(process.cwd())
      const required = input.requiredVerifiers ?? verifierSpecs.map((s) => s.name)

      // task prompt = 用户给的 task + 文件 hint
      const filesBlock = input.files && input.files.length > 0 ? `\n\nRelevant files:\n${input.files.map((f) => `- ${f}`).join("\n")}` : ""
      const taskPrompt =
        `${input.task}${filesBlock}\n\n` +
        `When you are done editing, stop. The system will verify your edits and compare against parallel attempts.`

      log.info("speculate start", { taskID, n, agent, files: input.files?.length ?? 0 })

      yield* bus.publish(Event.TaskSpawned, {
        taskID,
        ruleName: ("inline" as never),
        agent,
        targetFile: input.files?.[0] ?? "",
        speculation: n,
      })

      const forkPoint = yield* snap.track().pipe(Effect.catch(() => Effect.succeed(undefined)))
      if (!forkPoint) {
        log.warn("snap.track returned undefined; speculation cannot isolate branches")
      }

      const results = yield* runBranches({
        taskID,
        n,
        titlePrefix: `[speculate] ${input.task.slice(0, 40)}`,
        agent,
        model: input.model,
        taskPrompt,
        timeoutMs,
        verifierSpecs,
        forkPoint,
      })

      const passed = results.filter((r) => r.score.status === "completed").length
      const arbitration = arbitrate(
        results.map((r) => r.score),
        { requiredVerifiers: required },
      )

      // 还原 worktree 给 user 干净状态(suggestion 只在 store 内,需 accept 才落地)
      if (forkPoint) yield* snap.restore(forkPoint).pipe(Effect.catch(() => Effect.void))

      if (!arbitration.winner) {
        yield* bus.publish(Event.TaskFinished, {
          taskID,
          status: "failed" as const,
          reason: `0/${results.length} branches passed verification`,
        })
        return {
          ok: false as const,
          error: {
            type: "no_winner" as const,
            reason: `0 of ${results.length} branches passed all required verifiers`,
            totalBranches: results.length,
          },
        }
      }

      const winner = results.find((r) => r.score.branchID === arbitration.winner!.branchID)
      if (!winner?.diff) {
        yield* bus.publish(Event.TaskFinished, {
          taskID,
          status: "failed" as const,
          reason: "winner missing diff",
        })
        return { ok: false as const, error: { type: "no_changes" as const, reason: "winner branch produced no diff" } }
      }

      const suggestionID = SuggestionID.ascending()
      yield* bus.publish(Event.SuggestionReady, {
        taskID,
        suggestionID,
        branchID: arbitration.winner.branchID,
        diff: winner.diff,
        verifiers: arbitration.winner.verifiers,
      })
      yield* bus.publish(Event.TaskFinished, {
        taskID,
        status: "completed" as const,
        winningBranchID: arbitration.winner.branchID,
      })

      const verifierLine = arbitration.winner.verifiers
        .map((v) => `${v.name}=${v.pass ? "pass" : "fail"}${v.metric !== undefined ? `(${v.metric})` : ""}`)
        .join(", ")
      const summary = `Tried ${results.length} approach(es), ${passed} passed verification. Winner: ${arbitration.winner.branchID as string}. Verifiers: ${verifierLine || "none"}. Diff: ${winner.diff.split("\n").length} lines.`

      return {
        ok: true as const,
        result: {
          suggestionID,
          branchID: arbitration.winner.branchID,
          diff: winner.diff,
          verifiers: arbitration.winner.verifiers,
          totalBranches: results.length,
          passedBranches: passed,
          summary,
        },
      }
    })

    // ─────────── rule-driven entry (legacy / watcher) ───────────
    const runImpl = Effect.fn("LivingSpec.run")(function* (task: QueuedTask) {
      const taskID = TaskID.make(task.taskID)
      log.info("speculative run start (rule-driven)", { task })

      const rule = yield* watcher.getRule(task.ruleName)
      if (!rule) {
        yield* bus.publish(Event.TaskFinished, {
          taskID,
          status: "failed" as const,
          reason: `rule "${task.ruleName}" not found`,
        })
        return
      }

      const content = yield* fsys.readFileString(task.targetFile).pipe(Effect.catch(() => Effect.succeed("")))
      const matchedLine = findMatchedLine(content, rule.match.contentIncludes)
      const taskPrompt = render(rule, { file: task.targetFile, matchedLine })

      const forkPoint = yield* snap.track().pipe(Effect.catch(() => Effect.succeed(undefined)))
      const { specs, required } = verifiersFor(rule, process.cwd())

      const results = yield* runBranches({
        taskID,
        n: task.speculation,
        titlePrefix: `[living] ${rule.name}`,
        agent: rule.agent,
        model: rule.model,
        taskPrompt,
        timeoutMs: rule.timeoutMs,
        verifierSpecs: specs,
        forkPoint,
      })

      const arbitration = arbitrate(
        results.map((r) => r.score),
        { requiredVerifiers: required },
      )

      if (!arbitration.winner) {
        yield* bus.publish(Event.TaskFinished, {
          taskID,
          status: "failed" as const,
          reason: `0/${results.length} branches passed verification`,
        })
        if (forkPoint) yield* snap.restore(forkPoint).pipe(Effect.catch(() => Effect.void))
        return
      }

      const winner = results.find((r) => r.score.branchID === arbitration.winner!.branchID)
      if (!winner?.diff) {
        yield* bus.publish(Event.TaskFinished, {
          taskID,
          status: "failed" as const,
          reason: "winner missing diff",
        })
        return
      }

      const suggestionID = SuggestionID.ascending()
      yield* bus.publish(Event.SuggestionReady, {
        taskID,
        suggestionID,
        branchID: arbitration.winner.branchID,
        diff: winner.diff,
        verifiers: arbitration.winner.verifiers,
      })
      yield* bus.publish(Event.TaskFinished, {
        taskID,
        status: "completed" as const,
        winningBranchID: arbitration.winner.branchID,
      })

      if (forkPoint) yield* snap.restore(forkPoint).pipe(Effect.catch(() => Effect.void))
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
        yield* pool.init()
      }),
      setPromptRunner: (fn) =>
        Effect.sync(() => {
          promptRunner = fn
          log.info("prompt runner attached")
        }),
      run: runImpl,
      speculate: speculateImpl,
    })
  }),
)

export const defaultLayer = Layer.suspend(() =>
  layer.pipe(
    Layer.provide(Bus.layer),
    Layer.provide(LivingPool.defaultLayer),
    Layer.provide(LivingVerifier.defaultLayer),
    Layer.provide(LivingWatcher.defaultLayer),
    Layer.provide(Session.defaultLayer),
    Layer.provide(Snapshot.defaultLayer),
    Layer.provide(AppFileSystem.defaultLayer),
  ),
)

export * as LivingSpec from "./spec"
