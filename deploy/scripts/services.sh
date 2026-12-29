#!/bin/bash
# 管理 izoom 自己的 launchd 服务。用法：services.sh install|restart|stop|status
set -euo pipefail
cd "$(dirname "$0")/../.."
[ "$(uname)" = Darwin ] || exec deploy/scripts/services-linux.sh "$@"
ROOT=$PWD; BIN=/opt/homebrew/bin; DOMAIN=gui/$(id -u); AGENTS=$HOME/Library/LaunchAgents
INSTANCE=$(sed -n 's/^INSTANCE=//p' .env); INSTANCE=${INSTANCE:-izoom}
NAMES=(redis livekit server caddy)
# 字幕进程要先装好 Python 环境（deploy.sh 会装）
[ ! -x workers/captions/.venv/bin/python ] || NAMES+=(captions)
mkdir -p data/log "$AGENTS"; chmod 700 data

# 值守：每 5 分钟运行一次，做完就退出，所以和常驻服务分开管理
GUARD=$DOMAIN/$INSTANCE.guard
RESIDENT='<key>RunAtLoad</key><true/><key>KeepAlive</key><true/>'
PERIODIC='<key>RunAtLoad</key><true/><key>StartInterval</key><integer>300</integer>'

plist() { # 名称 命令 参数...
  local name=$1 when=${WHEN:-$RESIDENT}; shift
  { cat <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>Label</key><string>$INSTANCE.$name</string>
<key>WorkingDirectory</key><string>$ROOT</string>
$when
<key>StandardOutPath</key><string>$ROOT/data/log/$name.log</string>
<key>StandardErrorPath</key><string>$ROOT/data/log/$name.log</string>
<key>ProgramArguments</key><array>
EOF
    for a in "$@"; do echo "<string>$a</string>"; done
    echo "</array></dict></plist>"; } > "$AGENTS/$INSTANCE.$name.plist"
}
stop() { launchctl bootout "$GUARD" 2>/dev/null || true; for n in "${NAMES[@]}"; do launchctl bootout "$DOMAIN/$INSTANCE.$n" 2>/dev/null || true; done; }
# 最后才启动值守，免得它和正在启动的服务、正在重建的容器抢着做
guard() { for _ in $(seq 20); do launchctl bootstrap "$DOMAIN" "$AGENTS/$INSTANCE.guard.plist" 2>/dev/null && return; sleep 1; done; echo "$INSTANCE.guard 启动失败" >&2; exit 1; }
# 有人开会时 LiveKit 会拖延退出，launchd 最多等 20 秒才强制结束，所以这里要多等一会儿
start() { local n ok; for n in "${NAMES[@]}"; do ok=
  for _ in $(seq 40); do launchctl bootstrap "$DOMAIN" "$AGENTS/$INSTANCE.$n.plist" 2>/dev/null && { ok=1; break; }; sleep 1; done
  [ -n "$ok" ] || { echo "$INSTANCE.$n 启动失败" >&2; exit 1; }; done; }
status() { for n in "${NAMES[@]}"; do
  printf '%-10s ' "$n"; launchctl print "$DOMAIN/$INSTANCE.$n" 2>/dev/null | awk '/^\tstate|^\tpid|last exit code/{printf "%s ", $0} END{print ""}'; done
  printf '%-10s ' guard; launchctl print "$GUARD" 2>/dev/null | awk '/^\truns|last exit code/{printf "%s ", $0} END{print ""}'; }
egress() { # 录制容器；Docker 没开时只提醒，不影响开会
  export DOCKER_HOST=unix://$HOME/.docker/run/docker.sock
  mkdir -p data/program
  if "$BIN/docker" info >/dev/null 2>&1; then "$BIN/docker" compose -p "$INSTANCE" -f deploy/egress/compose.yaml up -d "$@" 2>&1 | tail -1
  else echo "Docker 没有运行：录制和直播不可用。打开 Docker Desktop 后重新执行 $0 install" >&2; fi
}
case ${1:-} in
  install)
    # 旧环境没有这个密钥，补上
    grep -q '^INTERNAL_KEY=.' .env || echo "INTERNAL_KEY=$(openssl rand -hex 32)" >> .env
    python3 deploy/scripts/render.py
    plist redis "$BIN/redis-server" "$ROOT/data/etc/redis.conf"
    plist livekit "$BIN/livekit-server" --config "$ROOT/data/etc/livekit.yaml"
    plist server "$BIN/node" --env-file="$ROOT/.env" "$ROOT/apps/server/src/main.ts"
    plist caddy "$BIN/caddy" run --config "$ROOT/data/etc/Caddyfile" --adapter caddyfile
    [ ! -x workers/captions/.venv/bin/python ] || plist captions "$ROOT/workers/captions/.venv/bin/python" -u "$ROOT/workers/captions/main.py"
    WHEN=$PERIODIC plist guard "$BIN/node" --no-warnings --env-file="$ROOT/.env" "$ROOT/apps/server/src/guard-main.ts"
    # 配置是挂载进容器的，内容变了也要重建才生效
    stop; start; egress --force-recreate; guard; sleep 2; status ;;
  restart) stop; start; guard; sleep 2; status ;;
  stop) stop ;;
  status) status ;;
  *) echo "用法：$0 install|restart|stop|status"; exit 1 ;;
esac
