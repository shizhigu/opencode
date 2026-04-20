/**
 * Snapshot-based DiffProvider for the GoalDriven harness.
 *
 * v1 isolation strategy: each attempt runs in the host worktree, with
 * Snapshot.track() capturing a fork-point at task start and
 * Snapshot.restore() rolling back between attempts. The winning attempt
 * is committed to a fresh `goal-driven/<short>` branch via git plumbing
 * (apply --cached → write-tree → commit-tree → update-ref) so the host
 * worktree ends up clean on the user's original branch.
 *
 * Why not `git worktree add` per attempt:
 *   - opencode subagents already run in the user's project (path-aware
 *     tools, LSP roots, MCP server config, etc.). Spinning up a fresh
 *     worktree per attempt would invalidate all of those.
 *   - Goal-Driven is sequential (one attempt at a time), so there's no
 *     race between attempts in the shared worktree — the snapshot
 *     restore is enough to make each attempt see a clean slate.
 *   - Real worktree isolation is captured as future work in the spec
 *     (specs/multi-agent/goal-driven.md "Out of scope for v1").
 *
 * The DiffProvider interface is the same one C4 introduced; this file
 * is just one concrete implementation. Future implementations (real
 * worktree, ephemeral container, etc.) can swap in without changing
 * the orchestration loop.
 */

import { Effect, Stream } from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/unstable/process"
import { Instance } from "@/project/instance"
import { Snapshot } from "@/snapshot"
import { Log } from "@/util"
import type { DiffProvider } from "./goal-driven"

const log = Log.create({ service: "multi-agent.diff-provider" })

const ensureTrailingNewline = (s: string) => (s.endsWith("\n") ? s : s + "\n")

/**
 * Returns an Effect that yields a fully-wired DiffProvider. We yield
 * the ChildProcessSpawner inside the factory (rather than asking the
 * caller to pass it) so the DiffProvider's closures get the right
 * Service type without the caller having to know the exact shape.
 */
export const createSnapshotDiffProvider = (snapshot: Snapshot.Interface) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner

    const runGit = (args: string[], opts?: { stdin?: string; cwd?: string }) =>
      Effect.scoped(
        Effect.gen(function* () {
          const proc = ChildProcess.make("git", args, {
            cwd: opts?.cwd ?? Instance.directory,
            extendEnv: true,
            stdin: opts?.stdin !== undefined ? Stream.make(new TextEncoder().encode(opts.stdin)) : "ignore",
          })
          const handle = yield* spawner.spawn(proc)
          const stdoutP = Stream.mkString(Stream.decodeText(handle.stdout))
          const stderrP = Stream.mkString(Stream.decodeText(handle.stderr))
          const [stdout, stderr] = yield* Effect.all([stdoutP, stderrP], { concurrency: 2 })
          const exit = yield* handle.exitCode
          return { exit: exit as number, stdout, stderr }
        }),
      ).pipe(
        Effect.catchCause((cause: unknown) =>
          Effect.succeed({ exit: -1, stdout: "", stderr: String(cause).slice(0, 500) }),
        ),
      )

    const provider: DiffProvider = {
      preflight: () =>
        Effect.gen(function* () {
          // Must be a git repo at all.
          const inside = yield* runGit(["rev-parse", "--is-inside-work-tree"])
          if (inside.exit !== 0 || inside.stdout.trim() !== "true") {
            return {
              ok: false as const,
              reason: [
                `goal_driven requires a git repository, but the current working directory does not appear to be one.`,
                `(cwd: ${Instance.directory})`,
                `Initialize one with \`git init && git commit -m initial\` and try again.`,
              ].join("\n"),
            }
          }
          // Must have a HEAD commit (commitWinner uses HEAD as the parent).
          const head = yield* runGit(["rev-parse", "HEAD"])
          if (head.exit !== 0) {
            return {
              ok: false as const,
              reason: [
                `goal_driven requires at least one commit on HEAD (the winning attempt is committed onto a branch parented at HEAD).`,
                `Make an initial commit and try again.`,
              ].join("\n"),
            }
          }
          // Worktree must be clean. Between attempts goal_driven calls
          // snapshot.restore which can clobber uncommitted work — refusing
          // here is the safest default. v1 design decision; future work
          // (real `git worktree add` per attempt) removes this constraint.
          const status = yield* runGit(["status", "--porcelain"])
          if (status.exit !== 0) {
            return {
              ok: false as const,
              reason: `git status failed: ${status.stderr || status.stdout}`,
            }
          }
          if (status.stdout.trim().length > 0) {
            const sample = status.stdout
              .trim()
              .split("\n")
              .slice(0, 5)
              .map((l) => "  " + l)
              .join("\n")
            return {
              ok: false as const,
              reason: [
                `goal_driven refuses to run on a dirty worktree because each failed attempt is rolled back via snapshot.restore — uncommitted work could be lost.`,
                ``,
                `Uncommitted changes detected:`,
                sample,
                ``,
                `Commit, stash, or discard these changes, then re-run goal_driven.`,
                `(This restriction will lift when worktree-per-attempt isolation lands — see specs/multi-agent/goal-driven.md.)`,
              ].join("\n"),
            }
          }
          return { ok: true as const }
        }),
      start: () =>
        snapshot.track().pipe(
          Effect.map((token) => token ?? ""),
          Effect.catchCause(() => Effect.succeed("")),
        ),
      diff: (forkPoint) =>
        forkPoint
          ? snapshot.diff(forkPoint).pipe(Effect.catchCause(() => Effect.succeed("")))
          : Effect.succeed(""),
      reset: (forkPoint) =>
        forkPoint
          ? snapshot.restore(forkPoint).pipe(Effect.catchCause(() => Effect.void))
          : Effect.void,
      commitWinner: ({ diff, branch, message }) =>
        Effect.gen(function* () {
          // Same plumbing as LivingSuggestions.commitToBranch:
          //  1. capture HEAD
          //  2. ensure target branch doesn't already exist
          //  3. apply --cached  → into index, worktree untouched
          //  4. write-tree      → tree sha
          //  5. commit-tree     → commit sha
          //  6. update-ref      → branch points at the new commit
          //  7. reset --mixed HEAD → wipe staged change, worktree clean
          const head = yield* runGit(["rev-parse", "HEAD"])
          if (head.exit !== 0) return { ok: false as const, error: head.stderr || "no HEAD" }
          const headSha = head.stdout.trim()

          const branchCheck = yield* runGit(["rev-parse", "--verify", `refs/heads/${branch}`])
          if (branchCheck.exit === 0) {
            return { ok: false as const, error: `branch ${branch} already exists` }
          }

          const applyCached = yield* runGit(["apply", "--cached", "--whitespace=nowarn", "-"], {
            stdin: ensureTrailingNewline(diff),
          })
          if (applyCached.exit !== 0)
            return { ok: false as const, error: applyCached.stderr || "git apply --cached failed" }

          const writeTree = yield* runGit(["write-tree"])
          if (writeTree.exit !== 0) {
            yield* runGit(["reset", "--mixed", "HEAD"])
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

          yield* runGit(["reset", "--mixed", "HEAD"])
          log.info("committed winner to branch", { branch, commit: commitSha })
          return { ok: true as const, commit: commitSha }
        }),
    }
    return provider
  })
