/** 兼容层：主站接口原本读 danmaku 表，v2 没有这张明细表，改从紧凑存储取 */
const path = require('path');
const V2 = path.join(__dirname, '..', '..', 'lib');
const { unpackBlock } = require(path.join(V2, 'codec'));
const { getUserPositions } = require(path.join(V2, 'pos-merge'));

// 热区读取：未下播的场次数据在 dm_hot，还没归档进 dm_blob
// 直播中必须先读热区，否则看不到当前弹幕
function hotSkeySet(db) {
  return new Set(db.prepare("SELECT DISTINCT skey FROM dm_hot").all().map(r => Number(r.skey)));
}

// 把 dm_hot 的行转成解码事件同形（字段名对齐 codec 输出）
function hotToEvent(r, seq) {
  return {
    seq: seq != null ? seq : Number(r.seq),
    ts: Number(r.ts_ms),
    uid: Number(r.uid),
    type: Number(r.type),
    text: r.text || "",
    color: r.color || "",
    size: Number(r.size) || 25,
    mode: Number(r.mode) || 1,
    extra: r.extra || null,
    medalName: r.medal_name || "",
    medalLevel: Number(r.medal_level) || 0,
    guardLevel: Number(r.guard_level) || 0,
  };
}

// 取一个场次的全部事件（热区 + 已归档，按 seq 去重排序）
function allEvents(db, skey) {
  const hotMax = db.prepare("SELECT COALESCE(MAX(seq),0) m FROM dm_hot WHERE skey=?").get(skey).m;
  const blobMax = db.prepare("SELECT COALESCE(MAX(seq_to),0) m FROM dm_blob WHERE skey=?").get(skey).m;
  const out = [];
  for (const b of db.prepare("SELECT seq_from, payload FROM dm_blob WHERE skey=? ORDER BY seq_from").all(skey)) {
    for (const e of load(db, skey, b.seq_from, b.payload)) out.push(e);
  }
  // 热区里 seq > blobMax 的部分才是新的（正常情况下全部都是）
  for (const r of db.prepare("SELECT * FROM dm_hot WHERE skey=? AND seq>? ORDER BY seq").all(skey, blobMax)) {
    out.push(hotToEvent(r));
  }
  out.sort((a, b) => a.seq - b.seq);
  return out;
}

// 【2026-12-13 重构】块解码缓存
//   原来：MAX_BLOCKS=40 / MAX_EVENTS=12万，按「块」计数。
//   问题：大场次一场就 4.9 万条，两个场次挤爆额度 → 之后每次轮询都重新解压 4.3 秒，
//        前端每 3 秒一次 → 请求堆积 → 用户看到「卡死」。
//   现在：
//     ① 按「场次(skey)」为单位整体缓存，看一场就整个留着，翻来覆去都命中；
//     ② 上限按场次数量 + 总事件数双重控制，超了淘汰最久未用的整场；
//     ③ 单场超过 SINGLE_MAX 就不缓存（避免一个巨型场次把别人挤掉）。
//   内存：上限 24 万条事件（约 80~100MB 实际堆），比原来翻倍但行为可预测。
const CACHE = new Map();          // skey -> { blocks: Map(seq_from -> events), n: 事件数, at: 时间 }
const MAX_SKEWS = 3;               // 最多同时缓存 3 个场次
const MAX_EVENTS = 240000;         // 所有场次事件总数上限
const SINGLE_MAX = 150000;         // 单场超过这个数就不缓存
let cacheEvents = 0;

function _evict() {
  while ((CACHE.size > MAX_SKEWS || cacheEvents > MAX_EVENTS) && CACHE.size > 1) {
    // Map 插入顺序即 LRU：最早进来的最先淘汰
    const fk = CACHE.keys().next().value;
    const v = CACHE.get(fk);
    cacheEvents -= v ? v.n : 0;
    CACHE.delete(fk);
  }
}

