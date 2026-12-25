#!/usr/bin/env node
// WAL 自动收缩：PRAGMA journal_size_limit 只能让 checkpoint 后截断到上限，
// 不会主动把 WAL 降到 0。这个脚本每天跑一次 TRUNCATE checkpoint，让 WAL 回到 0。
// 建议 cron: 每天 05:40（备份 05:30 之后、流量最低时段）
const { DatabaseSync } = require('node:sqlite');
const fs = require('fs');
const path = require('path');
const APP = path.resolve(__dirname, '../..');
const DB = path.join(APP, 'data', 'v2.db');
const LOG = path.join(APP, 'logs', 'wal-shrink.log');

function sz(p) { try { return fs.statSync(p).size; } catch (e) { return -1; } }
function log(s) {
  const line = '[' + new Date().toLocaleString('zh-CN', { hour12: false }) + '] ' + s;
  try { fs.appendFileSync(LOG, line + '\n'); } catch (e) {}
  console.log(line);
}

const before = sz(DB + '-wal');
if (before < 0) { log('WAL 不存在，跳过'); process.exit(0); }
if (before < 50 * 1024 * 1024) { log('WAL ' + (before / 1048576).toFixed(1) + 'MB，低于 50MB 不处理'); process.exit(0); }

let db;
try {
  db = new DatabaseSync(DB);
  db.exec('PRAGMA busy_timeout=60000');
  const r = db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get();
  const after = sz(DB + '-wal');
  if (r.busy) {
    log('TRUNCATE 被占用（busy=' + r.busy + '），WAL 仍 ' + (after / 1048576).toFixed(1) + 'MB，下轮再试');
  } else {
    log('收缩完成 ' + (before / 1048576).toFixed(1) + 'MB → ' + (after / 1048576).toFixed(1) + 'MB');
  }
} catch (e) {
  log('失败: ' + e.message);
} finally {
  try { db && db.close(); } catch (e) {}
}