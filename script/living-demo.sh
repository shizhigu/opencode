#!/usr/bin/env bash
#
# Living Spec end-to-end demo.
#
# 准备:你已经跑过 `opencode auth login` 用 ChatGPT subscription 登录 Codex。
# 用法:./script/living-demo.sh
#
# 流程:
#   1. 在 /tmp 起一个干净的 git repo
#   2. 写入一个有性能问题的 ts 文件 + .opencode/living/optimize-todo.md
#   3. 用本仓库 dev 版的 opencode 跑 `living run optimize-todo <file>` —— 真 Codex,N branch
#   4. 出 SuggestionReady 后,提示用户 accept --branch / reject

set -euo pipefail

# 这个脚本必须用本仓库的 dev 版 opencode(发布版没有 living 子命令)。
# 自动定位 repo root:从脚本路径推。
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"

if [[ ! -d "$REPO_ROOT/packages/opencode" ]]; then
  echo "[demo] ERROR: cannot find $REPO_ROOT/packages/opencode" >&2
  echo "[demo] this script must live in <opencode-fork>/script/" >&2
  exit 1
fi

# 我们 alias 'oc' 指向 dev 版,不污染 user 的 'opencode'(可能是发布版)
oc() {
  ( cd "$REPO_ROOT/packages/opencode" && OC_TARGET_DIR="$DEMO_DIR" bun run --conditions=browser src/index.ts "$@" )
}

# 让 living 系统启用
export OPENCODE_EXPERIMENTAL_LIVING=1

DEMO_DIR=$(mktemp -d -t living-demo-XXXXXX)
echo "[demo] working dir: $DEMO_DIR"
echo "[demo] using dev opencode at: $REPO_ROOT/packages/opencode"
echo

cd "$DEMO_DIR"

git init -q
git config user.email demo@example.test
git config user.name demo
git config commit.gpgsign false

mkdir -p .opencode/living
cat > .opencode/living/optimize-todo.md <<'EOF'
---
match:
  fileGlob: "**/*.ts"
  contentIncludes: "TODO: optimize"
agent: build
model: openai/gpt-5.4
speculation: 2
timeoutMs: 180000
verifiers:
  # Lightweight syntax check using bun's built-in TS parser (no install).
  # For real projects, swap in your own typecheck/test/lint commands.
  - name: syntax
    command: ["bun", "build", "--target", "node", "--no-bundle", "slow.ts", "--outfile", "/dev/null"]
    required: true
---
You are a background optimization agent.

File path: {{file}}

Steps you MUST do, in order:
  1. Use the Read tool to read the file.
  2. Identify the slow function marked with `// TODO: optimize`.
  3. Use the Edit tool to replace its body with an asymptotically faster version
     that returns the SAME value for all inputs (mathematically equivalent).
  4. Remove the `// TODO: optimize` comment.
  5. Stop.

Do NOT write tests. Do NOT explain. Do NOT use bash. Just Edit and stop.
EOF

cat > slow.ts <<'EOF'
// TODO: optimize this O(n^2) loop
export function pairCount(n: number): number {
  let count = 0
  for (let i = 0; i < n; i++) {
    for (let j = 0; j < n; j++) {
      if (i !== j) count++
    }
  }
  return count
}
EOF

git add -A
git commit -q -m "demo seed"

echo "[demo] ─── rules discovered ─────────────────────────────"
oc living rules
echo

echo "[demo] ─── running optimize-todo on slow.ts (Codex, 2 branches, auto-commit-to-branch) ───"
echo "[demo] this will take ~30-90s. Live progress:"
echo
oc living run optimize-todo slow.ts --accept branch

echo
echo "[demo] ─────────────────────────────────────────────────"
echo "[demo] git log:"
git log --oneline --all | head -5
echo
echo "[demo] git branches:"
git branch -a | head -5
echo
echo "[demo] worktree slow.ts (should be UNCHANGED — diff is on a branch):"
cat slow.ts
echo
echo "[demo] to see the optimized version:"
echo "[demo]   cd $DEMO_DIR && git show living/...:slow.ts"
echo "[demo]"
echo "[demo] to apply to worktree:"
echo "[demo]   git merge living/..."
echo "[demo] ─────────────────────────────────────────────────"
echo "[demo] demo dir kept at: $DEMO_DIR"
