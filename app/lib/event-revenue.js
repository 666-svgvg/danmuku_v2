'use strict';
// event-time revenue allocation for overview/flow/range endpoints only.
// Old daily/pay_daily tables and per-session stats keep the old start-day rule unchanged.
const { loadEvents } = require('./sessiondetail');
const { giftAmount, guardAmount, isOfficialGuardText } = require('../../lib/amount');
// 事件时间归日：从哪一刻起按事件真实时间归日（开源版默认 0 = 从一开始就按事件时间；如要保留「此前按开播日」的旧口径，把这里改成某个日期）
const EVENT_TIME_FROM_MS = 0;
const EVENT_TIME_FROM_DAY = '1970-01-01';
const DAY_MS = 86400000;
// 事件时间分配要逐场解压事件并计算，冷算一次要 1 秒上下；flow 原先无缓存，每次刷新都重算。
// 结果只读；按 db+时间区间+uid 白名单做 30 秒短缓存（overview 自己另有 60 秒结果缓存）。
// 新事件/统计更新最多延迟 30 秒可见，与 overview/rank 现有缓存口径一致；不改分配算法与结果。
const ALLOC_TTL_MS = 60000;   // 30s -> 60s（配合下面的已结束场次权重缓存，冷算只剩在播场次）
const _allocCaches = new WeakMap();
// 已结束场次（status='ended'）的事件权重缓存：结束后 dm_blob 不再变，权重可长期复用。
//   之前每次冷算都要把「今天全部候选场次」的 dm_blob 全解压（要 2 秒多）；缓存后只解压还在播的那几场。
const _weightsCaches = new WeakMap();
function localDay(ms) { return new Date(Number(ms) + 8 * 3600000).toISOString().slice(0, 10); }
function emptyAmt() { return { gift: 0, guard: 0, sc: 0, total: 0 }; }
function addAmt(o, k, v) { if (!(v > 0)) return; o[k] += v; if (k !== 'total') o.total += v; }
function weightsFromEvents(events) {
  const reals = [];
  for (const e of events) { if (Number(e.type) === 3 && Number(e.uid) > 0 && !isOfficialGuardText(e.text) && Number(e.price) >= 100) reals.push({ uid: Number(e.uid), ts: Number(e.ts) || 0 }); }
  const byDay = new Map(); const tot = { gift: 0, guard: 0, sc: 0 };
  for (const e of events) {
    const uid = Number(e.uid) || 0; const type = Number(e.type) || 0; if (!uid || type < 2 || type > 4) continue;
    const ts = Number(e.ts) || 0; if (!(ts > 0)) continue;
    let amt = 0;
    if (type === 2) amt = giftAmount(e);
    else if (type === 3) {
      const off = isOfficialGuardText(e.text); const ga = guardAmount(e);
      if (!off && ga > 0) amt = ga;
      else if (off) { let near = false; for (const r of reals) if (r.uid === uid && Math.abs(r.ts - ts) <= 10000) { near = true; break; } if (!near) amt = Number(e.price) || 0; }
    } else amt = Number(e.price) || 0;
    if (!(amt > 0)) continue;
    const d = localDay(ts); let o = byDay.get(d); if (!o) { o = { gift: 0, guard: 0, sc: 0 }; byDay.set(d, o); }
    if (type === 2) { o.gift += amt; tot.gift += amt; } else if (type === 3) { o.guard += amt; tot.guard += amt; } else { o.sc += amt; tot.sc += amt; }
  }
  return { byDay, tot };
}
// Returns allocations for all candidate local sessions that could hold events at/after the event-time cutoff.
// byDay: day -> {gift,guard,sc,total,offline}; includes pre-cut day shares of crossing sessions (for old-day adjustment).
// oldDayAdjust: start-day totals to subtract from old-rule SQL rows because those post-cutoff events moved to event days.
// ===== 在播场次「增量权重」（解决 overview 冷算慢） =====
//   旧：每次冷算 loadEvents(整场) 重读重算（在播几十场 × 全天 dm_hot → 数秒）。
//   新：每场一个状态 { byDay, tot, lastSeq, pending[] }，每次只读 dm_hot 里 seq>lastSeq 的新行；
//       只把 ts <= maxTs-20s 的事件「结算」进 byDay/tot（舰长配对窗口 ±10s 的两端都在同一批里），
//       最后 20 秒留在 pending 下一轮再算 → 口径与全量 weightsFromEvents 完全一致（只是最多晚 20 秒）。
//   不满足条件（该场已有 dm_blob / 没 skey / 任何异常）→ 返回 null → 回落原有 loadEvents 全量路径。
//   场次 ended 后走 _weightsCaches 的全量结果（本缓存的该场条目被删掉）。
const _liveWeightsCaches = new WeakMap();
const _LW_MAX_SESSIONS = 400;
function _hotRowToEvent(h) {
  let price;
  try {
    const x = JSON.parse(h.extra || '{}');
    if (h.type === 3) price = (Number(x.price) || 0) / 1000;
    else if (h.type === 2) price = (Number(x.total_coin) || 0) / 1000;
    else if (h.type === 4) price = Number(x.price) || 0;
  } catch (e) {}
  return { uid: h.uid, type: h.type, ts: h.ts_ms, text: h.text || '',
    medalName: h.medal_name || '', medalLevel: h.medal_level || 0, guardLevel: h.guard_level || 0, price };
}
function liveIncrementalWeights(db, s, cache) {
  const sid = String(s.session_id);
  let st = cache.get(sid);
  if (!st) {
    const sm = db.prepare('SELECT skey FROM session_map WHERE session_id=?').get(sid);
    if (!sm) return null;
    st = { skey: sm.skey, byDay: new Map(), tot: { gift: 0, guard: 0, sc: 0 }, lastSeq: 0, pending: [] };
    cache.set(sid, st);
  }
  if (db.prepare('SELECT 1 FROM dm_blob WHERE skey=? LIMIT 1').get(st.skey)) return null;   // 该场已有归档块 → 走全量
  const rows = db.prepare('SELECT seq, ts_ms, uid, type, text, extra, medal_name, medal_level, guard_level FROM dm_hot WHERE skey=? AND seq>? ORDER BY seq').all(st.skey, st.lastSeq);
  if (rows.length) {
    for (const r of rows) { st.pending.push(_hotRowToEvent(r)); st.lastSeq = Math.max(st.lastSeq, Number(r.seq) || 0); }
    let maxTs = 0; for (const e of st.pending) { const tt = Number(e.ts) || 0; if (tt > maxTs) maxTs = tt; }
    const cutoff = maxTs - 20000;
    const rest = []; let fin = 0;
    for (const e of st.pending) { if ((Number(e.ts) || 0) <= cutoff) fin++; else rest.push(e); }
    if (fin > 0) {
      const wAll = weightsFromEvents(st.pending);
      const wRest = rest.length ? weightsFromEvents(rest) : null;
      for (const [d, o] of wAll.byDay) {
        const r0 = wRest ? (wRest.byDay.get(d) || { gift: 0, guard: 0, sc: 0 }) : { gift: 0, guard: 0, sc: 0 };
        const g = (o.gift || 0) - (r0.gift || 0), gu = (o.guard || 0) - (r0.guard || 0), sc = (o.sc || 0) - (r0.sc || 0);
        let a = st.byDay.get(d); if (!a) { a = { gift: 0, guard: 0, sc: 0 }; st.byDay.set(d, a); }
        a.gift += g; a.guard += gu; a.sc += sc;
        st.tot.gift += g; st.tot.guard += gu; st.tot.sc += sc;
      }
      st.pending = rest;
    }
  }
  while (cache.size > _LW_MAX_SESSIONS) cache.delete(cache.keys().next().value);
  return { byDay: st.byDay, tot: st.tot };
}
function eventTimeAllocation(db, fromMs, toMs, opts) {
  opts = opts || {}; const uidSet = opts.uidSet || null;
  const cutoff = EVENT_TIME_FROM_MS; const lo = Math.max(Number(fromMs) || 0, cutoff); const hi = Number(toMs) || 0;
  const byDay = new Map(); const oldDayAdjust = new Map(); const byUidDay = new Map(); let candidates = 0, withEvents = 0, fallback = 0, adjusted = 0;
  if (!(hi > lo)) return { byDay, oldDayAdjust, byUidDay, candidates, withEvents, fallback, adjusted };
  let _cache = null, _cacheKey = '';
  try {
    const _scope = uidSet ? Array.from(uidSet).map(Number).sort(function (a, b) { return a - b; }).join(',') : '*';
    _cacheKey = lo + '|' + hi + '|' + _scope;
    _cache = _allocCaches.get(db) || null;
    const _hit = _cache && _cache.get(_cacheKey);
    if (_hit && Date.now() - _hit.t < ALLOC_TTL_MS) return _hit.v;
  } catch (e) { _cache = null; }
  const rows = db.prepare(`SELECT l.session_id,l.uid,l.start_ms,l.end_ms,l.status AS status,l.session_id LIKE 'off-%' AS isoff,
      COALESCE(st.gift_income,l.gift_income,0) AS gi, COALESCE(st.guard_income,l.guard_income,0) AS gu, COALESCE(st.sc_income,l.sc_income,0) AS sc, COALESCE(st.payer_count,l.pay_user_count,0) AS py
    FROM live_session l LEFT JOIN session_map sm ON sm.session_id=l.session_id LEFT JOIN dm_session_stat st ON st.skey=sm.skey
    JOIN channel c ON c.uid=l.uid
    WHERE COALESCE(c.hidden,0)=0 AND l.start_ms < ? AND (l.end_ms > ? OR (l.end_ms IS NULL AND l.start_ms >= ?))
    ORDER BY l.start_ms`).all(hi, lo, lo - DAY_MS);
  const addDay = (day, uid, gift, guard, sc, isoff) => {
    let o = byDay.get(day); if (!o) { o = { gift: 0, guard: 0, sc: 0, total: 0, offline: 0 }; byDay.set(day, o); }
    o.gift += gift; o.guard += guard; o.sc += sc; const t = gift + guard + sc; o.total += t; if (isoff) o.offline += t;
    let um = byUidDay.get(uid); if (!um) { um = new Map(); byUidDay.set(uid, um); }
    let uo = um.get(day); if (!uo) { uo = { gift: 0, guard: 0, sc: 0, total: 0 }; um.set(day, uo); }
    uo.gift += gift; uo.guard += guard; uo.sc += sc; uo.total += t;
  };
  let _lwcache = null;
  try { _lwcache = _liveWeightsCaches.get(db) || null; if (!_lwcache) { _lwcache = new Map(); _liveWeightsCaches.set(db, _lwcache); } } catch (_) { _lwcache = null; }
  let _wcache = null;
  try { _wcache = _weightsCaches.get(db) || null; if (!_wcache) { _wcache = new Map(); _weightsCaches.set(db, _wcache); } } catch (_) { _wcache = null; }
  for (const s of rows) {
    if (uidSet && !uidSet.has(Number(s.uid))) continue; candidates++;
    const _immutable = String(s.status || '') === 'ended';
    let w = (_immutable && _wcache) ? _wcache.get(String(s.session_id)) : null;
    if (_immutable && _lwcache) { try { _lwcache.delete(String(s.session_id)); } catch (_) {} }
    if (!w && !_immutable && _lwcache) { try { w = liveIncrementalWeights(db, s, _lwcache); } catch (_) { w = null; } }
    if (!w) {
      let events = []; let _loadOk = true;
      try { events = loadEvents(db, s.session_id) || []; } catch (e) { events = []; _loadOk = false; }
      w = weightsFromEvents(events);
      if (_immutable && _loadOk && _wcache) { try { _wcache.set(String(s.session_id), w); if (_wcache.size > 5000) _wcache.delete(_wcache.keys().next().value); } catch (_) {} }
    }
    const wtot = w.tot.gift + w.tot.guard + w.tot.sc;
    const targets = { gift: Number(s.gi) || 0, guard: Number(s.gu) || 0, sc: Number(s.sc) || 0 };
    if (wtot > 0) {
      withEvents++;
      const sDays = new Map(); // component-specific day allocations for this session
      for (const c of ['gift', 'guard', 'sc']) {
        if (!(w.tot[c] > 0)) continue;
        for (const [d, ww] of w.byDay) { if (!(ww[c] > 0)) continue; const a = (targets[c] || 0) * ww[c] / w.tot[c]; let o = sDays.get(d); if (!o) { o = { gift: 0, guard: 0, sc: 0 }; sDays.set(d, o); } o[c] += a; }
      }
      for (const [d, o] of sDays) addDay(d, s.uid, o.gift, o.guard, o.sc, !!s.isoff);
      // Crossing session: old-rule SQL had the whole session on start day. subtract the post-cutoff part from that day.
      if (s.start_ms < cutoff) {
        const od = localDay(s.start_ms); const rd = sDays.get(od) || { gift: 0, guard: 0, sc: 0 };
        const adj = { gift: (targets.gift || 0) - (rd.gift || 0), guard: (targets.guard || 0) - (rd.guard || 0), sc: (targets.sc || 0) - (rd.sc || 0), offline: 0 };
        adj.total = adj.gift + adj.guard + adj.sc; if (adj.total > 0.0000001) { let o = oldDayAdjust.get(od); if (!o) { o = { gift: 0, guard: 0, sc: 0, total: 0, offline: 0 }; oldDayAdjust.set(od, o); } o.gift += adj.gift; o.guard += adj.guard; o.sc += adj.sc; o.total += adj.total; if (s.isoff) o.offline += adj.total; adjusted++; }
      }
    } else if (s.start_ms >= cutoff) {
      // no per-event timestamps: do not invent; fallback to old start-day attribution
      fallback++; const d = localDay(s.start_ms); addDay(d, s.uid, targets.gift, targets.guard, targets.sc, !!s.isoff);
    }
  }
  const result = { byDay, oldDayAdjust, byUidDay, candidates, withEvents, fallback, adjusted };
  if (_cacheKey) {
    try {
      if (!_cache) { _cache = new Map(); _allocCaches.set(db, _cache); }
      _cache.set(_cacheKey, { t: Date.now(), v: result });
      while (_cache.size > 32) _cache.delete(_cache.keys().next().value);
    } catch (e) {}
  }
  return result;
}
module.exports = { EVENT_TIME_FROM_MS, EVENT_TIME_FROM_DAY, localDay, weightsFromEvents, eventTimeAllocation, liveIncrementalWeights };
