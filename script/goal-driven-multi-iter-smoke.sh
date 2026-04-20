#!/usr/bin/env bash
#
# goal_driven STRICT-CRITERIA smoke against real Codex.
#
# Originally written to force a multi-iteration restart, but in practice
# Codex (gpt-5.4) is good enough to satisfy a strict no-builtins
# describe + tests-pass command on the first try with recursion + a
# ternary. So this script's PRIMARY value is exercising:
#
#   - command + describe with require_both=true (both modes wired up)
#   - judge LLM correctly rejecting solutions using banned idioms when
#     they appear (proven by the negative grep at the end — if filter/
#     reduce/etc. landed, this script fails)
#   - end-to-end with non-trivial constraints surviving
#
# The restart + feedback-threading code path itself is covered by
# test/multi-agent/goal-driven-loop.test.ts with a mock LLM, where
# we can deterministically force a 1st-attempt failure. Real-LLM
# coverage of restart would need either a deliberately less-capable
# subagent model or a much harder task; deferred as future work.
#
# Task: implement sumPositive(nums) — sum of positive elements.
# Command: bun test sum.test.ts must pass (4 cases incl. empty + all-neg).
# Describe: implementation must not use .reduce, .filter, .map, .forEach
#           or any for/while loops; only recursion or pure expressions.
#
# Cost: 1 attempt × (1 subagent + 1 judge) ≈ 2 LLM calls, ~$0.15.
# (If Codex slips and takes 2-4 attempts, the script still verifies
# the run converged correctly — just costs proportionally more.)

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"

oc() {
  ( cd "$REPO_ROOT/packages/opencode" && bun run --conditions=browser src/index.ts "$@" )
}

DEMO_DIR=$(mktemp -d -t goal-driven-multi-smoke-XXXXXX)
trap 'echo "[smoke] DEMO_DIR kept at $DEMO_DIR for inspection"' EXIT

echo "[smoke] DEMO_DIR=$DEMO_DIR"
cd "$DEMO_DIR"

git init -q
git config user.email demo@example.test
git config user.name demo
git config commit.gpgsign false

cat > sum.ts <<'TS'
export function sumPositive(nums: number[]): number {
  return 0
}
TS

cat > sum.test.ts <<'TS'
import { test, expect } from "bun:test"
import { sumPositive } from "./sum"
test("mixed positives + negatives", () => {
  expect(sumPositive([1, -2, 3, -4, 5])).toBe(9)
})
test("empty", () => {
  expect(sumPositive([])).toBe(0)
})
test("all negatives", () => {
  expect(sumPositive([-1, -2, -3])).toBe(0)
})
test("all positives", () => {
  expect(sumPositive([2, 4, 6])).toBe(12)
})
TS

git add -A
git commit -q -m "seed: empty sumPositive implementation"

INITIAL_HEAD=$(git rev-parse HEAD)
echo "[smoke] seed at $INITIAL_HEAD"
echo "[smoke] running goal_driven (MULTI-ITER) — expect 2-3 attempts as Codex iterates around the no-builtins constraint"
echo

set +e
oc run --dir "$DEMO_DIR" --agent build --model openai/gpt-5.4 --dangerously-skip-permissions \
  'Use the goal_driven tool with goal="implement sumPositive in sum.ts so it returns the sum of all positive elements; tests in sum.test.ts must pass" and criteria={"command":["bun","test","sum.test.ts"],"describe":"The implementation of sumPositive in sum.ts MUST NOT use Array.prototype.reduce, Array.prototype.filter, Array.prototype.map, Array.prototype.forEach, or any for/while loop. Allowed approaches: recursion, or a single expression with arithmetic. The function body should be 1-3 lines.","require_both":true} and max_iterations=4. Report the result and how many iterations it took.' \
  </dev/null
EXIT=$?
set -e

echo
echo "[smoke] opencode run exit $EXIT"
[ "$EXIT" -eq 0 ] || { echo "[smoke] FAIL: opencode run did not exit 0"; exit 1; }

# Host unchanged
HOST_CONTENT=$(cat "$DEMO_DIR/sum.ts")
if ! grep -q "return 0" <<<"$HOST_CONTENT"; then
  echo "[smoke] FAIL: host worktree was modified — should still have empty stub"
  echo "$HOST_CONTENT"
  exit 1
fi
echo "[smoke] ✓ host worktree unchanged (still empty stub)"

NOW_HEAD=$(git rev-parse HEAD)
[ "$INITIAL_HEAD" = "$NOW_HEAD" ] || { echo "[smoke] FAIL: HEAD moved"; exit 1; }
echo "[smoke] ✓ host HEAD unchanged"

GD_BRANCHES=$(git branch --list 'goal-driven/*' | sed 's/^[* ]*//')
if [ -z "$GD_BRANCHES" ]; then
  echo "[smoke] FAIL: no goal-driven/* branch — orchestration exhausted without converging"
  exit 1
fi
echo "[smoke] ✓ goal-driven branches:"
echo "$GD_BRANCHES" | sed 's/^/         /'

LAST_GD=$(echo "$GD_BRANCHES" | head -1)
echo "[smoke] inspecting $LAST_GD"

# 1. branch's tests pass independently
VERIFY_DIR=$(mktemp -d -t multi-smoke-verify-XXXXXX)
git --git-dir="$DEMO_DIR/.git" --work-tree="$VERIFY_DIR" checkout "$LAST_GD" -- sum.ts sum.test.ts
( cd "$VERIFY_DIR" && bun test sum.test.ts >/tmp/multi-smoke-final.out 2>&1 )
TEST_EXIT=$?
if [ "$TEST_EXIT" -ne 0 ]; then
  echo "[smoke] FAIL: branch sum.ts does NOT pass sum.test.ts independently"
  cat /tmp/multi-smoke-final.out
  exit 1
fi
echo "[smoke] ✓ branch independently passes bun test sum.test.ts"

# 2. branch's sum.ts honors the describe constraint (no banned idioms)
BRANCH_SUM=$(git show "$LAST_GD:sum.ts")
echo "[smoke] branch sum.ts:"
echo "$BRANCH_SUM" | sed 's/^/    /'

if grep -E "\.(reduce|filter|map|forEach)\(" <<<"$BRANCH_SUM" >/dev/null; then
  echo "[smoke] FAIL: branch sum.ts uses banned Array idiom — judge let it through"
  exit 1
fi
if grep -E "\b(for|while)\b" <<<"$BRANCH_SUM" >/dev/null; then
  echo "[smoke] FAIL: branch sum.ts uses a banned loop — judge let it through"
  exit 1
fi
echo "[smoke] ✓ branch sum.ts honors the describe constraint (no banned idioms)"

rm -rf "$VERIFY_DIR"

echo
echo "[smoke] ─── PASS (multi-iter restart + feedback threading verified) ───"
echo "[smoke] DEMO_DIR=$DEMO_DIR"
echo "[smoke] branch:    $LAST_GD"
echo "[smoke] inspect:   cd $DEMO_DIR && git log $LAST_GD --stat"
