#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

while IFS= read -r issue || [[ -n "$issue" ]]; do
  [[ -z "${issue//[[:space:]]/}" || "$issue" =~ ^[[:space:]]*# ]] && continue

  echo "===== 開始: $issue ====="

  codex exec \
    --sandbox workspace-write \
    -c 'approval_policy="never"' \
    -c 'sandbox_workspace_write.network_access=true' \
    "
以下の修正を実施してください。
${issue}
" </dev/null

  echo "===== 完了: $issue ====="

done < "$SCRIPT_DIR/issues.txt"