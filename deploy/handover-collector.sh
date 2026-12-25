#!/usr/bin/env bash
# ★★ 定律：改 collector 代码 / 重启 collector 必须用本脚本（零断线 handover）★★
#   绝对不要用 `systemctl restart danmaku-split-collector` 来加载新代码 —— 那会断掉全部 WS 并重新拿 token（约 4 分钟无数据）。
#   机制：旧 collector 照常录 → 新 collector 慢慢拿 token → 逐房（认证 + 收到首帧）take 接管 → 旧 collector 见到被接管就放掉该房
#        → 全部交完旧进程自己退出。全程几乎零断线（每房重叠几秒，重复帧由 consumer 的跨 stream 去重挡掉）。
#   用法: bash deploy/handover-collector.sh [新代码的 app 目录]
#         （不给参数 = 用本部署目录的 app；即改完代码直接跑本脚本）
#   收尾（等 0 在播时）：sudo systemctl stop danmaku-split-collector-handover; sudo systemctl start danmaku-split-collector
set -euo pipefail
DIR="$(cd "$(dirname "$0")/.." && pwd)"
NEWAPP="$(readlink -f "${1:-$DIR/app}")"
CFG="$DIR/app/config.json"
STDIR="$DIR/logs/split"; mkdir -p "$STDIR"
HO="$STDIR/handover.json"
EPOCH=$(date +%s)
OWNER="handover-$EPOCH"
NODE_BIN="$(command -v node || true)"
[ -z "$NODE_BIN" ] && { echo "找不到 node"; exit 1; }
ROOMS="$("$NODE_BIN" -e 'const j=require(process.argv[1]);console.log((j.channels||[]).filter(c=>!c.recordingPaused).map(c=>c.room_id).join(","))' "$CFG")"
if [ -z "$ROOMS" ]; then echo "[handover] config.json 里没有可录制的频道，无需交接"; exit 0; fi
printf '{"epoch":"%s","taken":{}}' "$EPOCH" > "$HO"
echo "[handover] epoch=$EPOCH owner=$OWNER rooms=$(echo "$ROOMS" | tr ',' '\n' | wc -l) newapp=$NEWAPP"
sudo -n systemd-run --unit=danmaku-split-collector-handover --property=Restart=on-failure \
  --setenv=NODE_ENV=production --setenv=NODE_OPTIONS=--max-old-space-size=400 \
  "$NODE_BIN" "$NEWAPP/lib/raw-collector-service.cjs" \
    --db "$DIR/data/v2.db" --config "$CFG" --rooms "$ROOMS" \
    --status-file "$STDIR/handover-new-status.json" \
    --start-concurrency 1 --handover-owner 1 --accept-handover --epoch "$EPOCH" --handover-file "$HO" --owner "$OWNER"
echo "[handover] 新 collector 已起 (unit=danmaku-split-collector-handover)"
echo "[handover] 看进度: cat $HO ; systemctl is-active danmaku-split-collector (旧, 交完后应为 inactive)"
echo "[handover] 日志: journalctl -u danmaku-split-collector-handover -f | grep -E 'handover|FATAL'"
