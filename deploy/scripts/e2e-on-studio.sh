#!/bin/bash
# 两地网络不好时，直接在 Studio 上对测试环境跑浏览器测试。参数原样传给 playwright，如 meeting manage
# 截图在 Studio 的 ~/izoom-test/test-results
set -euo pipefail
cd "$(dirname "$0")/../.."
HOST=${IZOOM_HOST:-macstudio}
IZOOM_DIR=izoom-test deploy/scripts/sync.sh
VARS=; for v in IZOOM_RESTART IZOOM_LOAD IZOOM_PEOPLE; do [ -z "${!v:-}" ] || VARS="$VARS $v=${!v}"; done
ssh -o BatchMode=yes "$HOST" "export PATH=/opt/homebrew/bin:\$PATH; cd ~/izoom-test && { [ -d node_modules/@playwright ] || PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1 npm ci --no-audit --no-fund >/dev/null; } && env IZOOM_HOST=local$VARS npx playwright test -c tests/e2e/playwright.config.ts $(printf '%q ' "$@")"
