/**
 * C5 acceptance test: snapshot-based DiffProvider with real git ops.
 *
 * Provisions a tmp git repo, then exercises the provider end-to-end:
 *
 *   - start() captures a fork token
 *   - editing a tracked file produces a non-empty diff() vs that token
 *   - reset() returns the worktree to the fork state
 *   - commitWinner() lands the diff on a fresh `goal-driven/<short>`
 *     branch via plumbing — leaving the host worktree clean and on the
 *     original branch
 *   - second commitWinner() on the same branch name is rejected
 *     ("branch already exists") rather than silently clobbering
 *
 * Uses provideTmpdirInstance({ git: true }) so opencode's Snapshot
 * service binds to the test repo just like it would in real use.
 */

import { describe, expect } from "bun:test"
import fs from "fs/promises"
import path from "path"
import { $ } from "bun"
import { Effect, Layer } from "effect"
import { provideTmpdirInstance } from "../fixture/fixture"
import { testEffect } from "../lib/effect"
import { Snapshot } from "../../src/snapshot"
import { Bus } from "../../src/bus"
import * as CrossSpawnSpawner from "../../src/effect/cross-spawn-spawner"
import { createSnapshotDiffProvider } from "../../src/multi-agent/diff-provider"

const layer = Layer.mergeAll(
  Snapshot.defaultLayer,
  Bus.layer,
  CrossSpawnSpawner.defaultLayer,
)
const it = testEffect(layer)

describe("snapshotDiffProvider (real git)", () => {
  it.live(
    "start → edit → diff → reset → commitWinner: lands on branch, worktree clean",
    () =>
      provideTmpdirInstance(
        (cwd) =>
          Effect.gen(function* () {
            // Seed the repo: one tracked file the subagent will "edit".
            yield* Effect.promise(async () => {
              await fs.writeFile(path.join(cwd, "src.ts"), "export const x = 1\n")
              await $`git add -A && git -c user.email=t@t -c user.name=t -c commit.gpgsign=false commit -q -m seed`
                .cwd(cwd)
                .quiet()
            })

            const snapshot = yield* Snapshot.Service
            const provider = yield* createSnapshotDiffProvider(snapshot)

            const forkPoint = yield* provider.start()
            expect(typeof forkPoint).toBe("string")

            // Simulate a "subagent edit".
            yield* Effect.promise(async () => {
              await fs.writeFile(path.join(cwd, "src.ts"), "export const x = 2\n")
            })

            const diff = yield* provider.diff(forkPoint)
            expect(diff).toContain("src.ts")
            expect(diff).toContain("-export const x = 1")
            expect(diff).toContain("+export const x = 2")

            // Commit the winning attempt.
            const branch = `goal-driven/test-${Date.now()}`
            const commit = yield* provider.commitWinner({
              forkPoint,
              diff,
              branch,
              message: "goal-driven test commit",
            })
            expect(commit.ok).toBe(true)
            if (commit.ok) {
              expect(commit.commit.length).toBeGreaterThan(7)
            }

            // Reset the host worktree (clean state).
            yield* provider.reset(forkPoint)
            const restored = yield* Effect.promise(() =>
              fs.readFile(path.join(cwd, "src.ts"), "utf8"),
            )
            expect(restored).toBe("export const x = 1\n")

            // The new branch must exist and contain the change.
            const branches = yield* Effect.promise(async () =>
              (await $`git branch -a`.cwd(cwd).quiet().text()).trim(),
            )
            expect(branches).toContain(branch)
            const branchContent = yield* Effect.promise(async () =>
              (await $`git show ${branch}:src.ts`.cwd(cwd).quiet().text()).trim(),
            )
            expect(branchContent).toBe("export const x = 2")

            // commitWinner refuses to overwrite an existing branch.
            const second = yield* provider.commitWinner({
              forkPoint,
              diff,
              branch,
              message: "should fail",
            })
            expect(second.ok).toBe(false)
            if (!second.ok) {
              expect(second.error).toContain("already exists")
            }
          }),
        { git: true },
      ),
  )

  it.live(
    "preflight: clean git repo → ok",
    () =>
      provideTmpdirInstance(
        (cwd) =>
          Effect.gen(function* () {
            yield* Effect.promise(async () => {
              await fs.writeFile(path.join(cwd, "x.txt"), "hi\n")
              await $`git add -A && git -c user.email=t@t -c user.name=t -c commit.gpgsign=false commit -q -m seed`
                .cwd(cwd)
                .quiet()
            })
            const snapshot = yield* Snapshot.Service
            const provider = yield* createSnapshotDiffProvider(snapshot)
            const result = yield* provider.preflight()
            expect(result.ok).toBe(true)
          }),
        { git: true },
      ),
  )

  it.live(
    "preflight: dirty worktree → refuses with actionable message",
    () =>
      provideTmpdirInstance(
        (cwd) =>
          Effect.gen(function* () {
            yield* Effect.promise(async () => {
              await fs.writeFile(path.join(cwd, "x.txt"), "hi\n")
              await $`git add -A && git -c user.email=t@t -c user.name=t -c commit.gpgsign=false commit -q -m seed`
                .cwd(cwd)
                .quiet()
              // dirty: edit the tracked file without committing
              await fs.writeFile(path.join(cwd, "x.txt"), "modified\n")
            })
            const snapshot = yield* Snapshot.Service
            const provider = yield* createSnapshotDiffProvider(snapshot)
            const result = yield* provider.preflight()
            expect(result.ok).toBe(false)
            if (!result.ok) {
              expect(result.reason).toContain("dirty worktree")
              expect(result.reason).toContain("Commit, stash, or discard")
            }
          }),
        { git: true },
      ),
  )

  // Note: a "no HEAD yet" preflight case isn't unit-tested here because
  // provideTmpdirInstance's git fixture creates an initial commit. The
  // refusal still fires in production via the same `git rev-parse HEAD`
  // exit-code check; we'd need a no-fixture tmpdir to reproduce.

  it.live(
    "no edits → diff is empty, reset is a no-op",
    () =>
      provideTmpdirInstance(
        (cwd) =>
          Effect.gen(function* () {
            yield* Effect.promise(async () => {
              await fs.writeFile(path.join(cwd, "a.txt"), "hi\n")
              await $`git add -A && git -c user.email=t@t -c user.name=t -c commit.gpgsign=false commit -q -m seed`
                .cwd(cwd)
                .quiet()
            })

            const snapshot = yield* Snapshot.Service
            const provider = yield* createSnapshotDiffProvider(snapshot)

            const forkPoint = yield* provider.start()
            const diff = yield* provider.diff(forkPoint)
            expect(diff).toBe("")
            yield* provider.reset(forkPoint)
            // worktree unchanged
            const content = yield* Effect.promise(() => fs.readFile(path.join(cwd, "a.txt"), "utf8"))
            expect(content).toBe("hi\n")
          }),
        { git: true },
      ),
  )
})
