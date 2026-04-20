#!/usr/bin/env bash
#
# goal_driven HARD-TASK smoke against real Codex.
#
# Previous five smokes all converged in 1 iter — Codex (gpt-5.4) is too
# disciplined to fail on simple/medium tasks even with weird criteria.
# This smoke tries a genuinely complex task with multiple subtle gotchas:
#
#   Implement evalExpr — a small expression evaluator supporting
#   integers, +, -, *, /, %, ^ (RIGHT-associative, NOT left), unary
#   minus, parens, and ALL with position-aware error messages.
#
# The right-associative power operator is the chief gotcha: most code
# (and most LLM training data) implements ^ left-associative. Tests
# include `2 ^ 3 ^ 2 === 512` (= 2^9) which fails for left-assoc impl
# (would give 64 = (2^3)^2).
#
# Plus describe-mode constraints:
#   - Must use recursive descent (no eval, no shunting yard)
#   - Errors must include column number where the problem occurred
#
# 13 test cases including 3 syntax-error cases. Lots of surface area.
#
# Goal: real-LLM convergence in MULTIPLE iterations, proving restart +
# feedback threading work end-to-end with a frontier model.
#
# Cost: 2-4 attempts × (subagent + judge) ≈ 4-8 LLM calls, ~$0.50-2.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"

oc() {
  ( cd "$REPO_ROOT/packages/opencode" && bun run --conditions=browser src/index.ts "$@" )
}

DEMO_DIR=$(mktemp -d -t goal-driven-hard-smoke-XXXXXX)
trap 'echo "[smoke] DEMO_DIR kept at $DEMO_DIR for inspection"' EXIT

echo "[smoke] DEMO_DIR=$DEMO_DIR"
cd "$DEMO_DIR"

git init -q
git config user.email demo@example.test
git config user.name demo
git config commit.gpgsign false

cat > expr.ts <<'TS'
export function evalExpr(s: string): number {
  // TODO: implement
  void s
  return 0
}
TS

cat > expr.test.ts <<'TS'
import { test, expect } from "bun:test"
import { evalExpr } from "./expr"

test("integer literal", () => expect(evalExpr("42")).toBe(42))
test("negative literal", () => expect(evalExpr("-5")).toBe(-5))
test("addition", () => expect(evalExpr("1 + 2")).toBe(3))
test("subtraction", () => expect(evalExpr("10 - 4")).toBe(6))
test("multiplication", () => expect(evalExpr("3 * 4")).toBe(12))
test("division (float)", () => expect(evalExpr("10 / 4")).toBe(2.5))
test("modulo", () => expect(evalExpr("10 % 3")).toBe(1))
test("precedence: mul before add", () => expect(evalExpr("1 + 2 * 3")).toBe(7))
test("parens override precedence", () => expect(evalExpr("(1 + 2) * 3")).toBe(9))
test("unary minus inside expression", () => expect(evalExpr("3 + -2")).toBe(1))
// THE big gotcha: ^ MUST be right-associative.
// 2 ^ 3 ^ 2  ==  2 ^ (3 ^ 2)  ==  2 ^ 9  ==  512
// NOT (2 ^ 3) ^ 2 == 64  (which is what naive left-assoc gives)
test("right-associative power", () => expect(evalExpr("2 ^ 3 ^ 2")).toBe(512))
test("power binds tighter than mul", () => expect(evalExpr("2 * 3 ^ 2")).toBe(18))
test("nested parens", () => expect(evalExpr("((1 + 2) * (3 + 4))")).toBe(21))
test("whitespace-tolerant", () => expect(evalExpr("  1   +   2  ")).toBe(3))
// Error cases — message MUST include the column number (1-indexed).
test("syntax error: incomplete expression includes position", () => {
  try {
    evalExpr("1 +")
    throw new Error("did not throw")
  } catch (e) {
    const msg = (e as Error).message
    expect(msg).toMatch(/col(?:umn)?\s*[:=]?\s*\d+|position\s*\d+|at\s+\d+/i)
  }
})
test("syntax error: unbalanced parens includes position", () => {
  try {
    evalExpr("(1 + 2")
    throw new Error("did not throw")
  } catch (e) {
    const msg = (e as Error).message
    expect(msg).toMatch(/col(?:umn)?\s*[:=]?\s*\d+|position\s*\d+|at\s+\d+/i)
  }
})
test("syntax error: invalid character includes position", () => {
  try {
    evalExpr("1 + #")
    throw new Error("did not throw")
  } catch (e) {
    const msg = (e as Error).message
    expect(msg).toMatch(/col(?:umn)?\s*[:=]?\s*\d+|position\s*\d+|at\s+\d+/i)
  }
})
TS

