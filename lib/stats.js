/** 统计查询：概览 / 主播列表 / 总览榜 / 月度明细 / 粉丝 / 付费 / 盲盒 / SC / 重合度 */

function monthRange(month) {
  // month = "YYYY-MM" -> [起, 止) 毫秒
  const y = Number(month.slice(0, 4)), m = Number(month.slice(5, 7));
  const t0 = new Date(y, m - 1, 1).getTime();
  const t1 = new Date(y, m, 1).getTime();
  return [t0, t1];
}

function curMonth() {
  const d = new Date();
  return d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0");
}

function prevMonth(month) {
  const y = Number(month.slice(0, 4)), m = Number(month.slice(5, 7));
  const d = new Date(y, m - 2, 1);
  return d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0");
}

/** 概览卡片：基于 v2 自己的 session_map / dm_blob / dm_session_stat */
function overview(db, month) {
  const mm = month || curMonth();
  const [t0, t1] = monthRange(mm);

  // 场次与弹幕条数：dm_blob 的 n_items 是权威总数
  const base = db.prepare(
    "SELECT COUNT(DISTINCT s.skey) sessions," +
      " COALESCE(SUM(b.n),0) danmaku" +
    " FROM session_map s LEFT JOIN (SELECT skey, SUM(n_items) n FROM dm_blob GROUP BY skey) b" +
    " ON b.skey=s.skey WHERE s.start_ms>=? AND s.start_ms<?"
  ).get(t0, t1);

  // 去重用户数：来自月度用户表（归档时写入，主键天然去重）
  const uniq = db.prepare(
    "SELECT COALESCE(SUM(spoke),0) spoke, COALESCE(SUM(paid),0) paid FROM dm_month_user WHERE month=?"
  ).get(mm);

  // 收入与用户：来自单场统计
  const st = db.prepare(
    "SELECT COALESCE(SUM(t.total_income),0) income," +
      " COALESCE(SUM(t.guard_income),0) guards," +
      " COALESCE(SUM(t.payer_count),0) payers," +
      " COALESCE(SUM(t.speaker_count),0) speakers," +
      " COALESCE(SUM(t.interact_count),0) interact," +
      " COALESCE(SUM(t.gift_income),0) gift," +
      " COALESCE(SUM(t.sc_income),0) sc" +
    " FROM dm_session_stat t JOIN session_map s ON s.skey=t.skey" +
    " WHERE s.start_ms>=? AND s.start_ms<?"
  ).get(t0, t1);

  const ch = db.prepare("SELECT COUNT(*) n FROM channel WHERE COALESCE(hidden,0)=0").get().n;
  const living = db.prepare("SELECT COUNT(*) n FROM live_session WHERE status='live'").get().n;

  // 按天聚合
  const days = db.prepare(
    "SELECT DATE(s.start_ms/1000,'unixepoch','+8 hours') d," +
      " COALESCE(SUM(b.n),0) n FROM session_map s" +
      " LEFT JOIN (SELECT skey, SUM(n_items) n FROM dm_blob GROUP BY skey) b ON b.skey=s.skey" +
    " WHERE s.start_ms>=? AND s.start_ms<? GROUP BY d"
  ).all(t0, t1);
  const vals = days.map(x => x.n);
  const avg = vals.length ? Math.round(vals.reduce((a, b) => a + b, 0) / vals.length) : 0;
  const maxD = vals.length ? Math.max.apply(null, vals) : 0;

  // 时长：优先 live_session，缺则用单场首末弹幕时间差
  const dur = db.prepare(
    "SELECT COALESCE(SUM(l.duration_min),0) n FROM live_session l WHERE l.start_ms>=? AND l.start_ms<?"
  ).get(t0, t1).n;

  return {
    month: mm,
    channels: ch,
    living_sessions: living,
    sessions: base.sessions,
    danmaku: base.danmaku,
    income: Math.round(st.income * 100) / 100,
    gift: Math.round(st.gift * 100) / 100,
    guards: Math.round(st.guards * 100) / 100,
    sc: Math.round(st.sc * 100) / 100,
    users: uniq.spoke,          // 真实去重发言用户数
    payers: uniq.paid,          // 真实去重付费用户数
    speak_times: st.speakers,   // 发言人次（各场相加）
    pay_times: st.payers,       // 付费人次
    interact: st.interact,
    hours: Math.round(dur / 6) / 10,
    avg_daily: avg,
    max_daily: maxD,
    active_days: vals.length,
  };
}