function load(db, skey, seqFrom, payload) {
  let sess = CACHE.get(skey);
  if (sess) {
    // 命中场次 → 提活（删了再插，维持 LRU 顺序）
    CACHE.delete(skey); CACHE.set(skey, sess); sess.at = Date.now();
    const hit = sess.blocks.get(seqFrom);
    if (hit) return hit;
  } else {
    sess = { blocks: new Map(), n: 0, at: Date.now() };
    CACHE.set(skey, sess);
  }
  const { events } = unpackBlock(payload);
  for (let i = 0; i < events.length; i++) events[i].seq = seqFrom + i;
  // 单场太大就不缓存（直接返回，下次重新解压，但不拖累别的场次）
  if (events.length < SINGLE_MAX) {
    sess.blocks.set(seqFrom, events);
    sess.n += events.length;
    cacheEvents += events.length;
    _evict();
  }
  return events;
}

// 【2026-12-13 新增】只取最近的 N 条事件（从尾部块往前），不解码整场。
//   为什么：大场次 11.7 万条，全解要 4~5 秒 + 大量内存；
//   而弹幕流只需要「最近若干条」，历史靠增量请求往前翻。
//   ⚠️ 热区（在播）优先，因为最新数据都在那里。
function recentEvents(db, skey, need) {
  const out = [];
  // 1) 先拿热区（在播场次的最新数据）
  const blobMax = db.prepare("SELECT COALESCE(MAX(seq_to),0) m FROM dm_blob WHERE skey=?").get(skey).m;
  const hotRows = db.prepare("SELECT * FROM dm_hot WHERE skey=? AND seq>? ORDER BY seq DESC LIMIT ?").all(skey, blobMax, need);
  for (const r of hotRows) out.push(hotToEvent(r));
  // 热区已经够了就直接返回（不再碰归档块）
  if (out.length >= need) { out.reverse(); return out; }
  // 2) 归档块：从 seq_from 最大的块往前读，凑够就停
  const blocks = db.prepare("SELECT seq_from, payload FROM dm_blob WHERE skey=? ORDER BY seq_from DESC").all(skey);
  for (const b of blocks) {
    if (out.length >= need) break;
    let evs;
    try { evs = load(db, skey, b.seq_from, b.payload); } catch (e) { continue; }
    for (let i = evs.length - 1; i >= 0 && out.length < need; i--) out.push(evs[i]);
  }
  out.reverse();   // 转成时间正序
  return out;
}

// 补昵称与牌子（从 user 表）
function fillNames(db, events) {
  const uids = new Set();
  for (const e of events) if (e.uid > 0) uids.add(e.uid);
  if (!uids.size) return;
  const arr = [...uids];
  const map = new Map();
  for (let i = 0; i < arr.length; i += 500) {
    const part = arr.slice(i, i + 500);
    const ph = part.map(() => "?").join(",");
    for (const r of db.prepare("SELECT uid,uname,medal_name,medal_level,guard_level FROM user WHERE uid IN (" + ph + ")").all(...part)) {
      map.set(Number(r.uid), r);
    }
  }
  for (const e of events) {
    const u = map.get(Number(e.uid));
    e.uname = u ? (u.uname || "") : "";
    // 牌子优先用事件当时的快照（解码出来的），没有再退回 user 表最新值
    if (!e.medalName) e.medalName = u ? (u.medal_name || "") : "";
    if (!e.medalLevel) e.medalLevel = u ? (u.medal_level || 0) : 0;
    if (e.guardLevel == null) e.guardLevel = u ? (u.guard_level || 0) : 0;
  }
}

// 转成主站前端的字段名
function toRow(e, startMs, skey) {
  return {
    // 主站的 id 是全局自增；这里用 skey*1e6+seq 造一个稳定唯一值
    id: (skey ? skey * 1000000 : 0) + e.seq,
    ts_ms: e.ts,
    rel_sec: startMs ? (e.ts - startMs) : 0,
    type: e.type,
    uid: e.uid,
    text: e.text || "",
    color: e.color || "",
    size: e.size || 25,
    mode: e.mode || 1,
    // 紧凑格式不存原始 extra，按需合成前端要用的最小结构
    extra: e.type === 4 ? JSON.stringify({ price: e.price || 0 })
         : e.type === 2 ? JSON.stringify({ price: e.price || 0, num: e.count || 1 })
         : null,
    uname: e.uname || "",
    medal_name: e.medalName || "",
    medal_level: e.medalLevel || 0,
    guard_level: e.guardLevel || 0,
  };
}

