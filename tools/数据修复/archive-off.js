// tools/数据修复/archive-off.js
// 归档 off-<uid>-YYYYMMDD 下播流水会话 → dm_blob + dm_session_stat
// 用法: node tools/数据修复/archive-off.js [--day YYYYMMDD] [--all]
const path = require('path');
const ROOT = path.join(__dirname, '../..');
const { DatabaseSync } = require('node:sqlite');
const db = new DatabaseSync(path.join(ROOT, 'data/v2.db'));
db.exec('PRAGMA busy_timeout=60000');
const { archiveSession, computeStats } = require(path.join(ROOT, 'lib/archive'));

const all = process.argv.includes('--all');
let day = null;
for (let i = 2; i < process.argv.length; i++) if (process.argv[i] === '--day') day = process.argv[i + 1];

let q = "SELECT sm.skey, sm.session_id, l.uid FROM session_map sm JOIN live_session l ON l.session_id=sm.session_id WHERE sm.session_id LIKE 'off-%'";
const args = [];
if (day) { q += " AND sm.session_id LIKE ?"; args.push('%-' + day); }
else if (!all) {
  const today = new Date().toLocaleDateString('sv-SE').replace(/-/g, '');
  q += " AND sm.session_id LIKE ?"; args.push('%-' + today);
}
const rows = db.prepare(q).all(...args);

console.log('待归档 off- 会话: ' + rows.length + (day ? '（' + day + '）' : all ? '（全部）' : '（今天）'));
let ok = 0, skip = 0, fail = 0, total = 0;
for (const r of rows) {
  try {
    const a = archiveSession(db, r.skey);
    if (a && a.skipped) { skip++; continue; }
    const st = computeStats(db, r.skey);
    if (st) {
      const inc = db.prepare('SELECT COALESCE(SUM(total_income),0) t FROM dm_session_stat WHERE skey=?').get(r.skey).t;
      total += Number(inc || 0);
    }
    ok++;
  } catch (e) { fail++; console.log('  ' + r.session_id + ' 失败: ' + e.message); }
}
console.log('完成: 归档 ' + ok + ' / 跳过 ' + skip + ' / 失败 ' + fail);
console.log('归档后金额合计: ￥' + total.toFixed(2));
const chk = db.prepare("SELECT COUNT(*) n, COALESCE(SUM(st.total_income),0) t FROM session_map sm JOIN dm_session_stat st ON st.skey=sm.skey WHERE sm.session_id LIKE 'off-%'").get();
console.log('off- 有统计的会话: ' + chk.n + '  总 ￥' + Number(chk.t).toFixed(2));

// ---- 回填历史：老 off- 会话没有 dm_blob，金额在 live_session 字段里 ----
// 把 live_session 的金额同步进 dm_session_stat，让页面统计能读到
if (process.argv.includes('--sync')) {
  // 先把没有 skey 的 off- 会话补上（JOIN 会漏掉它们）
  const noKey = db.prepare(
    "SELECT l.session_id, l.uid, l.start_ms FROM live_session l " +
    "WHERE l.session_id LIKE 'off-%' AND NOT EXISTS(SELECT 1 FROM session_map sm WHERE sm.session_id=l.session_id)"
  ).all();
  if (noKey.length) {
    const maxSk = db.prepare('SELECT COALESCE(MAX(skey),0) m FROM session_map').get().m;
    const insMap = db.prepare('INSERT INTO session_map(skey,session_id,uid,start_ms,created) VALUES(?,?,?,?,?)');
    let sk = maxSk;
    db.exec('BEGIN');
    try {
      for (const x of noKey) { sk++; insMap.run(sk, x.session_id, Number(x.uid)||0, Number(x.start_ms)||0, Date.now()); }
      db.exec('COMMIT');
      console.log('  补建 skey: ' + noKey.length + ' 个');
    } catch (e) { db.exec('ROLLBACK'); console.log('  补 skey 失败: ' + e.message); }
  }
  const old = db.prepare(
    "SELECT l.session_id, l.uid, l.gift_income, l.guard_income, l.sc_income, l.total_income, sm.skey " +
    "FROM live_session l JOIN session_map sm ON sm.session_id=l.session_id " +
    "WHERE l.session_id LIKE 'off-%' AND COALESCE(l.total_income,0) > 0"
  ).all();
  console.log('');
  console.log('回填历史 off- 金额: ' + old.length + ' 个会话');
  const ins = db.prepare(
    "INSERT INTO dm_session_stat (skey,danmaku_count,interact_count,payer_count,speaker_count," +
    "guard_gov,guard_adm,guard_cap,medal_only,gift_income,guard_income,sc_income,total_income," +
    "box_count,box_cost,box_opened,top_payers,top_sc,top_speakers,top_texts,word_cloud) " +
    "VALUES (?,0,0,0,0,0,0,0,0,?,?,?,?,0,0,0,'[]','[]','[]','[]','[]') " +
    "ON CONFLICT(skey) DO UPDATE SET gift_income=excluded.gift_income, guard_income=excluded.guard_income, " +
    "sc_income=excluded.sc_income, total_income=excluded.total_income"
  );
  let n = 0, sum = 0;
  db.exec('BEGIN');
  try {
    for (const o of old) {
      ins.run(o.skey, Number(o.gift_income)||0, Number(o.guard_income)||0, Number(o.sc_income)||0, Number(o.total_income)||0);
      n++; sum += Number(o.total_income) || 0;
    }
    db.exec('COMMIT');
  } catch (e) { db.exec('ROLLBACK'); console.log('回填失败: ' + e.message); }
  console.log('  回填 ' + n + ' 个，合计 ￥' + sum.toFixed(2));
  const chk2 = db.prepare("SELECT COUNT(*) n, COALESCE(SUM(st.total_income),0) t FROM session_map sm JOIN dm_session_stat st ON st.skey=sm.skey WHERE sm.session_id LIKE 'off-%'").get();
  console.log('  回填后 off- 有统计: ' + chk2.n + '  总 ￥' + Number(chk2.t).toFixed(2));
}
db.close();