/** 主播列表 */
function channels(db, opts) {
  const o = opts || {};
  const rows = db.prepare(
    "SELECT c.*, " +
      " (SELECT COUNT(*) FROM live_session l WHERE l.uid=c.uid) session_count," +
      " (SELECT COALESCE(SUM(total_income),0) FROM live_session l WHERE l.uid=c.uid) total_income," +
      " (SELECT COALESCE(SUM(danmaku_count),0) FROM live_session l WHERE l.uid=c.uid) total_danmaku," +
      " (SELECT online FROM snapshot s WHERE s.uid=c.uid ORDER BY ts_ms DESC LIMIT 1) online" +
    " FROM channel c" +
    (o.includeHidden ? "" : " WHERE COALESCE(c.hidden,0)=0") +
    " ORDER BY c.fans_count DESC"
  ).all();
  return rows;
}

/** 总览榜：按月聚合每个主播（基于 v2 自己的表） */
function board(db, opts) {
  const o = opts || {};
  const mm = o.month || curMonth();
  const pm = prevMonth(mm);
  const [t0, t1] = monthRange(mm);
  const [p0, p1] = monthRange(pm);

  const agg = (x0, x1) => db.prepare(
    "SELECT s.uid," +
      " COUNT(DISTINCT s.skey) sessions," +
      " COALESCE(SUM(b.n),0) danmaku," +
      " COALESCE(SUM(t.gift_income),0) gift," +
      " COALESCE(SUM(t.guard_income),0) guard," +
      " COALESCE(SUM(t.sc_income),0) sc," +
      " COALESCE(SUM(t.total_income),0) revenue," +
      " COALESCE(SUM(t.payer_count),0) payers," +
      " COALESCE(SUM(t.speaker_count),0) speakers," +
      " COALESCE(SUM(t.interact_count),0) interact," +
      " COUNT(DISTINCT DATE(s.start_ms/1000,'unixepoch','+8 hours')) active_days," +
      " MAX(t.danmaku_count) max_session" +
    " FROM session_map s" +
      " LEFT JOIN (SELECT skey, SUM(n_items) n FROM dm_blob GROUP BY skey) b ON b.skey=s.skey" +
      " LEFT JOIN dm_session_stat t ON t.skey=s.skey" +
    " WHERE s.start_ms>=? AND s.start_ms<? AND s.uid>0" +
    " GROUP BY s.uid"
  ).all(x0, x1);

  const cur = new Map(agg(t0, t1).map(r => [r.uid, r]));
  const prev = new Map(agg(p0, p1).map(r => [r.uid, r]));

  const chs = db.prepare("SELECT uid, uname, face_url, group_name, fans_count, hidden FROM channel").all();
  const chMap = new Map(chs.map(c => [c.uid, c]));

  // 时长：从 live_session 补
  const durMap = new Map();
  for (const r of db.prepare("SELECT uid, COALESCE(SUM(duration_min),0) n FROM live_session WHERE start_ms>=? AND start_ms<? GROUP BY uid").all(t0, t1)) {
    durMap.set(r.uid, r.n);
  }

  const rows = [];
  for (const [uid, r] of cur) {
    const c = chMap.get(uid) || {};
    if (!o.includeHidden && c.hidden) continue;
    const p = prev.get(uid);
    const mins = durMap.get(uid) || 0;
    const hours = Math.round(mins / 6) / 10;
    rows.push({
      uid, uname: c.uname || ("UID " + uid), face_url: c.face_url || "",
      group_name: c.group_name || "",
      sessions: r.sessions, danmaku: r.danmaku,
      gift: Math.round(r.gift * 100) / 100,
      guard: Math.round(r.guard * 100) / 100,
      sc: Math.round(r.sc * 100) / 100,
      revenue: Math.round(r.revenue * 100) / 100,
      hours, hours_real: hours > 0,
      payers: r.payers, speakers: r.speakers, interact: r.interact,
      active_days: r.active_days,
      hourly: hours > 0 ? Math.round(r.revenue / hours * 100) / 100 : 0,
      fans: c.fans_count || 0,
      prev_revenue: p ? Math.round(p.revenue * 100) / 100 : 0,
      prev_danmaku: p ? p.danmaku : 0,
      rev_growth: (p && p.revenue > 0) ? Math.round((r.revenue - p.revenue) / p.revenue * 10000) / 10000 : null,
      dm_growth: (p && p.danmaku > 0) ? Math.round((r.danmaku - p.danmaku) / p.danmaku * 10000) / 10000 : null,
    });
  }
  rows.sort((x, y) => y.revenue - x.revenue);
  return { month: mm, prevMonth: pm, rows, total: rows.length };
}

