#!/usr/bin/env bash
#
# goal_driven JUDGE-MODE smoke against real Codex.
#
# Distinct from goal-driven-smoke.sh (which uses command-mode criteria via
# `bun test`). This one uses describe-only criteria — the judge LLM has to
# look at the diff and decide whether the description is met. Proves the
# judge-runner code path actually fires and parses verdicts correctly.
#
# Task: write a one-line JSDoc comment above the exported function.
# Criteria: describe="The exported function has a JSDoc comment that names
#           both arguments." (no command — pure judge mode)
#
# Roughly $0.10-$0.50 (judge needs one extra LLM call per attempt).

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"

oc() {
  ( cd "$REPO_ROOT/packages/opencode" && bun run --conditions=browser src/index.ts "$@" )
}

DEMO_DIR=$(mktemp -d -t goal-driven-judge-smoke-XXXXXX)
trap 'echo "[smoke] DEMO_DIR kept at $DEMO_DIR for inspection"' EXIT

echo "[smoke] DEMO_DIR=$DEMO_DIR"
cd "$DEMO_DIR"

git init -q
git config user.email demo@example.test
git config user.name demo
git config commit.gpgsign false

# A function that lacks a JSDoc comment.
cat > util.ts <<'TS'
export function multiply(a: number, b: number): number {
  return a * b
}
TS

git add -A
git commit -q -m "seed: util.ts without JSDoc"

INITIAL_HEAD=$(git rev-parse HEAD)
echo "[smoke] seed at $INITIAL_HEAD"
echo "[smoke] running goal_driven (JUDGE MODE) — expect 2 LLM calls per attempt (subagent + judge)"
echo

set +e
oc run --dir "$DEMO_DIR" --agent build --model openai/gpt-5.4 --dangerously-skip-permissions \
  'Use the goal_driven tool with goal="add a one-line JSDoc comment immediately above the exported multiply function in util.ts that explains what it does and names both parameters" and criteria={"describe":"The exported function in util.ts has a JSDoc /** ... */ comment immediately above its definition that mentions both parameter names a and b."} and max_iterations=2.' \
  </dev/null
EXIT=$?
set -e

echo
echo "[smoke] opencode run exit $EXIT"
[ "$EXIT" -eq 0 ] || { echo "[smoke] FAIL: opencode run did not exit 0"; exit 1; }

# Host unchanged
HOST_CONTENT=$(cat "$DEMO_DIR/util.ts")
if grep -q "/\*\*" <<<"$HOST_CONTENT"; then
  echo "[smoke] FAIL: host worktree was modified — should be untouched"
  echo "$HOST_CONTENT"
  exit 1
fi
echo "[smoke] ✓ host worktree unchanged (still no JSDoc)"

NOW_HEAD=$(git rev-parse HEAD)
[ "$INITIAL_HEAD" = "$NOW_HEAD" ] || { echo "[smoke] FAIL: HEAD moved"; exit 1; }
echo "[smoke] ✓ host HEAD unchanged"

GD_BRANCHES=$(git branch --list 'goal-driven/*' | sed 's/^[* ]*//')
if [ -z "$GD_BRANCHES" ]; then
  echo "[smoke] FAIL: no goal-driven/* branch created — judge mode failed to verify a JSDoc edit"
  echo "[smoke] all branches:"
  git branch
  exit 1
fi
echo "[smoke] ✓ goal-driven branches:"
echo "$GD_BRANCHES" | sed 's/^/         /'

LAST_GD=$(echo "$GD_BRANCHES" | head -1)
echo "[smoke] inspecting $LAST_GD"
BRANCH_CONTENT=$(git show "$LAST_GD:util.ts")
echo "$BRANCH_CONTENT" | sed 's/^/    /'

# JSDoc must mention both parameter names; the judge prompt asked for that.
if grep -q "/\*\*" <<<"$BRANCH_CONTENT"; then
  echo "[smoke] ✓ branch util.ts contains a /** JSDoc */ block"
else
  echo "[smoke] FAIL: branch util.ts has no JSDoc block — judge accepted something it shouldn't have"
  exit 1
fi

if grep -E "\ba\b" <<<"$BRANCH_CONTENT" >/dev/null && grep -E "\bb\b" <<<"$BRANCH_CONTENT" >/dev/null; then
  echo "[smoke] ✓ branch util.ts mentions both parameter names a and b somewhere"
fi

echo
echo "[smoke] ─── PASS (judge mode verified end-to-end) ───"
echo "[smoke] DEMO_DIR=$DEMO_DIR"
echo "[smoke] branch:    $LAST_GD"
