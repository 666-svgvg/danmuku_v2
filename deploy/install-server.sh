#!/usr/bin/env bash
# 服务器版一键安装：把本仓库的进程交给 systemd（开机自启 + 挂了自动拉起）
# 用法（在仓库根目录或任意目录执行）： sudo bash deploy/install-server.sh
#   加 --split = 采集/消费分离模式：danmaku-split-collector（连 WS 写 raw_frame）+ danmaku-split-consumer（业务逻辑）
#              代替单进程 danmaku-v2-recorder（两者不要同时开，会重复录同一场）
set -euo pipefail
SPLIT=0
for a in "$@"; do
  case "$a" in
    --split) SPLIT=1 ;;
    -h|--help) echo "用法: sudo bash deploy/install-server.sh [--split]"; echo "  --split  采集/消费分离模式（collector + consumer，代替单进程 recorder）"; exit 0 ;;
    *) echo "未知参数: $a（可用 --split 或 --help）"; exit 1 ;;
  esac
done
DIR="$(cd "$(dirname "$0")/.." && pwd)"
NODE_BIN="$(command -v node || true)"
if [ -z "$NODE_BIN" ]; then echo "未找到 node，请先安装 Node.js 24+"; exit 1; fi
NODE_VER="$("$NODE_BIN" -v | sed 's/^v//;s/\..*//')"
if [ "$NODE_VER" -lt 24 ]; then echo "需要 Node.js 24+，当前 $("$NODE_BIN" -v)"; exit 1; fi
echo "项目目录: $DIR  Node: $NODE_BIN $("$NODE_BIN" -v)"
cd "$DIR/app"
if [ -f package.json ]; then npm install --omit=dev; fi
mkdir -p "$DIR/data" "$DIR/logs"
if [ "$SPLIT" = "1" ]; then
  mkdir -p "$DIR/logs/split"
  sed -e "s#/opt/danmaku-v2#$DIR#g" -e "s#/usr/bin/node#$NODE_BIN#g" "$DIR/deploy/danmaku-v2-web.service" > "/etc/systemd/system/danmaku-v2-web.service"
  for u in danmaku-split-collector danmaku-split-consumer; do
    sed -e "s#/opt/danmaku-v2#$DIR#g" -e "s#/usr/bin/node#$NODE_BIN#g" "$DIR/deploy/$u.service" > "/etc/systemd/system/$u.service"
  done
  systemctl daemon-reload
  systemctl disable --now danmaku-v2-recorder 2>/dev/null || true
  systemctl enable --now danmaku-split-collector danmaku-split-consumer danmaku-v2-web
else
  for svc in recorder web; do
    sed -e "s#/opt/danmaku-v2#$DIR#g" -e "s#/usr/bin/node#$NODE_BIN#g" "$DIR/deploy/danmaku-v2-$svc.service" > "/etc/systemd/system/danmaku-v2-$svc.service"
  done
  systemctl daemon-reload
  systemctl enable --now danmaku-v2-recorder danmaku-v2-web
fi

# 定时任务：日报聚合（付费数据）、流水集中度、存储统计、漏录检测、倒排合并、日志轮转、头像刷新、重启历史、每日备份
if [ -d /etc/cron.d ]; then
  cat > /etc/cron.d/danmaku-v2 <<EOF
SHELL=/bin/bash
PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
10 0,2 * * * root cd $DIR && $NODE_BIN tools/数据修复/run-daily-agg.js >> $DIR/logs/daily-agg.log 2>&1
0 8 * * * root cd $DIR && $NODE_BIN tools/数据修复/run-daily-agg.js --force >> $DIR/logs/daily-agg.log 2>&1
15 5 * * * root cd $DIR && $NODE_BIN tools/calc-pay-concentration.js >> $DIR/logs/pay-concentration.log 2>&1
40 4 * * * root cd $DIR && $NODE_BIN tools/运维/storage-stat.js >> $DIR/logs/storage-stat.log 2>&1
30 6 * * * root cd $DIR && $NODE_BIN tools/运维/detect-missed.js >> $DIR/logs/missed.log 2>&1
25 * * * * root cd $DIR && $NODE_BIN tools/数据修复/pos-merge-cron.js >> $DIR/logs/pos-merge.log 2>&1
10 0 * * * root cd $DIR && $NODE_BIN tools/数据修复/archive-off.js --day $(date -d yesterday +\%Y\%m\%d) >> $DIR/logs/archive-off.log 2>&1
5 * * * * root cd $DIR && $NODE_BIN tools/数据修复/sc-index.js --build >> $DIR/logs/sc-index.log 2>&1
35 * * * * root cd $DIR && $NODE_BIN tools/数据修复/gift-index-incr.js >> $DIR/logs/gift-index.log 2>&1
20 5 * * * root cd $DIR && $NODE_BIN tools/运维/snapshot-downsample.js >> $DIR/logs/snapshot-downsample.log 2>&1
40 5 * * * root cd $DIR && $NODE_BIN tools/运维/wal-shrink.js >> $DIR/logs/wal-shrink.log 2>&1
45 5 * * * root cd $DIR && python3 tools/运维/ledger-prune.py --apply >> $DIR/logs/ledger-prune.log 2>&1
50 5 * * * root cd $DIR && $NODE_BIN tools/运维/incremental-vacuum.js --pages 5000 --apply >> $DIR/logs/incremental-vacuum.log 2>&1
30 4 * * * root cd $DIR && $NODE_BIN tools/运维/log-rotate.js >> $DIR/logs/log-rotate.log 2>&1
10 5 * * * root cd $DIR && $NODE_BIN tools/运维/refresh-avatars.js >> $DIR/logs/avatar-refresh.log 2>&1
15 * * * * root cd $DIR && $NODE_BIN tools/运维/restart-history.js >> $DIR/logs/restart-history.log 2>&1
30 5 * * * root cd $DIR && $NODE_BIN tools/备份/backup-v2.js >> $DIR/logs/backup.log 2>&1
EOF
  chmod 644 /etc/cron.d/danmaku-v2
  echo "已写入定时任务 /etc/cron.d/danmaku-v2（日报聚合/流水集中度/存储统计/漏录检测/倒排合并/日志轮转/头像刷新/重启历史/每日备份）"
else
  echo "提示：未找到 /etc/cron.d，请手动配置定时任务（见 docs/部署指南-服务器版.md）"
fi

if [ "$SPLIT" = "1" ]; then
  echo "已安装并启动（采集/消费分离模式）：danmaku-split-collector / danmaku-split-consumer / danmaku-v2-web"
  systemctl --no-pager --full status danmaku-split-collector danmaku-split-consumer danmaku-v2-web || true
  echo "提示：改 collector 代码 / 更新 collector 要零断线 → bash $DIR/deploy/handover-collector.sh（不要 systemctl restart danmaku-split-collector）"
  echo "提示：若 config.json 里还没有频道，collector 会先正常退出 —— 在 /admin 添加频道后执行: sudo systemctl start danmaku-split-collector"
else
  echo "已安装并启动：danmaku-v2-recorder / danmaku-v2-web"
  systemctl --no-pager --full status danmaku-v2-recorder danmaku-v2-web || true
fi
echo "管理页: http://<服务器IP>:8788/admin （首次打开会显示登录口令，见 $DIR/app/admin.key）  状态: bash deploy/serverctl.sh status"
