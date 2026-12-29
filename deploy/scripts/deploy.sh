#!/bin/bash
# 在开发机上执行：测试、构建、同步到 Studio、安装依赖并重启服务
set -euo pipefail
cd "$(dirname "$0")/../.."
HOST=${IZOOM_HOST:-macstudio}
# 默认部署正式环境；IZOOM_DIR=izoom-test 部署测试环境
DIR=${IZOOM_DIR:-izoom}
# 部署会中断会议：有人在开会就停下，确实要继续时加 FORCE=1
if [ -z "${FORCE:-}" ]; then
  LIVE=$(ssh -o BatchMode=yes "$HOST" "cd ~/$DIR"'  2>/dev/null && [ -f data/izoom.db ] && sqlite3 -readonly data/izoom.db "SELECT title FROM meetings WHERE status = '"'live'"'" || true')
  [ -z "$LIVE" ] || { echo "有会议正在进行，没有部署：$LIVE"; exit 1; }
fi
npx tsc -p apps/server & A=$!; npx tsc -p apps/web & B=$!; npm test >/tmp/izoom-test.$$ 2>&1 & C=$!; npm run build >/dev/null & D=$!
wait $A; wait $B; wait $C || { cat /tmp/izoom-test.$$; exit 1; }; wait $D; rm -f /tmp/izoom-test.$$
# 升级可能改动表结构，先留一份备份（保留最近 10 份）
ssh -o BatchMode=yes "$HOST" "cd ~/$DIR"'  2>/dev/null && [ -f data/izoom.db ] && umask 077 && mkdir -p data/backup && sqlite3 data/izoom.db ".backup data/backup/$(date +%Y%m%d-%H%M%S).db" && ls -t data/backup/*.db | tail -n +11 | xargs rm -f || true'
deploy/scripts/sync.sh
ssh -o BatchMode=yes "$HOST" 'export PATH=/opt/homebrew/bin:$PATH; cd ~/'"$DIR"' && umask 077 && npm ci --omit=dev --workspace apps/server --include-workspace-root=false --no-audit --no-fund 2>&1 | tail -2 && (cd workers/captions && uv sync --frozen --quiet) && deploy/scripts/services.sh install'
