/**
 * LivingSpec:speculative N-branch executor。
 *
 * 流程(任务接到 → suggestion 出炉):
 *   1. 从 LivingWatcher 拿到 Rule(用 ruleName 反查)
 *   2. 读 targetFile 内容,找 matchedLine,渲染 task prompt 模板
 *   3. snap.track() 拿 forkPoint(回滚锚点)
 *   4. for i in 0..speculation:
 *        a. emit BranchStarted
 *        b. 创建 child session(parentID=null,标记 source=living)
 *        c. SessionPrompt.prompt(...)  ← 真正驱动 LLM 改代码
 *        d. snap.track() 拿 branchPoint
 *        e. snap.diff(forkPoint → branchPoint) 拿 unified diff
 *        f. LivingVerifier.run(presets) 跑 typecheck/lint/test
 *        g. emit BranchCompleted with diff + verifier scores
 *        h. snap.restore(forkPoint)  reset for next branch
 *   5. LivingArbiter.arbitrate 选 winner
 *   6. emit SuggestionReady (winner.diff) 或 TaskFinished(failed) 如果全部 fail
 *
 * 测试 hook:LivingPool.setRunner 接 placeholder fn 即可单测调度本身,无需真 LLM。
 */

import { Context, Effect, Layer } from "effect"
import { AppFileSystem } from "@opencode-ai/shared/filesystem"
import { Bus } from "@/bus"
import { InstanceState } from "@/effect"
import { Log } from "@/util"
import { Session } from "@/session"
import { SessionPrompt } from "@/session/prompt"
import { Snapshot } from "@/snapshot"
import { MessageID } from "@/session/schema"
import { Event } from "./event"
import { LivingPool, type QueuedTask } from "./pool"
import { LivingVerifier, type VerifierSpec } from "./verifier"
import { LivingWatcher } from "./watcher"
import { arbitrate, type BranchScore } from "./arbiter"
import { findMatchedLine, render, type Rule } from "./rule"
import { TaskID, BranchID, SuggestionID } from "./schema"

const log = Log.create({ service: "living.spec" })

