#!/bin/bash
# 在开发机上执行：测试、构建、同步到服务器、安装依赖并重启服务
set -euo pipefail
cd "$(dirname "$0")/../.."
HOST=${IZOOM_HOST:-macstudio}
# 默认部署正式环境；IZOOM_DIR=izoom-test 部署测试环境
DIR=${IZOOM_DIR:-izoom}
# 在服务器上对现有的数据库执行 db.mjs。它和 env.sh 都从这边传过去：那边可能还没有，或是旧的。还没有数据库时什么也不做
db() { ssh -o BatchMode=yes "$HOST" "cd ~/$DIR 2>/dev/null && [ -f data/izoom.db ] || exit 0
$(cat deploy/scripts/env.sh)
$1" < deploy/scripts/db.mjs; }
RUN='node --no-warnings --input-type=module -'
# 部署会中断会议：有人在开会就停下，确实要继续时加 FORCE=1。查不出来也停下
if [ -z "${FORCE:-}" ]; then
  LIVE=$(db "$RUN live data/izoom.db") || { echo "查不出有没有人在开会，没有部署"; exit 1; }
  [ -z "$LIVE" ] || { echo "有会议正在进行，没有部署：$LIVE"; exit 1; }
fi
npx tsc -p apps/server & A=$!; npx tsc -p apps/web & B=$!; npm test >/tmp/izoom-test.$$ 2>&1 & C=$!; npm run build >/dev/null & D=$!
wait $A; wait $B; wait $C || { cat /tmp/izoom-test.$$; exit 1; }; wait $D; rm -f /tmp/izoom-test.$$
# 升级可能改动表结构，先留一份备份（保留最近 10 份）
db 'umask 077; mkdir -p data/backup && '"$RUN"' backup data/izoom.db data/backup/$(date +%Y%m%d-%H%M%S).db && ls -t data/backup/*.db | tail -n +11 | xargs rm -f' || { echo "部署前备份失败，没有部署"; exit 1; }
deploy/scripts/sync.sh
ssh -o BatchMode=yes "$HOST" 'cd ~/'"$DIR"' && . deploy/scripts/env.sh && umask 077 && npm ci --omit=dev --workspace apps/server --include-workspace-root=false --no-audit --no-fund 2>&1 | tail -2 && { [ "$(uname)" != Darwin ] || (cd workers/captions && uv sync --frozen --quiet); } && deploy/scripts/services.sh install'
