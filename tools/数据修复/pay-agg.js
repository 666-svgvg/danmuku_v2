#!/usr/bin/env node
/**
 * pay_daily_stat 聚合（按天 × 主播）
 *
 * 用法:
 *   node pay-agg.js                 # 补算「表里最新一天之后」的所有天
 *   node pay-agg.js --day  # 只算某一天
 *   node pay-agg.js --dry             # 只打印不写库
 *   node pay-agg.js --days 7          # 算最近 7 天
 *
 * 数据来源：dm_blob + dm_hot 解码（v2 没有 danmaku 明细表）
 * 归属规则：按场次【开播时间】所在的那一天（跨午夜不拆分）
 *
 * 统计口径：
 *   gift_users  送礼去重人数  gift_cnt  送礼笔数
 *   guard_users 上舰去重人数  guard_cnt 上舰笔数  guard_lv1/2/3 各等级
 *   sc_users    SC 去重人数    sc_cnt    SC 笔数
 *   gang_users  铁镚(<30元SC)去重人数  gang_cnt 笔数
 *   pay_users   以上任意一种的去重总人数（跨场去重）
 */
const { DatabaseSync } = require('node:sqlite');
const path = require('path');

const DB = process.env.DB_PATH || path.join(__dirname, '../../data/v2.db');
const args = process.argv.slice(2);
const DRY = args.includes('--dry');
const ONE_DAY = (() => { const i = args.indexOf('--day'); return i >= 0 ? args[i + 1] : null; })();
const NDAYS = (() => { const i = args.indexOf('--days'); return i >= 0 ? Number(args[i + 1]) : 0; })();

const db = new DatabaseSync(DB);
db.exec('PRAGMA busy_timeout=30000');

const { loadEvents } = require('../../app/lib/sessiondetail');
// 上舰归并：V1(标价)+V2(实付) 是同一次上舰的两条消息，
//   逐条计数会让「总督/提督/舰长次数」和「上舰笔数」翻倍，且等级会串。
const { summarizeGuard } = require('../../lib/guard-pair');

function localDay(ms) {
  const d = new Date(ms);
  return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
}

/**
 * 算某一天
 * 返回 [{ day, uid, gift_users, gift_cnt, ... }]
 */
function aggOneDay(day) {
  // 该天开播的所有场次（排除 off- 容器）
  const from = new Date(day + 'T00:00:00').getTime();
  const to = new Date(day + 'T00:00:00').getTime() + 86400000;
  const sessions = db.prepare(`
    SELECT l.session_id, l.uid
      FROM live_session l
     WHERE l.start_ms >= ? AND l.start_ms < ?
       AND l.session_id NOT LIKE 'off-%'
  `).all(from, to);

  if (!sessions.length) return [];

  // 每个主播一个聚合器
  const byAnchor = new Map();   // uid -> { giftSet, guardSet, scSet, gangSet, paySet, counts... }

  for (const s of sessions) {
    let evs;
    try { evs = loadEvents(db, s.session_id); } catch (e) { continue; }
    for (const e of evs) {
      if (!e.uid) continue;
      if (e.type !== 2 && e.type !== 3 && e.type !== 4) continue;
      let a = byAnchor.get(s.uid);
      if (!a) {
        a = {
          giftSet: new Set(), guardSet: new Set(), scSet: new Set(), gangSet: new Set(), paySet: new Set(),
          gift_cnt: 0, guard_cnt: 0, sc_cnt: 0, gang_cnt: 0,
          guard_lv1: 0, guard_lv2: 0, guard_lv3: 0,
          guardEvents: [],
        };
        byAnchor.set(s.uid, a);
      }
      a.paySet.add(e.uid);
      if (e.type === 2) { a.giftSet.add(e.uid); a.gift_cnt++; }
      else if (e.type === 3) {
        // 先收集，循环结束后统一交给 guard-pair 合并，避免 V1/V2 双计和等级错位
        a.guardEvents.push({
          uid: e.uid, ts: e.ts, text: e.text,
          guardLevel: e.guardLevel, price: e.price, months: e.count,
        });
      } else if (e.type === 4) {
        const price = Number(e.price) || 0;
        a.scSet.add(e.uid); a.sc_cnt++;
        if (price < 30) { a.gangSet.add(e.uid); a.gang_cnt++; }
      }
    }
  }

  const out = [];
  for (const [uid, a] of byAnchor) {
    // 上舰：同一笔的 V1+V2 合并成 1 笔，等级按文案/事件/月单价判定
    const g = summarizeGuard(a.guardEvents);
    out.push({
      day, uid,
      gift_users: a.giftSet.size, gift_cnt: a.gift_cnt,
      guard_users: g.users.size, guard_cnt: g.cnt,
      guard_lv1: g.lv1, guard_lv2: g.lv2, guard_lv3: g.lv3,
      sc_users: a.scSet.size, sc_cnt: a.sc_cnt,
      gang_users: a.gangSet.size, gang_cnt: a.gang_cnt,
      pay_users: a.paySet.size,
    });
  }
  return out;
}

