#!/usr/bin/env node
/**
 * 漏录检测（ 新）
 *
 * 背景：有一场直播在开播时还没加入监控名单，完全没有采到弹幕原文。
 *   事后才发现「有场次统计、没归档块」。
 *
 * 判据：
 *   dm_session_stat 有弹幕数（>0）
 *   但 dm_blob 没有对应归档块
 *   → 说明统计过、数据却没归档 = 漏录/丢失
 *
 * 用法：
 *   node detect-missed.js            # 扫描并写 dm_missed 表 + 日志
 *   node detect-missed.js --dry-run  # 只看不写
 *   node detect-missed.js --days 30  # 扫更多天
 */
const fs = require('fs');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');

const ROOT = path.resolve(__dirname, '../..');
const DB = path.join(ROOT, 'data', 'v2.db');
const LOG = path.join(ROOT, 'logs', 'missed.log');

const args = process.argv.slice(2);
const DRY = args.includes('--dry-run');
const dayIdx = args.indexOf('--days');
const DAYS = dayIdx >= 0 ? Math.max(1, Number(args[dayIdx + 1]) || 30) : 30;

const db = new DatabaseSync(DB);
db.exec('PRAGMA busy_timeout=60000');

function log(msg) {
  const line = '[' + new Date().toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' }) + '] ' + msg;
  console.log(line);
  try { fs.appendFileSync(LOG, line + '\n'); } catch (e) {}
}

db.exec(`CREATE TABLE IF NOT EXISTS dm_missed (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id TEXT NOT NULL,
  uid INTEGER NOT NULL,
  uname TEXT,
  day TEXT NOT NULL,
  danmaku_count INTEGER DEFAULT 0,
  found_ms INTEGER NOT NULL,
  resolved INTEGER DEFAULT 0,
  note TEXT
)`);

const since = Date.now() - DAYS * 86400000;

const rows = db.prepare(`
  SELECT l.session_id, l.uid, c.uname,
         date(l.start_ms/1000,'unixepoch','+8 hours') AS day,
         t.danmaku_count
  FROM live_session l
  JOIN dm_session_stat t ON t.skey = (SELECT skey FROM session_map sm WHERE sm.session_id = l.session_id)
  LEFT JOIN channel c ON c.uid = l.uid
  WHERE l.session_id NOT LIKE 'off-%'
    AND COALESCE(t.danmaku_count,0) > 0
    AND l.start_ms >= ?
    AND NOT EXISTS (SELECT 1 FROM dm_blob b WHERE b.skey = t.skey)
  ORDER BY l.start_ms DESC
`).all(since);

log(`扫描近 ${DAYS} 天：漏录 ${rows.length} 场`);

if (!DRY && rows.length) {
  const findOne = db.prepare('SELECT id, note FROM dm_missed WHERE session_id=?');
  for (const r of rows) {
    const ex = findOne.get(r.session_id);
    if (ex) {
      db.prepare('UPDATE dm_missed SET danmaku_count=?, found_ms=? WHERE id=?')
        .run(r.danmaku_count, Date.now(), ex.id);
    } else {
      db.prepare(`INSERT INTO dm_missed (session_id, uid, uname, day, danmaku_count, found_ms, resolved, note)
        VALUES (?,?,?,?,?,?,0,'有场次统计但无归档块（弹幕原文没采到）')`)
        .run(r.session_id, r.uid, r.uname || null, r.day, r.danmaku_count, Date.now());
    }
  }
}

for (const r of rows.slice(0, 20)) {
  log(`  ${r.day} ${r.uname || r.uid}  弹幕 ${r.danmaku_count} 条  ${r.session_id}`);
}

if (!rows.length) log('无漏录');

db.close();
