#!/usr/bin/env bash
#
# goal_driven end-to-end smoke against real Codex.
#
# 1. fresh git repo in /tmp with a deliberately broken file + a failing test
# 2. ask the chat LLM to use goal_driven with criteria=`bun test ...` exit 0
# 3. assert: exit 0, goal-driven/<short> branch exists, host worktree
#    UNCHANGED (still broken), branch contains the fixed file
#
# Roughly $0.10-$1 in Codex tokens depending on iterations.
# Skipped automatically when CODEX_AUTH is not present.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"

oc() {
  # `oc-dev.sh` cd's into the repo for bun's workspace resolution. The `run`
  # command doesn't honor OC_TARGET_DIR (only chat REPL does), so the smoke
  # passes --dir explicitly below where it calls `oc run ...`.
  ( cd "$REPO_ROOT/packages/opencode" && bun run --conditions=browser src/index.ts "$@" )
}

DEMO_DIR=$(mktemp -d -t goal-driven-smoke-XXXXXX)
trap 'echo "[smoke] DEMO_DIR kept at $DEMO_DIR for inspection"' EXIT

echo "[smoke] DEMO_DIR=$DEMO_DIR"
cd "$DEMO_DIR"

git init -q
git config user.email demo@example.test
git config user.name demo
git config commit.gpgsign false

# Deliberately broken: returns a-b instead of a+b. Test expects 5.
cat > slow.ts <<'TS'
export function add(a: number, b: number): number {
  return a - b
}
TS

cat > slow.test.ts <<'TS'
import { test, expect } from "bun:test"
import { add } from "./slow"
test("add returns sum", () => {
  expect(add(2, 3)).toBe(5)
  expect(add(0, 0)).toBe(0)
  expect(add(-1, 1)).toBe(0)
})
TS

git add -A
git commit -q -m "seed: broken add() with failing test"

INITIAL_HEAD=$(git rev-parse HEAD)
echo "[smoke] seed committed at $INITIAL_HEAD"
echo "[smoke] running goal_driven via opencode run (this calls real Codex — ~30-90s per attempt)"
echo

set +e
oc run --dir "$DEMO_DIR" --agent build --model openai/gpt-5.4 --dangerously-skip-permissions \
  'Use the goal_driven tool with goal="fix the add() function in slow.ts so all assertions in slow.test.ts pass" and criteria={"command":["bun","test","slow.test.ts"]} and max_iterations=3. After it returns the result, briefly summarize.' \
  </dev/null
EXIT=$?
set -e

echo
echo "[smoke] opencode run exit code: $EXIT"
[ "$EXIT" -eq 0 ] || { echo "[smoke] FAIL: opencode run did not exit 0"; exit 1; }

# 1. host worktree must still be the broken version
HOST_CONTENT=$(cat "$DEMO_DIR/slow.ts")
if [[ "$HOST_CONTENT" != *"return a - b"* ]]; then
  echo "[smoke] FAIL: host worktree was modified — goal_driven should leave it untouched"
  echo "$HOST_CONTENT"
  exit 1
fi
echo "[smoke] ✓ host worktree unchanged (still broken — as expected)"

# 2. host HEAD unchanged
NOW_HEAD=$(git rev-parse HEAD)
[ "$INITIAL_HEAD" = "$NOW_HEAD" ] || { echo "[smoke] FAIL: HEAD moved from $INITIAL_HEAD to $NOW_HEAD"; exit 1; }
echo "[smoke] ✓ host HEAD unchanged"

# 3. there must be at least one goal-driven/ branch
GD_BRANCHES=$(git branch --list 'goal-driven/*' | sed 's/^[* ]*//')
if [ -z "$GD_BRANCHES" ]; then
  echo "[smoke] FAIL: no goal-driven/* branch created"
  echo "[smoke] all branches:"
  git branch
  exit 1
fi
echo "[smoke] ✓ goal-driven branches:"
echo "$GD_BRANCHES" | sed 's/^/         /'

# 4. the most recent goal-driven branch must contain a fixed slow.ts
LAST_GD=$(echo "$GD_BRANCHES" | head -1)
echo "[smoke] inspecting $LAST_GD"
git show "$LAST_GD:slow.ts" > /tmp/goal-driven-fixed.ts
if grep -q "return a + b" /tmp/goal-driven-fixed.ts; then
  echo "[smoke] ✓ branch slow.ts contains 'return a + b' (fix)"
elif grep -qE "return a\s*\+\s*b" /tmp/goal-driven-fixed.ts; then
  echo "[smoke] ✓ branch slow.ts contains the addition fix (formatted)"
else
  echo "[smoke] WARN: branch slow.ts does not literally contain 'return a + b' — full content:"
  cat /tmp/goal-driven-fixed.ts
  # Don't fail outright — the LLM may have refactored more aggressively.
  # The criteria eval (which we can't easily re-run from outside) is the
  # source of truth, and the branch only exists if criteria passed.
fi

# 5. Re-run the test against the branch's content as the final source of
#    truth. Worktree-checkout into a tmp dir, then `bun test`.
echo "[smoke] verifying branch independently: checkout + bun test slow.test.ts"
VERIFY_DIR=$(mktemp -d -t goal-driven-verify-XXXXXX)
git --git-dir="$DEMO_DIR/.git" --work-tree="$VERIFY_DIR" checkout "$LAST_GD" -- slow.ts slow.test.ts
( cd "$VERIFY_DIR" && bun test slow.test.ts >/tmp/goal-driven-final-test.out 2>&1 )
TEST_EXIT=$?
if [ "$TEST_EXIT" -ne 0 ]; then
  echo "[smoke] FAIL: branch's slow.ts does not pass slow.test.ts (exit $TEST_EXIT)"
  cat /tmp/goal-driven-final-test.out
  exit 1
fi
echo "[smoke] ✓ branch passes bun test slow.test.ts"
rm -rf "$VERIFY_DIR"

echo
echo "[smoke] ─── PASS ───"
echo "[smoke] DEMO_DIR=$DEMO_DIR"
echo "[smoke] branch:    $LAST_GD"
echo "[smoke] to inspect: cd $DEMO_DIR && git log $LAST_GD --stat"
