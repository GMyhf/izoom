# 把 izoom 用到的命令放进 PATH。由其他脚本用 . 引入，bash 和 zsh 都能用
case $(uname) in
  Darwin) PATH=/opt/homebrew/bin:$PATH ;;
  *)
    # setup-linux.sh 把 LiveKit 放在这里，同一台机器上的几套环境共用
    PATH=$HOME/.local/share/izoom/bin:$PATH
    # 系统里可能有几个 Node，挑第一个够新的，旁边的 npm 也跟着用
    _node=$(which -a node 2>/dev/null | while read -r n; do
      "$n" -e 'const [a, b] = process.versions.node.split(".").map(Number); process.exit(a > 22 || (a === 22 && b >= 18) ? 0 : 1)' </dev/null && { echo "$n"; break; }
    done) || true
    [ -z "$_node" ] || PATH=${_node%/*}:$PATH
    # 通过 SSH 执行单条命令时不一定有它，systemctl --user 和 podman 都要用
    export XDG_RUNTIME_DIR="${XDG_RUNTIME_DIR:-/run/user/$(id -u)}" ;;
esac
export PATH