/** 单主播月度明细 */
function monthly(db, uid, month) {
  const mm = month || curMonth();
  const [t0, t1] = monthRange(mm);
  const rows = db.prepare(
    "SELECT session_id, title, area, start_ms, end_ms, duration_min, danmaku_count," +
      " avg_online, max_online, pay_user_count, gift_income, guard_income, sc_income," +
      " total_income, interaction_count, like_count, status, data_quality" +
    " FROM live_session WHERE uid=? AND start_ms>=? AND start_ms<? ORDER BY start_ms DESC"
  ).all(Number(uid), t0, t1);
  return { uid: Number(uid), month: mm, rows, total: rows.length };
}

/** 粉丝监控 */
function fansMonitor(db, opts) {
  const o = opts || {};
  const chs = db.prepare("SELECT uid, uname, face_url, fans_count, guard_total, guard_1, guard_2, guard_3 FROM channel WHERE COALESCE(hidden,0)=0").all();
  const out = [];
  for (const c of chs) {
    const last = db.prepare("SELECT date, fans_count, guard_1, guard_2, guard_3, pay_user_today, new_guard_today FROM fans_daily WHERE uid=? ORDER BY date DESC LIMIT 1").get(c.uid);
    const first = db.prepare("SELECT date, fans_count FROM fans_daily WHERE uid=? ORDER BY date ASC LIMIT 1").get(c.uid);
    const growth = (last && first && first.fans_count) ? last.fans_count - first.fans_count : 0;
    out.push({
      uid: c.uid, uname: c.uname, face_url: c.face_url,
      fans: last ? last.fans_count : (c.fans_count || 0),
      fans_growth: growth,
      guard_1: last ? last.guard_1 : c.guard_1,
      guard_2: last ? last.guard_2 : c.guard_2,
      guard_3: last ? last.guard_3 : c.guard_3,
      pay_today: last ? last.pay_user_today : 0,
      new_guard_today: last ? last.new_guard_today : 0,
      last_date: last ? last.date : null,
    });
  }
  out.sort((a, b) => b.fans - a.fans);
  return { rows: out, total: out.length };
}