function sessionStart(db, sessionId) {
  // 主站 rel_sec 的基准是「开播时刻」，按这个顺序取最接近主站口径的值：
  // 1. live_session.start_ms（主站正源）
  // 2. session_bucket 最早的桶起点（下播后 live_session 缺失时的兜底）
  // 3. session_map.start_ms（第一条弹幕时间，最后手段）
  const l = db.prepare("SELECT start_ms FROM live_session WHERE session_id=?").get(sessionId);
  if (l && l.start_ms) return l.start_ms;
  const b = db.prepare("SELECT MIN(start_ms) m FROM session_bucket WHERE session_id=?").get(sessionId);
  if (b && b.m) return b.m;
  const r = db.prepare("SELECT start_ms FROM session_map WHERE session_id=?").get(sessionId);
  if (r && r.start_ms) return r.start_ms;
  // session_id 格式 uid-起始毫秒
  const p = String(sessionId).split("-");
  return p[1] && /^\d+$/.test(p[1]) ? Number(p[1]) : 0;
}

function skeyOf(db, sessionId) {
  const r = db.prepare("SELECT skey FROM session_map WHERE session_id=?").get(sessionId);
  return r ? r.skey : null;
}

/** 单场回放 */
function replay(db, q) {
  const id = q.get("id");
  const limit = Math.min(Number(q.get("limit")) || 500, 2000);
  const offset = Number(q.get("offset")) || 0;
  const typesStr = q.get("types");
  const kw = q.get("q") || "";
  const user = q.get("user") || "";
  const from = q.get("from");
  const to = q.get("to");

  const skey = skeyOf(db, id);
  if (!skey) return { total: 0, rows: [], offset, limit };
  const startMs = sessionStart(db, id);

  const types = typesStr ? String(typesStr).split(",").map(Number).filter(n => n > 0) : [];
  const ALL = [1, 2, 3, 4, 5, 6];
  const allSel = types.length >= 6 && ALL.every(t => types.indexOf(t) >= 0);
  const useTypes = (types.length && !allSel) ? types : null;

  // 昵称筛选先解析成 uid 集合（解码事件的 uname 是空的）
  let uidEq = null, uidSet = null;
  if (user) {
    if (/^\d+$/.test(user)) uidEq = Number(user);
    else {
      uidSet = new Set(db.prepare("SELECT uid FROM user WHERE uname LIKE ? LIMIT 501").all("%" + user + "%").map(r => Number(r.uid)));
      if (!uidSet.size) return { total: 0, rows: [], offset, limit };
    }
  }

  // 直播中的场次先从热区取，保证能看到实时弹幕
  const hasHot = !!db.prepare("SELECT 1 x FROM dm_hot WHERE skey=? LIMIT 1").get(skey);
  const blks = db.prepare("SELECT seq_from, seq_to, n_items, payload FROM dm_blob WHERE skey=? ORDER BY seq_from").all(skey);
  const all = hasHot ? allEvents(db, skey) : null;
  const totalItems = hasHot
    ? all.length
    : blks.reduce((a, b) => a + b.n_items, 0);
  const hasFilter = !!(useTypes || kw || uidEq !== null || uidSet || from || to);

  if (!hasFilter) {
    const f = offset + 1, t = Math.min(offset + limit, totalItems);
    const out = [];
    if (hasHot) {
      for (const e of all) if (e.seq >= f && e.seq <= t) out.push(e);
    } else {
      for (const b of blks) {
        if (b.seq_to < f || b.seq_from > t) continue;
        for (const e of load(db, skey, b.seq_from, b.payload)) {
          if (e.seq >= f && e.seq <= t) out.push(e);
        }
      }
    }
    fillNames(db, out);
    return { total: totalItems, rows: out.map(e => toRow(e, startMs, skey)), offset, limit, live: hasHot };
  }

  const matched = [];
  const scan = hasHot ? [all] : blks.map(b => load(db, skey, b.seq_from, b.payload));
  for (const arr of scan) {
    for (const e of arr) {
      if (useTypes && useTypes.indexOf(e.type) < 0) continue;
      if (uidEq !== null && Number(e.uid) !== uidEq) continue;
      if (uidSet && !uidSet.has(Number(e.uid))) continue;
      if (kw && String(e.text || "").indexOf(kw) < 0) continue;
      const rel = startMs ? (e.ts - startMs) : 0;
      if (from && rel < Number(from)) continue;
      if (to && rel > Number(to)) continue;
      matched.push(e);
    }
  }
  const total = matched.length;
  const rows = matched.slice(offset, offset + limit);
  fillNames(db, rows);
  return { total, rows: rows.map(e => toRow(e, startMs, skey)), offset, limit };
}

