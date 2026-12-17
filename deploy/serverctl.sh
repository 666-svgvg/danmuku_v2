#!/usr/bin/env bash
# 服务器版服务控制：bash deploy/serverctl.sh <status|start|stop|restart|logs> [all|web|recorder]
set -euo pipefail
ACT="${1:-status}"; TGT="${2:-all}"
case "$TGT" in web) SVC="danmaku-v2-web";; recorder) SVC="danmaku-v2-recorder";; all) SVC="danmaku-v2-web danmaku-v2-recorder";; *) echo "未知目标: $TGT（可用 all|web|recorder）"; exit 1;; esac
case "$ACT" in
  status) systemctl --no-pager --full status $SVC || true ;;
  start) systemctl start $SVC ;;
  stop) systemctl stop $SVC ;;
  restart) systemctl restart $SVC ;;
  logs) journalctl -u ${SVC%% *} -f ;;
  *) echo "未知操作: $ACT（可用 status|start|stop|restart|logs）"; exit 1 ;;
esac