/** 付费日报 */
function payReport(db, month) {
  const mm = month || curMonth();
  const [t0, t1] = monthRange(mm);
  const rows = db.prepare(
    "SELECT DATE(start_ms/1000,'unixepoch','+8 hours') day," +
      " COUNT(*) sessions, COALESCE(SUM(pay_user_count),0) payers," +
      " COALESCE(SUM(gift_income),0) gift," +
      " COALESCE(SUM(guard_income),0) guard," +
      " COALESCE(SUM(sc_income),0) sc," +
      " COALESCE(SUM(total_income),0) total" +
    " FROM live_session WHERE start_ms>=? AND start_ms<? GROUP BY day ORDER BY day DESC"
  ).all(t0, t1);
  return { month: mm, rows: rows.map(r => ({
    day: r.day, sessions: r.sessions, payers: r.payers,
    gift: Math.round(r.gift * 100) / 100,
    guard: Math.round(r.guard * 100) / 100,
    sc: Math.round(r.sc * 100) / 100,
    total: Math.round(r.total * 100) / 100,
  })) };
}

/** 盲盒盈亏 */
function blindbox(db, opts) {
  const o = opts || {};
  const limit = Math.min(Number(o.limit) || 100, 500);
  const offset = Number(o.offset) || 0;
  let where = " WHERE 1=1", params = [];
  if (o.uid) { where += " AND uid=?"; params.push(Number(o.uid)); }
  if (o.session) { where += " AND session_id=?"; params.push(String(o.session)); }
  const total = db.prepare("SELECT COUNT(*) n FROM blind_box" + where).get(...params).n;
  const sum = db.prepare("SELECT COALESCE(SUM(cost_yuan),0) c, COALESCE(SUM(revealed_yuan),0) r, COALESCE(SUM(profit_yuan),0) p FROM blind_box" + where).get(...params);
  const rows = db.prepare(
    "SELECT id, session_id, uid, uname, ts_ms, box_name, box_price, cost_yuan," +
      " revealed_gift, revealed_yuan, profit_yuan, box_num FROM blind_box" + where +
    " ORDER BY ts_ms DESC LIMIT ? OFFSET ?"
  ).all(...params, limit, offset);
  return {
    total, offset, limit, rows,
    cost: Math.round(sum.c * 100) / 100,
    revealed: Math.round(sum.r * 100) / 100,
    profit: Math.round(sum.p * 100) / 100,
    hasMore: offset + rows.length < total,
  };
}

/** SC 历史（从弹幕明细取，v2 没有单独表，用 dm_blob 反查太贵，先用盲盒式的外站表） */
function scHistory(db, opts) {
  const o = opts || {};
  const limit = Math.min(Number(o.limit) || 100, 500);
  const offset = Number(o.offset) || 0;
  let where = " WHERE 1=1", params = [];
  if (o.month) { where += " AND month=?"; params.push(String(o.month)); }
  if (o.q) { where += " AND message LIKE ?"; params.push("%" + String(o.q) + "%"); }
  const total = db.prepare("SELECT COUNT(*) n FROM ext_sc" + where).get(...params).n;
  const rows = db.prepare(
    "SELECT room_id, send_ts_ms, uid, uname, price, message FROM ext_sc" + where +
    " ORDER BY send_ts_ms DESC LIMIT ? OFFSET ?"
  ).all(...params, limit, offset);
  return { total, offset, limit, rows, hasMore: offset + rows.length < total };
}

/** 粉丝重合度 */
function overlap(db, opts) {
  const o = opts || {};
  let where = " WHERE 1=1", params = [];
  if (o.room) { where += " AND (a_room=? OR b_room=?)"; params.push(Number(o.room), Number(o.room)); }
  const rows = db.prepare("SELECT * FROM fans_overlap" + where + " ORDER BY intersection DESC").all(...params);
  return { rows, total: rows.length };
}

/** 可用月份列表 */
function months(db) {
  const rows = db.prepare(
    "SELECT DISTINCT strftime('%Y-%m', start_ms/1000, 'unixepoch', '+8 hours') m" +
    " FROM live_session ORDER BY m DESC"
  ).all();
  return rows.map(r => r.m).filter(Boolean);
}

module.exports = { overview, channels, board, monthly, fansMonitor, payReport, blindbox, scHistory, overlap, months, curMonth, prevMonth, monthRange };