/** 场次 SC 列表 */
function sessionSc(db, q) {
  const id = q.get("id");
  const limit = Math.min(Number(q.get("limit")) || 200, 2000);
  const skey = skeyOf(db, id);
  if (!skey) return [];
  const startMs = sessionStart(db, id);
  const out = [];
  for (const e of allEvents(db, skey)) {
    if (e.type === 4) out.push(e);
  }
  fillNames(db, out);
  return out.slice(0, limit).map(e => ({
    id: skey * 1000000 + e.seq,
    ts_ms: e.ts,
    rel_sec: startMs ? (e.ts - startMs) : 0,
    uid: e.uid,
    text: e.text || "",
    uname: e.uname || "",
    extra: e.extra || null,
    price: e.price || 0,
    duration: 0,
  }));
}

/** 用户跨场次弹幕 */
function userDanmaku(db, q) {
  const uid = Number(q.get("uid")) || 0;
  const limit = Math.min(Number(q.get("limit")) || 200, 2000);
  const offset = Number(q.get("offset")) || 0;
  if (!uid) return { total: 0, rows: [], visits: [], hashes: [], uname: "", note: "缺少 uid" };

  let pos = getUserPositions(db, uid);
  const total = pos.length;
  const page = pos.slice(offset, offset + limit);

  const bySkey = new Map();
  for (const [sk, seq] of page) {
    if (!bySkey.has(sk)) bySkey.set(sk, new Set());
    bySkey.get(sk).add(seq);
  }
  const starts = new Map();
  for (const sk of bySkey.keys()) {
    const r = db.prepare("SELECT session_id, start_ms FROM session_map WHERE skey=?").get(sk);
    if (r) starts.set(sk, r.start_ms || sessionStart(db, r.session_id));
  }

  const rows = [];
  for (const [sk, seqSet] of bySkey) {
    const hasHot = !!db.prepare("SELECT 1 x FROM dm_hot WHERE skey=? LIMIT 1").get(sk);
    const lo = Math.min(...seqSet), hi = Math.max(...seqSet);
    const src = hasHot
      ? allEvents(db, sk).filter(e => seqSet.has(e.seq))
      : (() => {
          const acc = [];
          for (const b of db.prepare("SELECT seq_from, payload FROM dm_blob WHERE skey=? AND seq_to>=? AND seq_from<=?").all(sk, lo, hi)) {
            for (const e of load(db, sk, b.seq_from, b.payload)) if (seqSet.has(e.seq)) acc.push(e);
          }
          return acc;
        })();
    {
      const evs = src;
      fillNames(db, evs);
      for (const e of evs) {
        const r1 = toRow(e, starts.get(sk) || 0, sk);
        r1.skey = sk;
        r1.session_id = db.prepare("SELECT session_id FROM session_map WHERE skey=?").get(sk)?.session_id || "";
        rows.push(r1);
      }
    }
  }
  rows.sort((a, b) => a.ts_ms - b.ts_ms);
  const r2 = rows.slice(0, limit);
  const nameRow = db.prepare("SELECT uname FROM user WHERE uid=?").get(uid);
  return {
    total, rows: r2, visits: [], hashes: [],
    uname: nameRow ? (nameRow.uname || "") : "",
  };
}

/** 用户参与过的场次 */
function userSession(db, q) {
  const uid = Number(q.get("uid")) || 0;
  if (!uid) return { total: 0, rows: [] };
  const pos = getUserPositions(db, uid);
  const cnt = new Map();
  for (const [sk] of pos) cnt.set(sk, (cnt.get(sk) || 0) + 1);
  const rows = [];
  for (const [sk, n] of cnt) {
    const r = db.prepare("SELECT s.session_id, s.start_ms, s.uid, c.uname FROM session_map s LEFT JOIN channel c ON c.uid=s.uid WHERE s.skey=?").get(sk);
    if (r) rows.push({ session_id: r.session_id, start_ms: r.start_ms, uid: r.uid, uname: r.uname || "", count: n });
  }
  rows.sort((a, b) => b.start_ms - a.start_ms);
  return { total: rows.length, rows };
}

