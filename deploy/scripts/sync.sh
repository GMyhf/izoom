#!/bin/bash
# 从开发机同步代码到 Studio；不碰对方的 .env 和 data/
# 默认是正式环境 ~/izoom；IZOOM_DIR=izoom-test 同步到测试环境
set -euo pipefail
cd "$(dirname "$0")/../.."
rsync -az --delete --exclude .git --exclude node_modules --exclude .venv --exclude __pycache__ \
  --exclude /.env --exclude /data ./ "${IZOOM_HOST:-macstudio}:${IZOOM_DIR:-izoom}/"