git add -A
git commit -q -m "seed: empty evalExpr stub + 17 test cases"

INITIAL_HEAD=$(git rev-parse HEAD)
echo "[smoke] seed at $INITIAL_HEAD"
echo "[smoke] running goal_driven (HARD: expression evaluator with right-assoc power, 17 tests)"
echo "[smoke] expecting MULTIPLE iterations — right-assoc ^ is the trap"
echo

set +e
oc run --dir "$DEMO_DIR" --agent build --model openai/gpt-5.4 --dangerously-skip-permissions \
  'Use the goal_driven tool with goal="implement evalExpr in expr.ts as a recursive-descent expression evaluator. Support: integer literals, binary +, -, *, /, %, ^ operators, unary minus, parentheses. ALL 17 tests in expr.test.ts must pass — pay close attention to operator precedence and associativity. Read the test file carefully before you start." and criteria={"command":["bun","test","expr.test.ts"],"describe":"The implementation in expr.ts must (1) use a recursive-descent parser — no eval(), no shunting yard, no Function constructor; (2) separate tokenization from parsing into distinct steps or functions; (3) emit error messages that include a column number / position so users can locate the syntax error in their input."} and max_iterations=5. Report iteration count and brief notes on what changed across attempts.' \
  </dev/null
EXIT=$?
set -e

echo
echo "[smoke] opencode run exit $EXIT"
[ "$EXIT" -eq 0 ] || { echo "[smoke] FAIL: opencode run did not exit 0"; exit 1; }

# Host unchanged
HOST_CONTENT=$(cat "$DEMO_DIR/expr.ts")
if [[ "$HOST_CONTENT" != *"TODO: implement"* ]]; then
  echo "[smoke] FAIL: host worktree was modified"
  echo "$HOST_CONTENT"
  exit 1
fi
echo "[smoke] ✓ host worktree unchanged (still TODO stub)"

NOW_HEAD=$(git rev-parse HEAD)
[ "$INITIAL_HEAD" = "$NOW_HEAD" ] || { echo "[smoke] FAIL: HEAD moved"; exit 1; }
echo "[smoke] ✓ host HEAD unchanged"

GD_BRANCHES=$(git branch --list 'goal-driven/*' | sed 's/^[* ]*//')
if [ -z "$GD_BRANCHES" ]; then
  echo "[smoke] FAIL: no goal-driven/* branch — orchestration exhausted without converging"
  echo "[smoke] check /tmp/gd-hard-smoke.out for what attempts looked like"
  exit 1
fi
LAST_GD=$(echo "$GD_BRANCHES" | head -1)
echo "[smoke] ✓ branch: $LAST_GD"

# Verify branch independently
VERIFY_DIR=$(mktemp -d -t hard-smoke-verify-XXXXXX)
git --git-dir="$DEMO_DIR/.git" --work-tree="$VERIFY_DIR" checkout "$LAST_GD" -- expr.ts expr.test.ts
( cd "$VERIFY_DIR" && bun test expr.test.ts >/tmp/hard-smoke-final.out 2>&1 )
TEST_EXIT=$?
if [ "$TEST_EXIT" -ne 0 ]; then
  echo "[smoke] FAIL: branch expr.ts does NOT pass expr.test.ts independently"
  cat /tmp/hard-smoke-final.out
  exit 1
fi
echo "[smoke] ✓ branch independently passes all 17 tests"
rm -rf "$VERIFY_DIR"

# Iteration count
ITER=$(grep -oE "in [0-9]+ iteration|[0-9]+ iter →|^- Iterations: [0-9]+" /tmp/gd-hard-smoke.out 2>/dev/null \
  | grep -oE "[0-9]+" | head -1)
echo "[smoke] iteration count: ${ITER:-unknown}"

if [ -n "${ITER:-}" ] && [ "$ITER" -ge 2 ]; then
  echo "[smoke] ✓✓ RESTART FIRED — $ITER iterations, real-LLM restart proven"
elif [ "${ITER:-1}" = "1" ]; then
  echo "[smoke] ⚠ Codex aced it in 1 iter again — restart still unproven with real LLM"
fi

echo
echo "[smoke] ─── PASS ───"
echo "[smoke] DEMO_DIR=$DEMO_DIR"
echo "[smoke] branch:    $LAST_GD"