export interface Interface {
  readonly init: () => Effect.Effect<void>
  /** 直接跑一条 task(测试/CLI 用)。生产走 LivingPool 自动派发。 */
  readonly run: (task: QueuedTask) => Effect.Effect<void>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/LivingSpec") {}

/** 默认 verifier preset:typecheck → test。可在 .opencode/living/<rule>.md 的 frontmatter `verifiers` 字段覆盖。 */
function defaultVerifiers(cwd: string): VerifierSpec[] {
  return [
    {
      name: "typecheck",
      command: ["bun", "run", "typecheck"],
      cwd,
      timeoutMs: 90_000,
    },
    {
      name: "test",
      command: ["bun", "test", "--bail"],
      cwd,
      timeoutMs: 120_000,
    },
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
  // required = verifiers explicitly marked required, OR if none marked, all of them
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
  | SessionPrompt.Service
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
    const sessionPrompt = yield* SessionPrompt.Service
    const snap = yield* Snapshot.Service
    const fsys: AppFileSystem.Interface = yield* AppFileSystem.Service

    /** 跑单条 branch:开 child session、发 prompt、收 diff、跑 verifier。返回 BranchScore。 */
    const runBranch = Effect.fn("LivingSpec.runBranch")(function* (input: {
      task: QueuedTask
      rule: Rule
      branchID: BranchID
      index: number
      taskPrompt: string
      forkPoint: string | undefined
    }) {
      const taskID = TaskID.make(input.task.taskID)
      yield* bus.publish(Event.BranchStarted, {
        taskID,
        branchID: input.branchID,
        index: input.index,
      })

      // 1. 创建 child session — Living 是后台模式,所有权限自动 allow(没有 UI 等用户应答)。
      // 这意味着 user 必须信任他们配的 rule + agent。安全模型上等价于"用户主动跑 living 命令"。
      const child = yield* sessions
        .create({
          title: `[living] ${input.rule.name} #${input.index + 1}`,
          permission: [{ permission: "*", pattern: "*", action: "allow" as const }],
        })
        .pipe(Effect.orDie)
      log.info("created branch session", { taskID, branchID: input.branchID, sessionID: child.id })

      // 2. 发 prompt 让 LLM 改代码
      const model = input.rule.model
        ? (() => {
            const [providerID, ...rest] = input.rule.model!.split("/")
            return { providerID: providerID as never, modelID: rest.join("/") as never }
          })()
        : undefined
      const promptResult = yield* sessionPrompt
        .prompt({
          sessionID: child.id,
          messageID: MessageID.ascending(),
          agent: input.rule.agent,
          model,
          parts: [{ type: "text" as const, text: input.taskPrompt }],
        })
        .pipe(
          Effect.timeout(`${input.rule.timeoutMs} millis`),
          Effect.catch((cause) => {
            log.warn("branch prompt failed", { taskID, branchID: input.branchID, cause: String(cause) })
            return Effect.succeed(undefined)
          }),
        )

      const completedAt = Date.now()
      if (!promptResult) {
        const score: BranchScore = {
          branchID: input.branchID,
          status: "failed",
          completedAt,
          verifiers: [],
        }
        yield* bus.publish(Event.BranchCompleted, {
          taskID,
          branchID: input.branchID,
          status: "failed" as const,
          verifiers: [],
          errorMessage: "LLM prompt failed or timed out",
        })
        return score
      }

      // 3. 拿 branch 当前状态的 diff(相对于 forkPoint)。
      // 注意:snap.diff(hash) = git diff --cached <hash>,所以要和 forkPoint 比才看得到 LLM 的改动。
      // 跟 branchPoint 比是空 diff(当前状态 vs 自己)。
      const diff = input.forkPoint
        ? yield* snap.diff(input.forkPoint).pipe(Effect.catch(() => Effect.succeed("")))
        : ""

      if (!diff || diff.trim().length === 0) {
        // LLM 没改任何文件 → 算 failed(没 suggestion 价值)
        const score: BranchScore = {
          branchID: input.branchID,
          status: "failed",
          completedAt,
          verifiers: [],
        }
        yield* bus.publish(Event.BranchCompleted, {
          taskID,
          branchID: input.branchID,
          status: "failed" as const,
          verifiers: [],
          errorMessage: "branch produced no file changes",
        })
        return score
      }

      // 4. 跑 verifier
      const { specs } = verifiersFor(input.rule, process.cwd())
      const verifiers = yield* verifier.run(specs)
      void fsys

      const allPass = verifiers.length > 0 && verifiers.every((v) => v.pass)
      const score: BranchScore = {
        branchID: input.branchID,
        status: allPass ? "completed" : "failed",
        completedAt,
        verifiers,
      }

      yield* bus.publish(Event.BranchCompleted, {
        taskID,
        branchID: input.branchID,
        status: score.status,
        diff,
        verifiers,
        errorMessage: allPass ? undefined : `${verifiers.filter((v) => !v.pass).length} verifier(s) failed`,
      })

      return { score, diff }
    })

    const runImpl = Effect.fn("LivingSpec.run")(function* (task: QueuedTask) {
      const taskID = TaskID.make(task.taskID)
      log.info("speculative run start", { task })

      // 1. 反查 rule
      const rule = yield* watcher.getRule(task.ruleName)
      if (!rule) {
        log.warn("rule not found", { ruleName: task.ruleName })
        yield* bus.publish(Event.TaskFinished, {
          taskID,
          status: "failed" as const,
          reason: `rule "${task.ruleName}" not found`,
        })
        return
      }

      // 2. 读 target 文件、找 matched line
      const content = yield* fsys.readFileString(task.targetFile).pipe(Effect.catch(() => Effect.succeed("")))
      const matchedLine = findMatchedLine(content, rule.match.contentIncludes)
      const taskPrompt = render(rule, { file: task.targetFile, matchedLine })

      // 3. fork point snapshot
      const forkPoint = yield* snap.track().pipe(Effect.catch(() => Effect.succeed(undefined)))
      log.info("fork point", { taskID, forkPoint })

      // 4. 跑 N 条 branch(MVP 串行;并行需独立 worktree)
      const results: { score: BranchScore; diff?: string }[] = []
      for (let i = 0; i < task.speculation; i++) {
        const branchID = BranchID.ascending()
        const result = yield* runBranch({
          task,
          rule,
          branchID,
          index: i,
          taskPrompt,
          forkPoint,
        })
        const normalized = "diff" in result ? result : { score: result, diff: undefined as string | undefined }
        results.push(normalized)

        // 还原 worktree 给下一条 branch 干净起点
        if (forkPoint && i < task.speculation - 1) {
          yield* snap.restore(forkPoint).pipe(Effect.catch(() => Effect.void))
        }
      }

      // 5. arbitrate(rule.verifiers 决定 required;默认 typecheck+test)
      const { required } = verifiersFor(rule, process.cwd())
      const arbitration = arbitrate(
        results.map((r) => r.score),
        { requiredVerifiers: required },
      )

      if (!arbitration.winner) {
        log.info("no winning branch", { taskID, total: results.length, rejected: arbitration.rejected.length })
        yield* bus.publish(Event.TaskFinished, {
          taskID,
          status: "failed" as const,
          reason: `0/${results.length} branches passed verification`,
        })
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

      // 6. emit SuggestionReady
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

      // 还原到 forkPoint —— 用户决定 accept 后才把 winner 的 diff 应用到 worktree。
      // (W4 接 SuggestionResponded 处理 accept/reject)
      if (forkPoint) {
        yield* snap.restore(forkPoint).pipe(Effect.catch(() => Effect.void))
      }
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
      run: runImpl,
    })
  }),
)

// 重要:LivingSpec 现在依赖 Session/SessionPrompt/Snapshot 等重型 Service。
// defaultLayer 用 Layer.suspend 延迟构造,把所有依赖在被使用时再装(避免循环依赖死锁)。
export const defaultLayer = Layer.suspend(() =>
  layer.pipe(
    Layer.provide(Bus.layer),
    Layer.provide(LivingPool.defaultLayer),
    Layer.provide(LivingVerifier.defaultLayer),
    Layer.provide(LivingWatcher.defaultLayer),
    Layer.provide(Session.defaultLayer),
    Layer.provide(SessionPrompt.defaultLayer),
    Layer.provide(Snapshot.defaultLayer),
    Layer.provide(AppFileSystem.defaultLayer),
  ),
)

export * as LivingSpec from "./spec"
