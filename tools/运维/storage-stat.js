#!/usr/bin/env node
/**
 * 存储统计缓存（管理后台「存储状态」用）
 *
 * 背景：storage 接口原来每次打开都要实时全表扫，
 *   dm_blob COUNT+SUM(n_items) 2171ms、dm_user_pos SUM(LENGTH(pos)) 1488ms，
 *   合计 4 秒。加索引没用（COUNT 要扫全表，LENGTH 要读实际内容）。
 *
 * 做法：每天算一次写进 stats_cache 表，接口直接读，几十毫秒。
 *
 * 用法：
 *   node storage-stat.js          # 计算并写入
 *   node storage-stat.js --show   # 只看当前缓存内容
 */
const fs = require('fs');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');

const DB = process.env.DB_PATH || path.join(__dirname, '../../data/v2.db');
const db = new DatabaseSync(DB);
db.exec('PRAGMA busy_timeout=30000');   // 写 stats_cache 撞锁时等 30s

db.exec(`CREATE TABLE IF NOT EXISTS stats_cache (
  k TEXT PRIMARY KEY,
  v REAL NOT NULL,
  updated_ms INTEGER NOT NULL
)`);

if (process.argv.includes('--show')) {
  const rows = db.prepare('SELECT k, v, updated_ms FROM stats_cache ORDER BY k').all();
  if (!rows.length) { console.log('缓存为空'); process.exit(0); }
  const at = new Date(rows[0].updated_ms).toLocaleString('zh-CN', { hour12: false });
  console.log('统计时间: ' + at);
  rows.forEach(function (r) { console.log('  ' + r.k.padEnd(22) + r.v); });
  process.exit(0);
}

const one = function (sql) {
  try { return db.prepare(sql).get() || {}; } catch (e) { return {}; }
};

const t0 = Date.now();
const blob = one('SELECT COUNT(*) n, COALESCE(SUM(n_items),0) items, COALESCE(SUM(LENGTH(payload)),0) bytes FROM dm_blob');
const hot = one('SELECT COUNT(*) n FROM dm_hot');
const smap = one('SELECT COUNT(*) n FROM session_map');
const sstat = one('SELECT COUNT(*) n FROM dm_session_stat');
const pos = one('SELECT COUNT(*) n, COALESCE(SUM(n),0) p, COALESCE(SUM(LENGTH(pos)),0) bytes FROM dm_user_pos');
const mu = one('SELECT COUNT(*) n FROM dm_month_user');

const now = Date.now();
const up = db.prepare('INSERT OR REPLACE INTO stats_cache (k, v, updated_ms) VALUES (?,?,?)');
const set = function (k, v) { up.run(k, Number(v) || 0, now); };

set('blob_blocks', blob.n);
set('blob_items', blob.items);
set('blob_bytes', blob.bytes);
set('hot_rows', hot.n);
set('session_map_rows', smap.n);
set('session_stat_rows', sstat.n);
set('pos_users', pos.n);
set('pos_positions', pos.p);
set('pos_bytes', pos.bytes);
set('month_users', mu.n);
set('updated_ms', now);

console.log('[OK] 存储统计已更新，耗时 ' + (Date.now() - t0) + 'ms');
console.log('  弹幕块 ' + blob.n + ' 个 / ' + blob.items + ' 条 / ' + Math.round(blob.bytes / 1048576) + 'MB');
console.log('  倒排 ' + pos.n + ' 用户 / ' + pos.p + ' 位置');
console.log('  场次 ' + smap.n + ' / 有统计 ' + sstat.n);
db.close();
