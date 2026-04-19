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

export interface AcceptResult {
  applied: boolean
  /** 当 commitToBranch 选项打开时,这是新建的 branch 名(`living/<rule>-<short-id>`) */
  branch?: string
  /** 当 commitToBranch 时,这是这次 commit 的 sha */
  commit?: string
  error?: string
}

export interface AcceptOptions {
  feedback?: string
  /**
   * 把 diff commit 到一个新 git branch(默认 false)。
   * - 创建分支 `living/<rule>-<short-id>`(基于当前 HEAD)
   * - 在该分支上 commit diff
   * - 当前 worktree 切回原 HEAD,**不污染用户工作目录**
   *
   * 用法:用户随后 `git cherry-pick <commit>` 或 `git merge living/...` 来合并。
   */
  commitToBranch?: boolean
  /** 自定义 branch 前缀(默认 "living/")。 */
  branchPrefix?: string
  /** 自定义 commit message(默认根据 rule + verifier 自动生成)。 */
  commitMessage?: string
}

export interface Interface {
  readonly init: () => Effect.Effect<void>
  readonly list: () => Effect.Effect<PendingSuggestion[]>
  readonly get: (id: SuggestionID) => Effect.Effect<PendingSuggestion | undefined>
  readonly accept: (id: SuggestionID, opts?: AcceptOptions) => Effect.Effect<AcceptResult>
  readonly reject: (id: SuggestionID, feedback?: string) => Effect.Effect<{ removed: boolean }>
  readonly clear: () => Effect.Effect<void>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/LivingSuggestions") {}

export const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const bus = yield* Bus.Service
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner

