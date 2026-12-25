#!/usr/bin/env bash
# 采集/消费分离（可选）· collector 启动脚本（由 danmaku-split-collector.service 调用）
# collector 只负责连 B站 WS，把原始帧写进 raw_frame；解析/入库/统计全部由 consumer（app/index.js, RAW_CONSUMER=1）做。
#
# ★★ 注意（定律）★★
#   本脚本 = 普通启动/重启（systemctl restart danmaku-split-collector）：会断掉全部 WS 并重新拿 token（全局限流 3 秒/个），
#   断开那段 B站不补发 → 房间多时要好几分钟无采集。只允许在「确定 0 在播」时用（首次接入 / 坏了必须重启）。
#   要零断线更新 collector 代码 → 用 deploy/handover-collector.sh（旧 collector 照常录，新 collector 逐房接管）。
set -euo pipefail
DIR="$(cd "$(dirname "$0")/.." && pwd)"
CFG="$DIR/app/config.json"
STDIR="$DIR/logs/split"
ST="$STDIR/collector-status.json"
HO="$STDIR/handover.json"
NODE_BIN="$(command -v node || true)"
[ -z "$NODE_BIN" ] && { echo "找不到 node"; exit 1; }
mkdir -p "$STDIR"
ROOMS="$("$NODE_BIN" -e 'const j=require(process.argv[1]);console.log((j.channels||[]).filter(c=>!c.recordingPaused).map(c=>c.room_id).join(","))' "$CFG")"
if [ -z "$ROOMS" ]; then echo "[split-collector] config.json 里没有可录制的频道：请先在 /admin 添加频道，再 sudo systemctl start danmaku-split-collector"; exit 0; fi
# 每次（重）启动先把交接控制文件清空（否则上一轮旧 taken 会让本进程立刻放房）
printf '{"epoch":"%s","taken":{}}' "$(date +%s)" > "$HO"
exec "$NODE_BIN" "$DIR/app/lib/raw-collector-service.cjs" \
  --db "$DIR/data/v2.db" --config "$CFG" --rooms "$ROOMS" \
  --status-file "$ST" --start-concurrency 8 \
  --accept-handover --handover-file "$HO" --owner "split-collector-$(date +%s)"
