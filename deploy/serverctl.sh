#!/usr/bin/env bash
# 服务器版服务控制：bash deploy/serverctl.sh <status|start|stop|restart|logs> [all|web|recorder|collector]
#   单进程模式：all = web + recorder
#   采集/消费分离模式（装过 danmaku-split-consumer 时自动识别）：all = web + consumer；recorder 等同 consumer
set -euo pipefail
ACT="${1:-status}"; TGT="${2:-all}"
SPLIT=0
if command -v systemctl >/dev/null 2>&1 && systemctl list-unit-files 2>/dev/null | grep -q '^danmaku-split-consumer'; then SPLIT=1; fi
if [ "$SPLIT" = "1" ]; then REC="danmaku-split-consumer"; ALL="danmaku-v2-web danmaku-split-consumer"; else REC="danmaku-v2-recorder"; ALL="danmaku-v2-web danmaku-v2-recorder"; fi
case "$TGT" in
  web) SVC="danmaku-v2-web" ;;
  recorder|consumer) SVC="$REC" ;;
  collector) SVC="danmaku-split-collector" ;;
  all) SVC="$ALL" ;;
  *) echo "未知目标: $TGT（可用 all|web|recorder|collector）"; exit 1 ;;
esac
if [ "$TGT" = "collector" ] && [ "$SPLIT" != "1" ]; then echo "当前不是采集/消费分离模式（没有 danmaku-split-collector 这个服务）"; exit 1; fi
if [ "$TGT" = "collector" ] && { [ "$ACT" = "restart" ] || [ "$ACT" = "stop" ]; }; then
  echo "[!] 注意：普通 restart/stop collector 会断掉全部 WS 并重新拿 token（几分钟无采集）。"
  echo "    零断线更新 collector 代码请用: bash $(cd "$(dirname "$0")" && pwd)/handover-collector.sh"
fi
case "$ACT" in
  status) systemctl --no-pager --full status $SVC || true ;;
  start) systemctl start $SVC ;;
  stop) systemctl stop $SVC ;;
  restart) systemctl restart $SVC ;;
  logs) journalctl -u ${SVC%% *} -f ;;
  *) echo "未知操作: $ACT（可用 status|start|stop|restart|logs）"; exit 1 ;;
esac