/** 实时弹幕流：热区优先 + 全局单调 maxId 游标 + 支持绝对时间窗 */
function stream(db, q) {
  const limit = Math.min(Number(q.get("limit")) || 300, 1000);
  // 【2026-12-13 修】前端传的是 after=，这里原来只认 maxId ——
  //   参数名不匹配导致 since 永远是 0，增量轮询从来没生效过：
  //   每 3 秒都在拉全量 500 条，叠加整场解码就是「看一会儿就卡死」。
  const since = Number(q.get("maxId") || q.get("after")) || 0;
  const fromTs = Number(q.get("from")) || 0;   // 绝对毫秒时间窗
  const toTs = Number(q.get("to")) || 0;
  const onlyUid = Number(q.get("uid")) || 0;   // 只看某个 uid 的全部事件
  const typesStr = q.get("types") || "";
  const types = typesStr ? String(typesStr).split(",").map(Number).filter(function(n){ return n > 0; }) : null;
  const onlySid = q.get("id") || "";           // 只看某一场

  // maxId 形如 skey*1e6+seq，拆回 (场次, 序号) 才能正确比较增量
  const sinceSkey = since > 0 ? Math.floor(since / 1000000) : 0;
  const sinceSeq = since > 0 ? since % 1000000 : 0;

  let candidates;
  if (onlySid) {
    candidates = db.prepare(
      "SELECT s.skey, s.session_id, s.start_ms, c.uname AS anchor" +
      " FROM session_map s LEFT JOIN channel c ON c.uid=s.uid" +
      " WHERE s.session_id=? LIMIT 1"
    ).all(onlySid);
  } else {
    candidates = db.prepare(
      "SELECT s.skey, s.session_id, s.start_ms, c.uname AS anchor" +
      " FROM session_map s LEFT JOIN channel c ON c.uid=s.uid" +
      " ORDER BY s.start_ms DESC LIMIT 12"
    ).all();
  }
  candidates = candidates.map(function(c){ c.realStart = sessionStart(db, c.session_id); return c; });

  const rows = [];
  for (const s0 of candidates) {
    // 【2026-12-13 优化】原来这里调 allEvents() 把整场解码进内存 ——
    //   实测最大场次 11.7 万条弹幕，单场解码 4~5 秒，前端每 3 秒轮询一次 → 请求堆积 → 页面卡死，
    //   并且内存暴涨把整台服务器拖崩（2026-12-13 07:0x 事故）。
    //   现在改成 recentEvents()：从**最新的块往前**按需读，凑够 limit*3 条就停。
    //   弹幕流本来就是看最近的，历史靠增量翻页，不需要一次全解。
    const events = recentEvents(db, s0.skey, Math.max(limit * 3, 600));
    // 紧凑格式不存 uname（省 47% 空间），这里从 user 表批量补一次
    try { fillNames(db, events); } catch (e) {}
    for (let i = events.length - 1; i >= 0; i--) {
      const e = events[i];
      const gid = s0.skey * 1000000 + e.seq;
      if (since > 0 && gid <= since) continue;
      if (fromTs && e.ts < fromTs) continue;
      if (toTs && e.ts > toTs) continue;
      if (onlyUid && Number(e.uid) !== onlyUid) continue;
      if (types && types.indexOf(Number(e.type)) < 0) continue;
      const r = toRow(e, s0.realStart || s0.start_ms, s0.skey);
      r.session_id = s0.session_id;
      r.anchor = s0.anchor || "";
      rows.push(r);
      if (rows.length >= limit * 3) break;
    }
    if (rows.length >= limit * 3) break;
  }

  rows.sort((a, b) => b.ts_ms - a.ts_ms);
  const out = rows.slice(0, limit);
  return {
    total: out.length,
    rows: out,
    maxId: out.length ? out[0].id : since,
    live: db.prepare("SELECT COUNT(*) n FROM dm_hot").get().n > 0,
  };
}

