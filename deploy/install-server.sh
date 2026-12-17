#!/usr/bin/env bash
# 服务器版一键安装：把本仓库的两个进程交给 systemd（开机自启 + 挂了自动拉起）
# 用法（在仓库根目录或任意目录执行）： sudo bash deploy/install-server.sh
set -euo pipefail
DIR="$(cd "$(dirname "$0")/.." && pwd)"
NODE_BIN="$(command -v node || true)"
if [ -z "$NODE_BIN" ]; then echo "未找到 node，请先安装 Node.js 24+"; exit 1; fi
NODE_VER="$("$NODE_BIN" -v | sed 's/^v//;s/\..*//')"
if [ "$NODE_VER" -lt 24 ]; then echo "需要 Node.js 24+，当前 $("$NODE_BIN" -v)"; exit 1; fi
echo "项目目录: $DIR  Node: $NODE_BIN $("$NODE_BIN" -v)"
cd "$DIR/app"
if [ -f package.json ]; then npm install --omit=dev; fi
mkdir -p "$DIR/data" "$DIR/logs"
for svc in recorder web; do
  sed -e "s#/opt/danmaku-v2#$DIR#g" -e "s#/usr/bin/node#$NODE_BIN#g" "$DIR/deploy/danmaku-v2-$svc.service" > "/etc/systemd/system/danmaku-v2-$svc.service"
done
systemctl daemon-reload
systemctl enable --now danmaku-v2-recorder danmaku-v2-web

# 定时任务：日报聚合（付费数据）、日志轮转、头像刷新、重启历史
if [ -d /etc/cron.d ]; then
  cat > /etc/cron.d/danmaku-v2 <<EOF
SHELL=/bin/bash
PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
10 0,2 * * * root cd $DIR && $NODE_BIN tools/数据修复/run-daily-agg.js >> $DIR/logs/daily-agg.log 2>&1
0 8 * * * root cd $DIR && $NODE_BIN tools/数据修复/run-daily-agg.js --force >> $DIR/logs/daily-agg.log 2>&1
30 4 * * * root cd $DIR && $NODE_BIN tools/运维/log-rotate.js >> $DIR/logs/log-rotate.log 2>&1
10 5 * * * root cd $DIR && $NODE_BIN tools/运维/refresh-avatars.js >> $DIR/logs/avatar-refresh.log 2>&1
15 * * * * root cd $DIR && $NODE_BIN tools/运维/restart-history.js >> $DIR/logs/restart-history.log 2>&1
EOF
  chmod 644 /etc/cron.d/danmaku-v2
  echo "已写入定时任务 /etc/cron.d/danmaku-v2（日报聚合/日志轮转/头像刷新/重启历史）"
else
  echo "提示：未找到 /etc/cron.d，请手动配置定时任务（见 docs/部署指南-服务器版.md）"
fi

echo "已安装并启动：danmaku-v2-recorder / danmaku-v2-web"
systemctl --no-pager --full status danmaku-v2-recorder danmaku-v2-web || true
echo "管理页: http://<服务器IP>:8788/admin （首次打开会显示登录口令，见 $DIR/app/admin.key）  状态: bash deploy/serverctl.sh status"