    const runGit = Effect.fn("LivingSuggestions.runGit")(function* (
      args: string[],
      opts?: { stdin?: string; cwd?: string },
    ) {
      const proc = ChildProcess.make("git", args, {
        cwd: opts?.cwd ?? Instance.directory,
        extendEnv: true,
        stdin: opts?.stdin !== undefined ? Stream.make(new TextEncoder().encode(opts.stdin)) : "ignore",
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

    /**
     * git apply 严格要求每行(包括最后一行)都以 \n 结尾。
     * Snapshot.diff 偶尔会返回没有 trailing newline 的 patch(尤其是源文件本身没有)。
     * 强制补一个 \n。
     */
    const ensureTrailingNewline = (s: string) => (s.endsWith("\n") ? s : s + "\n")

    const applyDiff = Effect.fn("LivingSuggestions.applyDiff")(function* (diff: string, cwd?: string) {
      return yield* runGit(["apply", "--whitespace=nowarn", "-"], { stdin: ensureTrailingNewline(diff), cwd })
    })

    /**
     * 把 diff 提交到新 branch:
     *   1. 拿当前 HEAD sha
     *   2. git checkout -B <branch> HEAD  → 不动 worktree
     *   3. git apply --cached <diff>  → 入 index 但不动 worktree
     *   4. git commit -m <msg>  → 在 branch 上有 commit
     *   5. git checkout <originalHead>  → worktree 回到原状态
     *
     * 这样用户工作目录从头到尾不被动过,branch 上独立有这个 commit 可供 cherry-pick / merge。
     */
    const commitToBranch = Effect.fn("LivingSuggestions.commitToBranch")(function* (
      diff: string,
      branch: string,
      message: string,
    ) {
      const head = yield* runGit(["rev-parse", "HEAD"])
      if (head.exit !== 0) return { ok: false as const, error: head.stderr || "no HEAD" }
      const headSha = head.stdout.trim()

      // 检查 branch 是否已存在
      const branchCheck = yield* runGit(["rev-parse", "--verify", `refs/heads/${branch}`])
      if (branchCheck.exit === 0) {
        return { ok: false as const, error: `branch ${branch} already exists` }
      }

      // 用 plumbing 命令实现"在 detached state 下创建 commit 然后绑到新 branch":
      //   1. git apply --cached  把 diff 入 index
      //   2. git write-tree → tree sha
      //   3. git commit-tree -p HEAD -m <msg> tree → commit sha
      //   4. git update-ref refs/heads/<branch> commit
      //   5. git reset --mixed HEAD  把 index 还原(worktree 没动过)
      const applyCached = yield* runGit(["apply", "--cached", "--whitespace=nowarn", "-"], {
        stdin: ensureTrailingNewline(diff),
      })
      if (applyCached.exit !== 0)
        return { ok: false as const, error: applyCached.stderr || "git apply --cached failed" }

      const writeTree = yield* runGit(["write-tree"])
      if (writeTree.exit !== 0) {
        yield* runGit(["reset", "--mixed", "HEAD"]) // best-effort cleanup
        return { ok: false as const, error: writeTree.stderr || "write-tree failed" }
      }
      const treeSha = writeTree.stdout.trim()

      const commitTree = yield* runGit(["commit-tree", treeSha, "-p", headSha, "-m", message])
      if (commitTree.exit !== 0) {
        yield* runGit(["reset", "--mixed", "HEAD"])
        return { ok: false as const, error: commitTree.stderr || "commit-tree failed" }
      }
      const commitSha = commitTree.stdout.trim()

      const updateRef = yield* runGit(["update-ref", `refs/heads/${branch}`, commitSha])
      if (updateRef.exit !== 0) {
        yield* runGit(["reset", "--mixed", "HEAD"])
        return { ok: false as const, error: updateRef.stderr || "update-ref failed" }
      }

      // worktree 回到原 HEAD(index 也复位)
      yield* runGit(["reset", "--mixed", "HEAD"])

      return { ok: true as const, commit: commitSha, branch }
    })

    const slugify = (s: string) =>
      s
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-|-$/g, "")
        .slice(0, 32)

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
      accept: Effect.fn("LivingSuggestions.accept")(function* (id, opts) {
        const s = yield* InstanceState.get(state)
        const sug = s.pending.get(id)
        if (!sug) return { applied: false, error: "suggestion not found" } satisfies AcceptResult

        if (opts?.commitToBranch) {
          const prefix = opts.branchPrefix ?? "living/"
          const shortID = (id as string).split("_").pop()?.slice(0, 8) ?? "x"
          const taskShort = (sug.taskID as string).split("_").pop()?.slice(0, 6) ?? "t"
          const branch = `${prefix}${slugify(taskShort)}-${slugify(shortID)}`
          const message =
            opts.commitMessage ??
            [
              `living: speculative suggestion ${shortID}`,
              ``,
              `Source task: ${sug.taskID as string}`,
              `Source branch: ${sug.branchID as string}`,
              `Verifiers: ${sug.verifiers.map((v) => `${v.name}=${v.pass ? "pass" : "fail"}`).join(", ") || "none"}`,
            ].join("\n")
          const result = yield* commitToBranch(sug.diff, branch, message)
          if (!result.ok) return { applied: false, error: result.error } satisfies AcceptResult
          s.pending.delete(id)
          yield* bus.publish(Event.SuggestionResponded, {
            suggestionID: id,
            reply: "accepted" as const,
            feedback: opts?.feedback,
          })
          log.info("suggestion committed to branch", { id, branch: result.branch, commit: result.commit })
          return { applied: true, branch: result.branch, commit: result.commit } satisfies AcceptResult
        }

        const result = yield* applyDiff(sug.diff)
        if (result.exit !== 0) {
          log.warn("git apply failed", { id, exit: result.exit, stderr: result.stderr })
          return { applied: false, error: result.stderr || `git apply exit ${result.exit}` } satisfies AcceptResult
        }
        s.pending.delete(id)
        yield* bus.publish(Event.SuggestionResponded, {
          suggestionID: id,
          reply: "accepted" as const,
          feedback: opts?.feedback,
        })
        log.info("suggestion accepted + applied", { id })
        return { applied: true } satisfies AcceptResult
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

export const defaultLayer = Layer.suspend(() =>
  layer.pipe(Layer.provide(Bus.layer), Layer.provide(CrossSpawnSpawner.defaultLayer)),
)

export * as LivingSuggestions from "./suggestions"