/** 跨场次时间窗扫描（主站靠 idx_dm_ts，v2 按场次解码后按时间过滤） */
function timeWindow(db, q) {
  const fromTs = Number(q.get("from")) || 0;
  const toTs = Number(q.get("to")) || 0;
  const limit = Math.min(Number(q.get("limit")) || 500, 2000);
  const typesStr = q.get("types");
  const kw = q.get("q") || "";
  const types = typesStr ? String(typesStr).split(",").map(Number).filter(n => n > 0) : null;

  if (!fromTs || !toTs) return { error: "需要 from 和 to（绝对毫秒）", total: 0, rows: [] };

  // 只扫时间范围覆盖到的场次
  const sess = db.prepare(
    "SELECT skey, session_id, start_ms FROM session_map WHERE start_ms<=? ORDER BY start_ms DESC LIMIT 200"
  ).all(toTs).map(function(c){ c.realStart = sessionStart(db, c.session_id); return c; });

  const rows = [];
  for (const s0 of sess) {
    const hit = [];
    for (const e of allEvents(db, s0.skey)) {
      if (e.ts < fromTs || e.ts > toTs) continue;
      if (types && types.indexOf(e.type) < 0) continue;
      if (kw && String(e.text || "").indexOf(kw) < 0) continue;
      hit.push(e);
      if (hit.length >= limit) break;
    }
    if (!hit.length) continue;
    fillNames(db, hit);                                    // 先补名（事件对象）
    for (const e of hit) {
      const r = toRow(e, s0.realStart || s0.start_ms, s0.skey);
      r.session_id = s0.session_id;
      rows.push(r);
      if (rows.length >= limit) break;
    }
    if (rows.length >= limit) break;
  }
  rows.sort((a, b) => a.ts_ms - b.ts_ms);
  return { total: rows.length, rows, from: fromTs, to: toTs };
}

/**
 * 本场洞察：直接读 dm_session_stat 里已算好的聚合
 * 这些数据主站前端从来没展示过（词云/Top5/舰长分层/盲盒），零额外存储成本
 */
function sessionInsight(db, q) {
  const id = q.get("id");
  const sm = db.prepare("SELECT skey, start_ms FROM session_map WHERE session_id=?").get(id);
  if (!sm) return { ready: false, reason: "场次不存在" };

  const st = db.prepare("SELECT * FROM dm_session_stat WHERE skey=?").get(sm.skey);
  if (!st) {
    // 直播中还没归档，没有统计
    const hot = db.prepare("SELECT COUNT(*) n FROM dm_hot WHERE skey=?").get(sm.skey).n;
    return { ready: false, reason: hot ? "直播中，下播后生成" : "暂无统计", live: hot > 0 };
  }

  const J = (s2) => { try { return s2 ? JSON.parse(s2) : null; } catch { return null; } };
  // dm_session_stat 里的 top_speakers / top_payers 只存了 uid，
  // 这里从 user 表批量补 uname（和 buildDetail 一样的做法）
  const fillU = (arr) => {
    if (!Array.isArray(arr)) return arr;
    const stmt = db.prepare("SELECT uname FROM user WHERE uid=?");
    const cache = new Map();
    return arr.map(function(x){
      if (!x || x.uname) return x;
      var u = Number(x.uid || x[0] || x.id || 0);
      if (!u) return x;
      if (!cache.has(u)) { try { var r = stmt.get(u); cache.set(u, r ? r.uname : null); } catch (e) { cache.set(u, null); } }
      var nm = cache.get(u);
      return nm ? Object.assign({}, x, { uname: nm, uid: u }) : x;
    });
  };
  return {
    ready: true,
    skey: sm.skey,
    danmaku: st.danmaku_count,
    interact: st.interact_count,
    payer: st.payer_count,
    speaker: st.speaker_count,
    medal_only: st.medal_only,
    guard: { gov: st.guard_gov, adm: st.guard_adm, cap: st.guard_cap },
    income: { gift: st.gift_income, guard: st.guard_income, sc: st.sc_income, total: st.total_income },
    box: { count: st.box_count, cost: st.box_cost, opened: st.box_opened },
    word_cloud: J(st.word_cloud) || [],
    top_texts: J(st.top_texts) || [],
    top_speakers: fillU(J(st.top_speakers) || []),
    top_payers: fillU(J(st.top_payers) || []),
    top_sc: J(st.top_sc) || [],
  };
}

module.exports = { replay, sessionSc, userDanmaku, userSession, stream, timeWindow, sessionInsight };
