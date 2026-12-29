#!/bin/bash
# 首次部署时生成 .env；已存在则不动。用法：init-env.sh <公网IP> <网站地址> [LiveKit 监听地址，逗号分隔]
set -euo pipefail
cd "$(dirname "$0")/../.."
[ -f .env ] && { echo ".env 已存在，未改动"; exit 0; }
umask 077
cat > .env <<EOF
PUBLIC_IP=${1:?缺少公网 IP}
LIVEKIT_BIND=${3:-127.0.0.1}
LIVEKIT_API_KEY=izoom$(openssl rand -hex 6)
LIVEKIT_API_SECRET=$(openssl rand -hex 32)
REDIS_PORT=6390
REDIS_PASSWORD=$(openssl rand -hex 24)
SERVER_PORT=3100
SITE_HOST=${2:?缺少网站地址}
SITE_BIND=$2
SITE_PORT=8443
EOF
# 有这个密钥才提供字幕，字幕只能在 Mac 上运行
[ "$(uname)" != Darwin ] || echo "INTERNAL_KEY=$(openssl rand -hex 32)" >> .env
echo "已生成 .env"
