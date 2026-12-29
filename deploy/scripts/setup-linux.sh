#!/bin/bash
# 在 Linux 服务器上准备运行环境：检查要用的命令，取来 LiveKit 和录制容器。可以重复执行，不需要 root
set -euo pipefail
cd "$(dirname "$0")/../.."
. deploy/scripts/env.sh
LIVEKIT=1.14.1
BIN=$HOME/.local/share/izoom/bin

missing=()
command -v redis-server >/dev/null || command -v valkey-server >/dev/null || missing+=("redis 或 valkey")
for c in caddy ffmpeg podman rsync openssl python3 lsof; do command -v "$c" >/dev/null || missing+=("$c"); done
# env.sh 只挑够新的，挑不到时 PATH 里的还是旧的
node -e 'const [a, b] = process.versions.node.split(".").map(Number); process.exit(a > 22 || (a === 22 && b >= 18) ? 0 : 1)' 2>/dev/null || missing+=("Node 22.18 以上")
if [ ${#missing[@]} -gt 0 ]; then printf '还缺：%s\n' "${missing[@]}"; echo "装好后再执行一次，装法见 docs/安装手册.md"; exit 1; fi

if [ "$("$BIN/livekit-server" --version 2>/dev/null | awk '{print $NF}')" != "$LIVEKIT" ]; then
  # 从官方镜像里取出程序。不从 GitHub 下载：国内常常连不上，而录制容器本来就要用镜像站
  from=$(podman create "docker.io/livekit/livekit-server:v$LIVEKIT"); trap 'podman rm "$from" >/dev/null' EXIT
  mkdir -p "$BIN" && podman cp "$from:/livekit-server" "$BIN/livekit-server"
  "$BIN/livekit-server" --version
fi
echo "LiveKit $LIVEKIT 已就绪"

IMAGE=$(sed -n 's/^ *image: *//p' deploy/egress/compose.yaml)
podman image exists "docker.io/$IMAGE" || podman pull "docker.io/$IMAGE"
echo "录制容器已就绪"

# 没有它，退出登录后服务会被一起停掉，开机也不会自己启动
[ "$(loginctl show-user "$USER" -p Linger --value 2>/dev/null)" = yes ] || loginctl enable-linger "$USER" || echo "请执行：sudo loginctl enable-linger $USER"
