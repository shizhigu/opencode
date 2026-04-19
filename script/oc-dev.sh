#!/usr/bin/env bash
# Run dev opencode (the local fork) from anywhere.
# Forwards args. Sets OPENCODE_EXPERIMENTAL_LIVING=1 so living commands work out-of-the-box.
#
# 关键技巧:
#   - bun 必须在 packages/opencode 里跑(否则 React/SolidJS condition + workspace catalog 解析挂)
#   - 但 opencode CLI 用 process.cwd() 决定 Instance.directory
#   - 所以我们 cd 到 packages/opencode,但用 OC_TARGET_DIR 环境变量记录用户 cwd
#   - CLI 的 living 命令优先读这个 env(如果设了),否则 fallback process.cwd()
#
# Usage:
#   ./script/oc-dev.sh living rules
#   ./script/oc-dev.sh living suggest accept <id> --branch
#
# Tip: alias for convenience:
#   alias oc='/Users/gushizhi/Projects/opencode/script/oc-dev.sh'

set -euo pipefail
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"

export OPENCODE_EXPERIMENTAL_LIVING="${OPENCODE_EXPERIMENTAL_LIVING:-1}"
export OC_TARGET_DIR="$PWD"

cd "$REPO_ROOT/packages/opencode"
exec bun run --conditions=browser src/index.ts "$@"
