// tools/数据修复/build-pay-user.js
// 【2026-12-11】建 pay_daily_user 表：按「天 × 用户」记录付费类型位图。
//
// 背景：/api/report/pay 要算「区间内去重付费人数」（跨天同一人只算一次）。
// 原实现每次把区间内所有 dm_blob 解压 + 逐条遍历，2.2 秒。
// 改成预聚合后，范围去重变成一次索引 COUNT(DISTINCT uid)，毫秒级。
//
// 标志位：bit0=付费(礼物/舰长/SC) bit1=礼物 bit2=舰长 bit3=SC bit4=盲盒(SC<30元)
//
// 用法：
//   node tools/数据修复/build-pay-user.js            # 增量（只补表里没有的日期）
//   node tools/数据修复/build-pay-user.js --all      # 全量重建
//   node tools/数据修复/build-pay-user.js --day 2026-12-10
const path = require('path');
const ROOT = path.join(__dirname, '../..');
const { DatabaseSync } = require('node:sqlite');
const zlib = require('zlib');
const { decodeEvents } = require(path.join(ROOT, 'lib/codec'));

const db = new DatabaseSync(path.join(ROOT, 'data/v2.db'));
db.exec('PRAGMA busy_timeout=180000');

db.exec(`
CREATE TABLE IF NOT EXISTS pay_daily_user (
  day   TEXT NOT NULL,
  uid   INTEGER NOT NULL,
  flags INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (day, uid)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS i_pdu_day ON pay_daily_user(day);
`);

const ALL = process.argv.includes('--all');
const dayArg = (function () { const i = process.argv.indexOf('--day'); return i > 0 ? process.argv[i + 1] : ''; })();
// [2026-12-13] 新增 --days N：只重算最近 N 天（含今天）。
//   用于「每天跑一次、只处理昨天+今天」的定时任务：历史日期不再重复解压 dm_blob。
const daysArg = (function () { const i = process.argv.indexOf('--days'); return i > 0 ? (Number(process.argv[i + 1]) || 0) : 0; })();

// 找要处理的日期
let days = [];
const allDays = (function () {
  try {
    return db.prepare(
      "SELECT DISTINCT date(l.start_ms/1000,'unixepoch','localtime') d" +
      " FROM live_session l JOIN session_map sm ON sm.session_id = l.session_id" +
      " WHERE sm.skey IS NOT NULL ORDER BY d"
    ).all().map(function (x) { return x.d; }).filter(Boolean);
  } catch (e) { console.log('取日期失败: ' + e.message); return []; }
})();

if (dayArg) {
  days = [dayArg];
} else if (daysArg > 0) {
  // [2026-12-13] --days N：只重算最近 N 天（含今天）
  days = allDays.slice(-daysArg);
} else if (ALL) {
  days = allDays;
} else {
  // 增量：表里没有的日期 + 今天（今天还没结束，每次都要重算）
  const have = new Set(db.prepare("SELECT DISTINCT day FROM pay_daily_user").all().map(function (x) { return x.day; }));
  const today = new Date().toLocaleDateString('sv-SE');
  days = allDays.filter(function (d) { return !have.has(d) || d === today; });
}
if (!days.length) { console.log('没有需要处理的日期（表已是最新）'); db.close(); process.exit(0); }
console.log('待处理 ' + days.length + ' 天' + (ALL ? '（全量重建）' : (daysArg > 0 ? ('（最近 ' + daysArg + ' 天重算）') : '（增量）')) + '：' + days.join(', '));

const ins = db.prepare('INSERT INTO pay_daily_user(day, uid, flags) VALUES(?,?,?)' +
  ' ON CONFLICT(day, uid) DO UPDATE SET flags = flags | excluded.flags');
const qSkeys = db.prepare(`
  SELECT sm.skey FROM session_map sm JOIN live_session l ON l.session_id = sm.session_id
  WHERE date(l.start_ms/1000,'unixepoch','localtime') = ?
`);

let t0 = Date.now(), nUser = 0, nBlk = 0;
for (const day of days) {
  const skeys = qSkeys.all(day).map(function (x) { return Number(x.skey); }).filter(Boolean);
  const acc = new Map();   // uid -> flags
  for (const sk of skeys) {
    let blks = [];
    try { blks = db.prepare('SELECT payload FROM dm_blob WHERE skey=?').all(sk); } catch (e) { continue; }
    for (const b of blks) {
      let evs = [];
      try { evs = decodeEvents(JSON.parse(zlib.gunzipSync(b.payload))); } catch (e) { continue; }
      nBlk++;
      for (const e of evs) {
        const t = Number(e.type);
        if (t !== 2 && t !== 3 && t !== 4) continue;
        const uid = Number(e.uid) || 0;
        if (!uid) continue;
        let f = 0;
        if (t === 2) f = 1 | 2;
        else if (t === 3) f = 1 | 4;
        else {
          f = 1 | 8;
          const pr = Number(e.price) || 0;
          if (pr > 0 && pr < 30) f |= 16;
        }
        acc.set(uid, (acc.get(uid) || 0) | f);
      }
    }
  }
  db.exec('BEGIN');
  try {
    db.prepare('DELETE FROM pay_daily_user WHERE day=?').run(day);
    for (const [uid, f] of acc) { ins.run(day, uid, f); nUser++; }
    db.exec('COMMIT');
  } catch (e) { db.exec('ROLLBACK'); console.log('  ' + day + ' 失败: ' + e.message); continue; }
  console.log('  ' + day + '  ' + skeys.length + ' 场 / ' + acc.size + ' 个付费用户');
}
console.log('');
console.log('完成：' + nUser + ' 行 / ' + nBlk + ' 块 / 耗时 ' + Math.round((Date.now() - t0) / 1000) + 's');
const tot = db.prepare('SELECT COUNT(*) n, COUNT(DISTINCT day) d FROM pay_daily_user').get();
console.log('表内: ' + tot.n + ' 行 / ' + tot.d + ' 天');
db.close();
