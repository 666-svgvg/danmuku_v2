#!/usr/bin/env node
"use strict";
/**
 * 小步回收空闲页：auto_vacuum=INCREMENTAL 模式下的 PRAGMA incremental_vacuum(N)。
 * 上线。必须在 auto-vacuum-convert.py 完成转换之后才有意义。
 *
 * 为什么用 node：node:sqlite 的 SQLite 版本较新，一次调用能退 N 页；老版本 python3 的 sqlite 一次只能退 1 页。
 *
 * 用法：
 *   node incremental-vacuum.js [--pages 1000] [--apply]   # 不带 --apply 只打印(dry-run)
 * cron（建议 05:50，排在 05:30 备份 / 05:40 WAL 收缩 / 05:45 ledger-prune 之后）：
 *   50 5 * * * cd <项目目录> && node "tools/运维/incremental-vacuum.js" --pages 5000 --apply >> logs/incremental-vacuum.log 2>&1
 * 日志：logs/incremental-vacuum.log
 */
const { DatabaseSync } = require('node:sqlite');
const fs = require('fs');
const path = require('path');

const APP = path.resolve(__dirname, '../..');
const DB = path.join(APP, 'data', 'v2.db');
const LOGD = path.join(APP, 'logs', 'incremental-vacuum.log');

const args = process.argv.slice(2);
const APPLY = args.includes('--apply');
let PAGES = 1000;
if (args.includes('--pages')) PAGES = Number(args[args.indexOf('--pages') + 1]) || 1000;

function log(s) {
  const line = '[' + new Date().toLocaleString('zh-CN', { hour12: false }) + '] ' + s;
  try { fs.appendFileSync(LOGD, line + '\n'); } catch (e) {}
  console.log(line);
}

let db;
try {
  db = new DatabaseSync(DB);
  db.exec('PRAGMA busy_timeout=30000');
  const av = db.prepare('PRAGMA auto_vacuum').get().auto_vacuum;
  const before = db.prepare('PRAGMA freelist_count').get().freelist_count;
  const pc0 = db.prepare('PRAGMA page_count').get().page_count;
  if (Number(av) !== 2) { log('auto_vacuum=' + av + ' 不是 INCREMENTAL，跳过（先跑 auto-vacuum-convert.py）'); process.exit(0); }
  if (!before) { log('freelist=0 无空闲页，跳过（page_count=' + pc0 + '）'); process.exit(0); }
  const n = Math.min(PAGES, before);
  if (!APPLY) { log('dry-run: freelist=' + before + ' page_count=' + pc0 + ' 将回收 ' + n + ' 页'); process.exit(0); }
  const t0 = Date.now();
  db.exec('PRAGMA incremental_vacuum(' + n + ')');
  const ms = Date.now() - t0;
  const after = db.prepare('PRAGMA freelist_count').get().freelist_count;
  const pc1 = db.prepare('PRAGMA page_count').get().page_count;
  log('incremental_vacuum(' + n + ') done in ' + ms + 'ms: page_count ' + pc0 + ' -> ' + pc1 + ', freelist ' + before + ' -> ' + after);
} catch (e) {
  log('ERROR: ' + (e && e.message ? e.message : String(e)));
  process.exitCode = 1;
} finally {
  try { if (db) db.close(); } catch (e) {}
}
