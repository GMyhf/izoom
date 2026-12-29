#!/bin/bash
# 用一份备份换掉现在的数据库。在 Studio 上执行：deploy/scripts/restore.sh data/backup/daily/izoom-2026-12-29.db.gz
# 换下来的数据库会留在 data/backup/before-restore-<时间>/，恢复错了可以再换回来
set -euo pipefail
FROM=$(cd "$(dirname "${1:?用法：$0 <备份文件>}")" && pwd)/$(basename "$1")
cd "$(dirname "$0")/../.."
umask 077
count() { sqlite3 -readonly "$1" "SELECT '账号 ' || (SELECT COUNT(*) FROM users) || '，会议 ' || (SELECT COUNT(*) FROM meetings) || '，文字稿 ' || (SELECT COUNT(*) FROM transcript) || ' 句，录像 ' || (SELECT COUNT(*) FROM recordings)" 2>/dev/null || echo 读不出来; }

NEW=data/restoring.db
trap 'rm -f "$NEW" "$NEW-wal" "$NEW-shm"' EXIT
case $FROM in *.gz) gunzip -c "$FROM" > "$NEW" ;; *) cp "$FROM" "$NEW"; [ ! -e "$FROM-wal" ] || cp "$FROM-wal" "$NEW-wal" ;; esac
[ "$(sqlite3 "$NEW" 'PRAGMA integrity_check')" = ok ] || { echo "这份备份已损坏，没有改动任何东西"; exit 1; }
# 把还没合并的写入并进主文件，下面只搬这一个文件
sqlite3 "$NEW" 'PRAGMA journal_mode = DELETE' >/dev/null
echo "现在的：$(count data/izoom.db)"
echo "备份里：$(count "$NEW")"
LIVE=$(sqlite3 -readonly data/izoom.db "SELECT title FROM meetings WHERE status = 'live'" 2>/dev/null || true)
[ -z "$LIVE" ] || [ -n "${FORCE:-}" ] || { echo "有会议正在进行，没有恢复：$LIVE"; exit 1; }
if [ -z "${YES:-}" ]; then read -r -p "用备份换掉现在的数据库？服务会中断约半分钟。输入 yes 继续：" ok; [ "$ok" = yes ] || { echo 已取消; exit 1; }; fi

deploy/scripts/services.sh stop
# 后端退出后才能动文件
for _ in $(seq 40); do lsof -t data/izoom.db >/dev/null 2>&1 || break; sleep 0.5; done
OLD=data/backup/before-restore-$(date +%Y%m%d-%H%M%S); mkdir -p "$OLD"
for f in data/izoom.db data/izoom.db-wal data/izoom.db-shm; do [ ! -e "$f" ] || mv "$f" "$OLD/"; done
mv "$NEW" data/izoom.db
deploy/scripts/services.sh restart
echo "已恢复。换下来的数据库在 $OLD"