function main() {
  let days = [];
  if (ONE_DAY) days = [ONE_DAY];
  else if (NDAYS > 0) {
    for (let i = 0; i < NDAYS; i++) {
      days.push(localDay(Date.now() - i * 86400000));
    }
  } else {
    // 默认：表里最新一天之后，到昨天
    const latest = db.prepare('SELECT MAX(day) d FROM pay_daily_stat').get();
    const start = latest && latest.d ? new Date(latest.d + 'T00:00:00').getTime() + 86400000 : Date.now() - 7 * 86400000;
    const end = new Date(localDay(Date.now()) + 'T00:00:00').getTime();
    for (let t = start; t < end; t += 86400000) days.push(localDay(t));
  }

  console.log('待算天数: ' + days.length + (days.length <= 10 ? ' → ' + days.join(', ') : ''));

  const ins = db.prepare(`INSERT INTO pay_daily_stat
    (day, uid, gift_users, gift_cnt, guard_users, guard_cnt, guard_lv1, guard_lv2, guard_lv3,
     sc_users, sc_cnt, gang_users, gang_cnt, pay_users)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)
    ON CONFLICT(day, uid) DO UPDATE SET
      gift_users=excluded.gift_users, gift_cnt=excluded.gift_cnt,
      guard_users=excluded.guard_users, guard_cnt=excluded.guard_cnt,
      guard_lv1=excluded.guard_lv1, guard_lv2=excluded.guard_lv2, guard_lv3=excluded.guard_lv3,
      sc_users=excluded.sc_users, sc_cnt=excluded.sc_cnt,
      gang_users=excluded.gang_users, gang_cnt=excluded.gang_cnt,
      pay_users=excluded.pay_users`);

  let totalRows = 0;
  for (const day of days) {
    const t0 = Date.now();
    const rows = aggOneDay(day);
    if (!rows.length) { console.log('  ' + day + '  无场次'); continue; }
    console.log('  ' + day + '  ' + rows.length + ' 个主播，' + (Date.now() - t0) + 'ms');
    if (DRY) {
      rows.slice(0, 3).forEach(r => console.log('     ' + r.uid + ' 付费' + r.pay_users + ' 礼物' + r.gift_cnt + ' 舰长' + r.guard_cnt + ' SC' + r.sc_cnt));
      continue;
    }
    db.exec('BEGIN');
    try {
      for (const r of rows) {
        ins.run(r.day, r.uid, r.gift_users, r.gift_cnt, r.guard_users, r.guard_cnt,
          r.guard_lv1, r.guard_lv2, r.guard_lv3, r.sc_users, r.sc_cnt,
          r.gang_users, r.gang_cnt, r.pay_users);
      }
      db.exec('COMMIT');
      totalRows += rows.length;
    } catch (e) {
      db.exec('ROLLBACK');
      console.log('    ✗ 写入失败: ' + e.message);
    }
  }
  console.log('');
  console.log('完成，写入 ' + totalRows + ' 行' + (DRY ? '（dry run 未写库）' : ''));
}

// 供 recorder 调用：场次结束时单场重算
function aggSession(db2, sessionId) {
  const sm = db2.prepare('SELECT skey, uid FROM session_map WHERE session_id=?').get(sessionId);
  if (!sm) return 0;
  const l = db2.prepare('SELECT start_ms FROM live_session WHERE session_id=?').get(sessionId);
  if (!l) return 0;
  const day = localDay(l.start_ms);
  // 只重算这一天该主播（简单可靠，一天的数据量很小）
  const rows = aggOneDay(day);
  const mine = rows.filter(r => Number(r.uid) === Number(sm.uid));
  return mine.length;
}

if (require.main === module) {
  main();
  db.close();      // 只在直接运行时关；被 require 时保持连接
}

module.exports = { aggOneDay, aggSession, localDay, db };
