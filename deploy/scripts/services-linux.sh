#!/bin/bash
# services.sh 的 Linux 版：用 systemd 的用户服务管理，录制容器用 Podman。由 services.sh 转过来，用法相同
set -euo pipefail
cd "$(dirname "$0")/../.."
. deploy/scripts/env.sh
ROOT=$PWD; UNITS=$HOME/.config/systemd/user
INSTANCE=$(sed -n 's/^INSTANCE=//p' .env); INSTANCE=${INSTANCE:-izoom}
NAMES=(redis livekit server caddy)
mkdir -p data/log "$UNITS"; chmod 700 data
ctl() { systemctl --user "$@"; }
units() { local n; for n in "$@"; do printf '%s ' "$INSTANCE-$n.service"; done; }
bin() { local c; for c in "$@"; do command -v "$c" && return; done; echo "缺少 $1，先执行 deploy/scripts/setup-linux.sh" >&2; return 1; }

unit() { # 名称 命令；其余的 [Service] 设置从标准输入读
  { cat <<UNIT
[Unit]
Description=$INSTANCE $1
StartLimitIntervalSec=0
[Service]
WorkingDirectory=$ROOT
Environment=PATH=$PATH
ExecStart=$2
StandardOutput=append:$ROOT/data/log/$1.log
StandardError=append:$ROOT/data/log/$1.log
UNIT
    cat; } > "$UNITS/$INSTANCE-$1.service"
}
# 有人开会时 LiveKit 会拖延退出，最多等 20 秒
resident() { unit "$@" <<UNIT
Restart=always
RestartSec=2
TimeoutStopSec=20
[Install]
WantedBy=default.target
UNIT
}
egress() { # 直接用宿主机的网络，才能访问只听 127.0.0.1 的 Redis、LiveKit 和合成页面
  local name=$INSTANCE-egress podman image
  podman=$(bin podman); image=docker.io/$(sed -n 's/^ *image: *//p' deploy/egress/compose.yaml)
  mkdir -p data/program
  # 容器里的用户是 1001，对应成当前用户，录下的文件后端才能删
  unit egress "$podman run --rm --name $name --network host --userns keep-id:uid=1001,gid=0 --cap-add SYS_ADMIN --shm-size 1g --log-driver none -e EGRESS_CONFIG_FILE=/etc/izoom/egress.yaml -v $ROOT/data/etc/egress.yaml:/etc/izoom/egress.yaml:ro,z -v $ROOT/data/program:/out:z $image" <<UNIT
ExecStartPre=-$podman rm -f -i $name
ExecStop=$podman stop -i -t 15 $name
Restart=always
RestartSec=5
TimeoutStopSec=30
[Install]
WantedBy=default.target
UNIT
}

stop() { ctl stop "$INSTANCE-guard.timer" $(units guard "${NAMES[@]}") 2>/dev/null || true; }
start() { ctl start $(units "${NAMES[@]}"); }
# 最后才启动值守，免得它把正在启动的服务当成故障
guard() { ctl start "$INSTANCE-guard.timer"; }
status() {
  local n; for n in "${NAMES[@]}" egress guard; do
    printf '%-10s %s\n' "$n" "$(ctl show "$INSTANCE-$n.service" -p ActiveState,SubState,MainPID,ExecMainStatus 2>/dev/null | paste -sd' ')"
  done
}
case ${1:-} in
  install)
    python3 deploy/scripts/render.py
    # 分开赋值：写在参数里的话，缺了命令也不会停下
    redis=$(bin redis-server valkey-server); livekit=$(bin livekit-server); node=$(bin node); caddy=$(bin caddy)
    resident redis "$redis $ROOT/data/etc/redis.conf"
    resident livekit "$livekit --config $ROOT/data/etc/livekit.yaml"
    resident server "$node --env-file=$ROOT/.env $ROOT/apps/server/src/main.ts"
    resident caddy "$caddy run --config $ROOT/data/etc/Caddyfile --adapter caddyfile"
    egress
    unit guard "$node --no-warnings --env-file=$ROOT/.env $ROOT/apps/server/src/guard-main.ts" <<< 'Type=oneshot'
    cat > "$UNITS/$INSTANCE-guard.timer" <<UNIT
[Unit]
Description=$INSTANCE 值守，每 5 分钟一次
[Timer]
OnActiveSec=0
OnUnitActiveSec=5min
[Install]
WantedBy=timers.target
UNIT
    ctl daemon-reload
    ctl enable --quiet $(units "${NAMES[@]}" egress) "$INSTANCE-guard.timer"
    # 录制容器的配置是挂载进去的，变了要重启才生效
    stop; start; ctl restart "$INSTANCE-egress.service"; sleep 3; guard; sleep 2; status ;;
  restart) stop; start; sleep 3; guard; sleep 2; status ;;
  stop) stop ;;
  status) status ;;
  *) echo "用法：deploy/scripts/services.sh install|restart|stop|status"; exit 1 ;;
esac
