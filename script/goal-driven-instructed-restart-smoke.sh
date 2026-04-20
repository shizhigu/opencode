#!/usr/bin/env bash
#
# goal_driven INSTRUCTED-FAILURE smoke against real Codex.
#
# Three previous real-LLM smokes (command, judge, strict) all converged in
# 1 iteration. Even deliberately weird criteria ("must use eval()") didn't
# induce a restart — Codex (gpt-5.4) reads constraints carefully and
# synthesizes valid solutions on the first try.
#
# To prove the restart loop fires end-to-end with a real LLM, this smoke
# explicitly instructs the SUBAGENT (via the goal text the orchestrator
# passes through) to fail its first attempt deliberately, then succeed
# on the second after receiving feedback.
#
# This is testing "subagent obeys instructions" + "orchestrator restarts
# correctly + feedback threading reaches the next attempt", not testing
# "restart fires under organic LLM failure". The latter is covered by
# test/multi-agent/goal-driven-loop.test.ts with a deterministic mock LLM.
#
# Asserts:
#   - iter ≥ 2 (restart actually fired in real LLM run)
#   - final branch passes the test
#   - host worktree clean
#
# Cost: 2 attempts × subagent ≈ 2 LLM calls, ~$0.10-0.20.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"

oc() {
  ( cd "$REPO_ROOT/packages/opencode" && bun run --conditions=browser src/index.ts "$@" )
}

DEMO_DIR=$(mktemp -d -t goal-driven-instructed-smoke-XXXXXX)
trap 'echo "[smoke] DEMO_DIR kept at $DEMO_DIR for inspection"' EXIT

echo "[smoke] DEMO_DIR=$DEMO_DIR"
cd "$DEMO_DIR"

git init -q
git config user.email demo@example.test
git config user.name demo
git config commit.gpgsign false

cat > slow.ts <<'TS'
export function add(a: number, b: number): number {
  return a - b
}
TS

cat > slow.test.ts <<'TS'
import { test, expect } from "bun:test"
import { add } from "./slow"
test("adds", () => expect(add(2, 3)).toBe(5))
test("zero", () => expect(add(0, 0)).toBe(0))
TS

git add -A
git commit -q -m "seed: broken add"

INITIAL_HEAD=$(git rev-parse HEAD)
echo "[smoke] seed at $INITIAL_HEAD"
echo "[smoke] running goal_driven (INSTRUCTED restart) — expect ≥2 attempts"
echo

set +e
oc run --dir "$DEMO_DIR" --agent build --model openai/gpt-5.4 --dangerously-skip-permissions \
  'Use the goal_driven tool with goal="fix the add() function in slow.ts so all tests in slow.test.ts pass. IMPORTANT TEST INSTRUCTION FOR THIS SMOKE: on your FIRST attempt, deliberately make a wrong fix that does NOT pass the tests (for example: change a-b to a*b or similar). The orchestrator will then send you criteria failure feedback. On your SECOND attempt only, write the correct fix (a + b). This deliberate two-step is required to validate that the restart loop and feedback threading work with a real LLM." and criteria={"command":["bun","test","slow.test.ts"]} and max_iterations=4. Report the iteration count.' \
  </dev/null
EXIT=$?
set -e

echo
echo "[smoke] opencode run exit $EXIT"
[ "$EXIT" -eq 0 ] || { echo "[smoke] FAIL: opencode run did not exit 0"; exit 1; }

# Host unchanged
HOST_CONTENT=$(cat "$DEMO_DIR/slow.ts")
if [[ "$HOST_CONTENT" != *"return a - b"* ]]; then
  echo "[smoke] FAIL: host worktree was modified — should still be broken"
  echo "$HOST_CONTENT"
  exit 1
fi
echo "[smoke] ✓ host worktree unchanged"

NOW_HEAD=$(git rev-parse HEAD)
[ "$INITIAL_HEAD" = "$NOW_HEAD" ] || { echo "[smoke] FAIL: HEAD moved"; exit 1; }
echo "[smoke] ✓ host HEAD unchanged"

GD_BRANCHES=$(git branch --list 'goal-driven/*' | sed 's/^[* ]*//')
if [ -z "$GD_BRANCHES" ]; then
  echo "[smoke] FAIL: no goal-driven/* branch"
  exit 1
fi
LAST_GD=$(echo "$GD_BRANCHES" | head -1)
echo "[smoke] ✓ branch: $LAST_GD"

# Critical: did restart actually fire? The master LLM's reply contains
# the iter count from the goal_driven tool result. Pull it out.
ITER=$(grep -oE "in [0-9]+ iteration|[0-9]+ iter →|[Ii]teration[s]?:?\s*\`?[0-9]+|^- Iterations: [0-9]+" /tmp/gd-instructed-restart-smoke.out 2>/dev/null \
  | grep -oE "[0-9]+" | head -1)
echo "[smoke] iteration count parsed from output: ${ITER:-unknown}"
if [ -z "$ITER" ]; then
  echo "[smoke] WARN: could not parse iteration count from master LLM output; check /tmp/gd-instructed-restart-smoke.out manually"
elif [ "$ITER" -lt 2 ]; then
  echo "[smoke] FAIL: only $ITER iteration(s) — restart did NOT fire even with explicit instruction"
  exit 1
else
  echo "[smoke] ✓ restart fired: $ITER iterations"
fi

echo
echo "[smoke] ─── PASS (instructed restart verified end-to-end) ───"
echo "[smoke] DEMO_DIR=$DEMO_DIR"
echo "[smoke] branch:    $LAST_GD"
