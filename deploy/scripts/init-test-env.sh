#!/bin/bash
# 在服务器的 ~/izoom-test 里生成测试环境的 .env：端口、密钥和数据都与正式环境分开
set -euo pipefail
cd "$(dirname "$0")/../.."
[ "$(basename "$PWD")" = izoom-test ] || { echo "只能在 izoom-test 目录里执行"; exit 1; }
[ -f .env ] && { echo ".env 已存在，未改动"; exit 0; }
deploy/scripts/init-env.sh "${1:?缺少公网 IP}" "${2:?缺少网站地址}"
# -i.bak 这种写法 Mac 和 Linux 都认
sed -i.bak -e 's/^REDIS_PORT=.*/REDIS_PORT=6391/' -e 's/^SERVER_PORT=.*/SERVER_PORT=3101/' -e 's/^SITE_PORT=.*/SITE_PORT=8444/' .env
rm .env.bak
printf 'INSTANCE=izoom-test\nLIVEKIT_PORT=7890\nLIVEKIT_TCP_PORT=7891\nLIVEKIT_UDP_PORT=7892\nRECORDER_PORT=3181\nEGRESS_PORT=7981\n' >> .env
