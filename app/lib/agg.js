// 日级聚合：从 live_session + dm_blob 计算，不读 danmaku 表
// 主站版本读 danmaku，v2 里那张表是空的，所以重写。

const zlib = require('zlib');
const { decodeEvents } = require('../../lib/codec-decode');

// 解出一场的牌子分类统计
function statsOfSession(db, sessionId) {
  const sm = db.prepare('SELECT skey FROM session_map WHERE session_id=?').get(sessionId);
  if (!sm) return null;
  const rows = db.prepare('SELECT payload FROM dm_blob WHERE skey=? ORDER BY seq_from').all(sm.skey);
  if (!rows.length) return null;
  const r = { total: 0, captain: 0, admiral: 0, governor: 0, medal_only: 0, normal: 0 };
  const speakers = new Set();
  for (const b of rows) {
    let evs;
    try { evs = decodeEvents(JSON.parse(zlib.gunzipSync(b.payload))); } catch (e) { continue; }
    for (const e of evs) {
      if (e.type !== 1) continue;              // 只算弹幕（发言）口径
      r.total++;
      if (e.uid) speakers.add(e.uid);
      const g = e.guardLevel || 0;
      if (g === 3) r.captain++;
      else if (g === 2) r.admiral++;
      else if (g === 1) r.governor++;
      else if (e.medalName) r.medal_only++;
      else r.normal++;
    }
  }
  r.speakers = speakers.size;
  r.spkSet = speakers;   // 返回集合，供跨场次去重
  return r;
}

// 聚合某一天（本地日期 YYYY-MM-DD）
function aggregateDay(db, stmts, day) {
  const T0 = new Date(day + 'T00:00:00+08:00').getTime();
  const T1 = T0 + 86400000;
  // 按「开播日」归属，和主站口径一致
  const sessions = db.prepare(
    "SELECT session_id, uid FROM live_session" +
    " WHERE start_ms>=? AND start_ms<? AND session_id NOT LIKE 'off-%'"
  ).all(T0, T1);

  const byUid = new Map();
  for (const s of sessions) {
    let o = byUid.get(s.uid);
    if (!o) { o = { total: 0, captain: 0, admiral: 0, governor: 0, medal_only: 0, normal: 0, speakers: 0, spkSet: new Set() }; byUid.set(s.uid, o); }
    const st = statsOfSession(db, s.session_id);
    if (!st) continue;
    o.total += st.total; o.captain += st.captain; o.admiral += st.admiral;
    o.governor += st.governor; o.medal_only += st.medal_only; o.normal += st.normal;
    if (st.spkSet) for (const u of st.spkSet) o.spkSet.add(u);   // 跨场次去重
  }

  db.prepare('DELETE FROM dm_daily_stat WHERE day=?').run(day);
  let n = 0;
  for (const [uid, o] of byUid) {
    try {
      stmts.upsertDmDaily.run(day, uid, o.total, o.captain, o.admiral, o.governor,
        o.normal, o.spkSet.size, o.medal_only, day);
      n++;
    } catch (e) {}
  }
  return { day, sessions: sessions.length, anchors: n };
}

module.exports = { aggregateDay, statsOfSession };
