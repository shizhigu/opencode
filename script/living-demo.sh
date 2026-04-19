#!/usr/bin/env bash
#
# Living Spec end-to-end demo.
#
# 准备:你已经跑过 `opencode auth login` 用 ChatGPT subscription 登录 Codex。
# 用法:./script/living-demo.sh
#
# 流程:
#   1. 在 /tmp 起一个干净的 git repo
#   2. 写入一个有性能问题的 ts 文件 + 复制 .opencode/living/optimize-todo.md
#   3. 运行 `opencode living run optimize-todo <file>` —— 真 Codex 起 N 条 speculation branch
#   4. 出 SuggestionReady 后,提示用户 accept / reject
#
# 这是给"看一眼就懂"用的最小 demo。生产用法走 `opencode living watch`。

set -euo pipefail

DEMO_DIR=$(mktemp -d -t living-demo-XXXXXX)
echo "[demo] working in $DEMO_DIR"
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
speculation: 2
timeoutMs: 120000
verifiers:
  - name: typecheck
    command: ["bun", "tsc", "--noEmit", "slow.ts"]
    required: true
---
You are a background optimization agent triggered by a TODO marker.

The user just edited the file: `{{file}}`
The matched marker line:
```
{{matchedLine}}
```

Rewrite the function near the TODO so it is asymptotically faster while keeping
the same public signature and return value. Verify your edit compiles. Done.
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

echo
echo "[demo] rule discovered:"
OPENCODE_EXPERIMENTAL_LIVING=1 opencode living rules || {
  echo "[demo] 'opencode' not in PATH. Try: alias opencode='bun --cwd $OLDPWD/packages/opencode --conditions=browser run src/index.ts'"
  exit 1
}

echo
echo "[demo] running optimize-todo on slow.ts (this will spawn $(grep -c speculation .opencode/living/optimize-todo.md) speculation branches via Codex)..."
echo
OPENCODE_EXPERIMENTAL_LIVING=1 opencode living run optimize-todo slow.ts

echo
echo "[demo] pending suggestions:"
OPENCODE_EXPERIMENTAL_LIVING=1 opencode living suggest list

echo
echo "[demo] to apply the winning suggestion:  opencode living suggest accept <id>"
echo "[demo] to discard:                       opencode living suggest reject <id> --feedback '...'"
echo
echo "[demo] demo dir kept at: $DEMO_DIR"
