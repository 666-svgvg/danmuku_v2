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
if [ -f package.json ]; then npm install --omit=dev || true; fi
for svc in recorder web; do
  sed -e "s#/opt/danmaku-v2#$DIR#g" -e "s#/usr/bin/node#$NODE_BIN#g" "$DIR/deploy/danmaku-v2-$svc.service" > "/etc/systemd/system/danmaku-v2-$svc.service"
done
systemctl daemon-reload
systemctl enable --now danmaku-v2-recorder danmaku-v2-web
echo "已安装并启动：danmaku-v2-recorder / danmaku-v2-web"
systemctl --no-pager --full status danmaku-v2-recorder danmaku-v2-web || true
echo "管理页: http://<服务器IP>:8788/setup   状态: bash deploy/serverctl.sh status"
