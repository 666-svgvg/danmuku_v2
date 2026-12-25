#!/usr/bin/env bash
# 弹幕数据站 · 服务器版一键升级（只换代码，不动数据）
# 用法：  sudo bash deploy/upgrade.sh <新版本目录> [--dir <当前部署目录>] [--no-backup] [--no-restart]
#   在【当前部署目录】里执行（旧版的 deploy/upgrade.sh）；<新版本目录> = 新版仓库根目录（含 app/ lib/）。
#   旧版里没有 upgrade.sh 时：sudo bash <新版本目录>/deploy/upgrade.sh <新版本目录> --dir <当前部署目录>
#   不动：data/  app/config.json  app/admin.key  app/backups/  app/appdata/  logs/  backup/
set -euo pipefail

NEW=""; DIR_OPT=""; NO_BACKUP=0; NO_RESTART=0
while [ $# -gt 0 ]; do
  case "$1" in
    --dir) DIR_OPT="${2:-}"; shift 2 ;;
    --no-backup) NO_BACKUP=1; shift ;;
    --no-restart) NO_RESTART=1; shift ;;
    -h|--help) echo "用法: sudo bash deploy/upgrade.sh <新版本目录> [--dir <当前部署目录>] [--no-backup] [--no-restart]"; exit 0 ;;
    -*) echo "未知参数: $1"; exit 1 ;;
    *) [ -z "$NEW" ] && NEW="$1"; shift ;;
  esac
done
if [ -z "$NEW" ] || [ ! -d "$NEW" ]; then
  echo "用法: sudo bash deploy/upgrade.sh <新版本目录> [--dir <当前部署目录>] [--no-backup] [--no-restart]"; exit 1
fi
NEW="$(cd "$NEW" && pwd)"
if [ -n "$DIR_OPT" ]; then DIR="$(cd "$DIR_OPT" && pwd)"; else DIR="$(cd "$(dirname "$0")/.." && pwd)"; fi

for f in app/server.js app/index.js lib/archive.js; do
  if [ ! -f "$NEW/$f" ]; then echo "[!] $NEW 不像是新版本的仓库根目录（缺 $f）"; exit 1; fi
done
if [ "$NEW" = "$DIR" ]; then echo "[!] 新版本目录和当前部署目录是同一个：$DIR"; exit 1; fi

NODE_BIN="$(command -v node || true)"
if [ -z "$NODE_BIN" ]; then echo "[!] 找不到 node（需要 Node.js 24+）"; exit 1; fi
echo "[升级] 当前目录: $DIR"
echo "[升级] 新版本:   $NEW  (node $("$NODE_BIN" -v))"

# ---- 1) 升级前备份数据库（VACUUM INTO，WAL 下也一致）----
if [ "$NO_BACKUP" = "0" ] && [ -f "$DIR/data/v2.db" ]; then
  mkdir -p "$DIR/app/backups"
  DEST="$DIR/app/backups/pre-upgrade-$(date +%Y%m%d_%H%M%S).db"
  if BK_SRC="$DIR/data/v2.db" BK_DST="$DEST" "$NODE_BIN" -e 'const {DatabaseSync}=require("node:sqlite");const db=new DatabaseSync(process.env.BK_SRC,{readOnly:true});db.exec("PRAGMA busy_timeout=30000");db.exec("VACUUM INTO \x27"+String(process.env.BK_DST).replace(/\x27/g,"\x27\x27")+"\x27");db.close();'; then
    echo "[升级] 已备份数据库 -> $DEST"
  else
    echo "[!] 数据库备份失败，未做任何改动就退出（确认磁盘空间；确实要跳过可加 --no-backup）"; exit 1
  fi
else
  echo "[升级] 跳过数据库备份"
fi

# ---- 2) 覆盖代码文件（不碰 data/ config.json admin.key backups appdata logs backup）----
echo "[升级] 覆盖代码…"
for f in app/index.js app/server.js app/launcher.js app/package.json app/package-lock.json; do
  [ -f "$NEW/$f" ] && cp -a "$NEW/$f" "$DIR/$f"
done
for d in app/lib app/public lib tools deploy docs; do
  if [ -d "$NEW/$d" ]; then mkdir -p "$DIR/$d"; cp -a "$NEW/$d/." "$DIR/$d/"; fi
done
[ -f "$NEW/README.md" ] && cp -a "$NEW/README.md" "$DIR/README.md"
chmod +x "$DIR/deploy/upgrade.sh" "$DIR/deploy/serverctl.sh" "$DIR/deploy/install-server.sh" "$DIR/deploy/split-collector.sh" "$DIR/deploy/handover-collector.sh" 2>/dev/null || true
NEWVER="$("$NODE_BIN" -e 'try{console.log(require(process.argv[1]).version||"")}catch(e){console.log("")}' "$DIR/app/package.json" 2>/dev/null || true)"
echo "[升级] 代码已覆盖（新版本号: ${NEWVER:-未知}）"

