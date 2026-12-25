#!/usr/bin/env node
// 计算「流水集中度」：每个主播每个月的 Top1/5/10/1% 付费占比
//
// 为什么是批处理而不是实时：算这个必须解码整月所有场的 dm_blob，
// 单主播整月约 400ms，全站几十个主播就是几十秒。放在接口里会超时。
//
// ⚠️ 只统计真实直播场次，off- 下播场次不纳入
//    （下播场次里只有极少数有付费事件，数据太缺）。
//
// 用法：node tools/calc-pay-concentration.js [--month YYYY-MM] [--uid 123] [--all-months]

const path = require('path');
const { DatabaseSync } = require('node:sqlite');
const ROOT = path.join(__dirname, '..');
const DB_PATH = path.join(ROOT, 'data', 'v2.db');
const db = new DatabaseSync(DB_PATH);
db.exec('PRAGMA busy_timeout=60000');   // 写 pay_concentration 撞上别的写入时等锁 60s，不再立刻 database is locked
const { loadEvents } = require(path.join(ROOT, 'app', 'lib', 'sessiondetail'));
const { CUTOVER_MS } = require(path.join(ROOT, 'app', 'lib', 'cutover'));

const args = process.argv.slice(2);
const argOf = (k, d) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : d; };
const onlyMonth = argOf('--month', null);
const onlyUid = Number(argOf('--uid', 0)) || 0;
const allMonths = args.includes('--all-months');

function monthsToDo() {
  if (onlyMonth) return [onlyMonth];
  // 默认：最近 6 个月里有本地场次的月份
  const rows = db.prepare("SELECT DISTINCT strftime('%Y-%m', start_ms/1000, 'unixepoch', 'localtime') m " +
    "FROM live_session WHERE session_id NOT LIKE 'off-%' AND start_ms>=? ORDER BY m DESC LIMIT 6")
    .all(CUTOVER_MS);
  return rows.map(r => r.m);
}

function calcOne(uid, month) {
  const m0 = new Date(month + '-01T00:00:00').getTime();
  const d = new Date(m0); d.setMonth(d.getMonth() + 1);
  const m1 = d.getTime();
  const from = Math.max(m0, CUTOVER_MS);
  if (m1 <= from) return null;   // 整月都在切点前，没有本地数据

  const sids = db.prepare(
    "SELECT session_id FROM live_session WHERE uid=? AND start_ms>=? AND start_ms<? " +
    "AND session_id NOT LIKE 'off-%' AND NOT (danmaku_count=0 AND interaction_count=0)")
    .all(uid, from, m1).map(r => r.session_id);
  if (!sids.length) return null;

  const byUser = new Map();
  let ok = 0;
  for (const sid of sids) {
    try {
      for (const e of loadEvents(db, sid, 999999)) {
        if (![2, 3, 4].includes(e.type) || !e.uid) continue;
        byUser.set(e.uid, (byUser.get(e.uid) || 0) + (Number(e.price) || 0));
      }
      ok++;
    } catch (err) { /* 单场解码失败跳过 */ }
  }
  if (!byUser.size) return null;

  const arr = [...byUser.entries()].sort((a, b) => b[1] - a[1]);
  const total = arr.reduce((s, x) => s + x[1], 0);
  if (total <= 0) return null;
  const sumN = (n) => arr.slice(0, n).reduce((s, x) => s + x[1], 0);
  const p1n = Math.max(1, Math.ceil(arr.length * 0.01));
  const r2 = (v) => Math.round(v * 10000) / 10000;

  return {
    uid, month, total_income: r2(total), payers: arr.length,
    top1_amt: r2(sumN(1)), top5_amt: r2(sumN(5)), top10_amt: r2(sumN(10)),
    top1pct_amt: r2(sumN(p1n)), top1pct_n: p1n,
    top1_pct: r2(sumN(1) / total), top5_pct: r2(sumN(5) / total),
    top10_pct: r2(sumN(10) / total), top1pct_pct: r2(sumN(p1n) / total),
    sessions: sids.length,
    partial: (from > m0 + 3600000) ? 1 : 0,   // 该月只有部分日期有本地数据
    computed_ms: Date.now(),
    _ok: ok, _want: sids.length
  };
}

const up = db.prepare('INSERT INTO pay_concentration (uid, month, total_income, payers, top1_amt, top5_amt, top10_amt, top1pct_amt, top1pct_n, top1_pct, top5_pct, top10_pct, top1pct_pct, sessions, partial, computed_ms) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(uid, month) DO UPDATE SET total_income=excluded.total_income, payers=excluded.payers, top1_amt=excluded.top1_amt, top5_amt=excluded.top5_amt, top10_amt=excluded.top10_amt, top1pct_amt=excluded.top1pct_amt, top1pct_n=excluded.top1pct_n, top1_pct=excluded.top1_pct, top5_pct=excluded.top5_pct, top10_pct=excluded.top10_pct, top1pct_pct=excluded.top1pct_pct, sessions=excluded.sessions, partial=excluded.partial, computed_ms=excluded.computed_ms');

const uids = onlyUid ? [onlyUid]
  : db.prepare('SELECT uid FROM channel WHERE COALESCE(hidden,0)=0 ORDER BY uid').all().map(r => r.uid);
const months = monthsToDo();
console.log('[集中度] 主播 ' + uids.length + ' 个 × 月份 ' + months.length + ' 个');

let done = 0, skip = 0;
const t0 = Date.now();
for (const m of months) {
  for (const uid of uids) {
    try {
      const r = calcOne(uid, m);
      if (!r) { skip++; continue; }
      up.run(r.uid, r.month, r.total_income, r.payers, r.top1_amt, r.top5_amt, r.top10_amt, r.top1pct_amt, r.top1pct_n, r.top1_pct, r.top5_pct, r.top10_pct, r.top1pct_pct, r.sessions, r.partial, r.computed_ms);
      done++;
    } catch (e) { console.error('  ERR uid=' + uid + ' ' + m + ': ' + e.message); }
  }
  console.log('  ' + m + ' 完成');
}
console.log('[集中度] 写入 ' + done + ' 条，跳过 ' + skip + ' 条，耗时 ' + ((Date.now() - t0) / 1000).toFixed(1) + 's');