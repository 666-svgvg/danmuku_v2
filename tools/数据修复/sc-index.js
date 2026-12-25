#!/usr/bin/env node
/**
 * SC 索引表：把每场的 Super Chat 抽成小表，查询时不用解压大块
 *
 * 用法:
 *   node sc-index.js --create     建表
 *   node sc-index.js --build      给「还没有索引」的场次建索引（只做新归档的）
 *   node sc-index.js --check      交叉校验（对比 dm_session_stat.sc_income）
 *   node sc-index.js --build --all  连历史一起建（风险高，默认不做）
 *
 * 设计：
 *   · 查询时「索引表有就用，没有就解码」——新旧并存，最安全
 *   · 不回填历史，避免一次改动波及全部历史场次
 *   · 用 dm_session_stat.sc_income 做交叉校验
 */
const { DatabaseSync } = require('node:sqlite');
const path = require('path');
const DB = process.env.DB_PATH || path.join(__dirname, '../../data/v2.db');

const db = new DatabaseSync(DB);
db.exec('PRAGMA busy_timeout=30000');

const DDL = `
CREATE TABLE IF NOT EXISTS sc_index (
  skey        INTEGER NOT NULL,
  session_id  TEXT    NOT NULL,
  anchor_uid  INTEGER NOT NULL,
  ts_ms       INTEGER NOT NULL,
  uid         INTEGER NOT NULL,
  uname       TEXT,
  price       REAL    NOT NULL,
  message     TEXT,
  PRIMARY KEY (skey, ts_ms, uid)
);
CREATE INDEX IF NOT EXISTS idx_sc_day   ON sc_index(anchor_uid, ts_ms);
CREATE INDEX IF NOT EXISTS idx_sc_skey  ON sc_index(skey);
`;

function create() {
  db.exec(DDL);
  console.log('✓ sc_index 表已创建');
}

function build(all) {
  const { loadEvents } = require('../../app/lib/sessiondetail');
  // 只处理「该场还没有索引」的
  // 只给「已结束」的场次建索引：直播中的 dm_hot 还在增长，建了会过时
  const base = "SELECT sm.skey, sm.session_id, sm.uid FROM session_map sm " +
    "JOIN dm_session_stat st ON st.skey=sm.skey " +
    "JOIN live_session l ON l.session_id=sm.session_id " +
    "WHERE l.status <> 'live' AND l.session_id NOT LIKE 'off-%' AND st.sc_income > 0 AND st.sc_cnt > 0 ";   // 没 SC 的场永远建不上索引 → 别每小时重复解码；sc_cnt=0 的老场也跳过

  const sessions = all
    ? db.prepare(base).all()
    : db.prepare(base + "AND NOT EXISTS (SELECT 1 FROM sc_index i WHERE i.skey=sm.skey)").all();

  console.log('待建索引: ' + sessions.length + ' 场');
  const ins = db.prepare('INSERT OR REPLACE INTO sc_index (skey,session_id,anchor_uid,ts_ms,uid,uname,price,message) VALUES (?,?,?,?,?,?,?,?)');
  const nameStmt = db.prepare('SELECT uname FROM user WHERE uid=?');
  const nc = new Map();

  let done = 0, total = 0;
  for (const s of sessions) {
    let n = 0;
    try {
      for (const e of loadEvents(db, s.session_id, 0, 4)) {
        let nm = e.uname;
        if (!nm && e.uid) {
          if (!nc.has(e.uid)) { try { const r = nameStmt.get(e.uid); nc.set(e.uid, r ? r.uname : null); } catch (x) { nc.set(e.uid, null); } }
          nm = nc.get(e.uid);
        }
        ins.run(s.skey, s.session_id, s.uid, e.ts || 0, e.uid || 0, nm || null, Number(e.price) || 0, e.text || '');
        n++;
      }
    } catch (err) { console.log('  ✗ ' + s.session_id + ' ' + err.message); }
    if (n) { done++; total += n; }
  }
  console.log('完成: ' + done + ' 场，写入 ' + total + ' 条 SC');
}

function check() {
  // 金额交叉校验：索引表总额 vs dm_session_stat.sc_income
  const bad = db.prepare(`
    SELECT i.skey, ROUND(SUM(i.price),2) AS idx_sum, ROUND(t.sc_income,2) AS stat_sum,
           ABS(SUM(i.price) - t.sc_income) AS diff
      FROM sc_index i JOIN dm_session_stat t ON t.skey = i.skey
     GROUP BY i.skey
     HAVING diff > 1
     ORDER BY diff DESC LIMIT 30`).all();
  const cnt = db.prepare('SELECT COUNT(DISTINCT skey) n FROM sc_index').get().n;
  console.log('已建索引场次: ' + cnt);
  if (!bad.length) { console.log('✓ 全部对得上（金额与 dm_session_stat.sc_income 一致）'); return; }
  console.log('✗ 有 ' + bad.length + ' 场对不上:');
  for (const b of bad) console.log('  skey' + b.skey + '  索引 ' + b.idx_sum + '  应有 ' + b.stat_sum + '  差 ' + Math.round(b.diff));
}

/**
 * 给单个场次建索引（供 recorder 在场次结束时调用）
 * 返回写入条数；场次仍在直播则跳过（数据还在变）
 */
function indexOne(db2, sessionId) {
  const sm = db2.prepare('SELECT skey, uid FROM session_map WHERE session_id=?').get(sessionId);
  if (!sm) return 0;
  const l = db2.prepare("SELECT status FROM live_session WHERE session_id=?").get(sessionId);
  if (l && l.status === 'live') return 0;   // 还在播，后面再建
  const { loadEvents } = require('../../app/lib/sessiondetail');
  const ins = db2.prepare('INSERT OR REPLACE INTO sc_index (skey,session_id,anchor_uid,ts_ms,uid,uname,price,message) VALUES (?,?,?,?,?,?,?,?)');
  const ns = db2.prepare('SELECT uname FROM user WHERE uid=?');
  const nc = new Map();
  let n = 0;
  try {
    for (const e of loadEvents(db2, sessionId, 0, 4)) {
      let nm = e.uname;
      if (!nm && e.uid) {
        if (!nc.has(e.uid)) { try { const r = ns.get(e.uid); nc.set(e.uid, r ? r.uname : null); } catch (x) { nc.set(e.uid, null); } }
        nm = nc.get(e.uid);
      }
      ins.run(sm.skey, sessionId, sm.uid, e.ts || 0, e.uid || 0, nm || null, Number(e.price) || 0, e.text || '');
      n++;
    }
  } catch (e) {}
  return n;
}

if (require.main === module) {
  const a = process.argv.slice(2);
  if (a.includes('--create')) create();
  if (a.includes('--build')) build(a.includes('--all'));
  if (a.includes('--check')) check();
  if (!a.length) { console.log('用法: --create | --build [--all] | --check'); }
  db.close();      // 只在直接运行时关
}

module.exports = { indexOne };