# ---- 3) 依赖 ----
if command -v npm >/dev/null 2>&1; then
  ( cd "$DIR/app" && npm install --omit=dev --no-audit --no-fund >/dev/null 2>&1 ) && echo "[升级] npm install 完成" || echo "[!] npm install 失败：请手动 cd $DIR/app && npm install --omit=dev"
else
  echo "[!] 没找到 npm：若启动报缺模块，请手动 cd $DIR/app && npm install --omit=dev"
fi

# ---- 4) 语法检查 ----
for f in app/server.js app/index.js; do
  if ! "$NODE_BIN" --check "$DIR/$f"; then echo "[!] 语法检查失败：$f（未重启服务）；可用升级前文件回退"; exit 1; fi
done
echo "[升级] 语法检查通过"

# ---- 4.5) 已装「采集/消费分离」的：按新版本模板刷新两个 split unit（仍指向当前部署目录）----
if [ -f /etc/systemd/system/danmaku-split-collector.service ] && [ -f /etc/systemd/system/danmaku-split-consumer.service ]; then
  for u in danmaku-split-collector danmaku-split-consumer; do
    sed -e "s#/opt/danmaku-v2#$DIR#g" -e "s#/usr/bin/node#$NODE_BIN#g" "$DIR/deploy/$u.service" > "/etc/systemd/system/$u.service"
  done
  systemctl daemon-reload
  echo "[升级] 已按新版本刷新采集/消费分离的两个 unit 文件"
fi

# ---- 5) 重启 ----
if [ "$NO_RESTART" = "1" ]; then
  echo "[升级] --no-restart：请自己重启 danmaku-v2-web 以及 danmaku-v2-recorder（分离模式是 danmaku-split-consumer）"
elif command -v systemctl >/dev/null 2>&1 && systemctl list-unit-files 2>/dev/null | grep -q '^danmaku-v2-web'; then
  if systemctl list-unit-files 2>/dev/null | grep -q '^danmaku-split-consumer'; then
    # 分离模式：consumer 可随时重启（collector 不断、raw_frame 缓冲、按游标续上）；
    # collector 不能 systemctl restart（会断掉全部 WS 并重新拿 token），要换 collector 代码用 deploy/handover-collector.sh。
    systemctl restart danmaku-v2-web danmaku-split-consumer
    echo "[升级] 已重启 danmaku-v2-web / danmaku-split-consumer（collector 未动）"
    echo "[升级] 如果这一版改了 collector（app/lib/raw-collector-service.cjs 等）：等低峰跑 bash $DIR/deploy/handover-collector.sh（零断线；不要 systemctl restart collector）"
  else
    systemctl restart danmaku-v2-web danmaku-v2-recorder
    echo "[升级] 已重启 danmaku-v2-web / danmaku-v2-recorder"
  fi
  sleep 2
else
  echo "[升级] 未检测到 danmaku-v2-web 的 systemd 服务：请手动重启（或本次只是解压试用，无服务可重启）"
fi

# ---- 6) 验证 ----
if command -v curl >/dev/null 2>&1; then
  META="$(curl -fsS -m 5 http://127.0.0.1:8788/api/meta 2>/dev/null || true)"
  if [ -n "$META" ]; then
    echo "[升级] /api/meta -> $META"
    echo "[升级] 完成。管理页标题栏应显示 v${NEWVER:-?}"
  else
    echo "[升级] 提示：http://127.0.0.1:8788/api/meta 没取到（改过端口 / 服务还在启动 / --no-restart 时都可能）。请打开管理页确认版本号 v${NEWVER:-?}"
  fi
fi

# ---- 7) 提示：老库还没开 auto_vacuum=INCREMENTAL 时给一句建议（不自动跑，VACUUM 要挑低峰）----
if [ -f "$DIR/data/v2.db" ]; then
  AV="$("$NODE_BIN" -e 'try{const {DatabaseSync}=require("node:sqlite");const db=new DatabaseSync(process.argv[1],{readOnly:true});console.log(db.prepare("PRAGMA auto_vacuum").get().auto_vacuum);db.close();}catch(e){console.log("")}' "$DIR/data/v2.db" 2>/dev/null | tail -1 || true)"
  if [ "$AV" = "0" ]; then
    echo "[升级] 提示：这个库还没开 auto_vacuum=INCREMENTAL（老库）。建议低峰时跑一次（只跑一次、会 VACUUM 几十秒）："
    echo "        python3 $DIR/tools/运维/auto-vacuum-convert.py --apply"
  fi
fi
