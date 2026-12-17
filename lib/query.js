/** 查询层：场次列表 / 单场回放 / 用户跨场次发言 */
const { unpackBlock } = require('./codec');
const { getUserPositions } = require('./pos-merge');
const { fillNames } = require('./names');

// ---- 解码块 LRU 缓存 ----
// 实测每个 5000 条的块解码后约 1.78MB（373 字节/条）
// 所以不能只按块数限制：120 块就是 214MB，会撑爆 300MB 的服务上限
// 改为同时限制「块数」和「累计事件数」
const CACHE_MAX_BLOCKS = Number(process.env.CACHE_MAX_BLOCKS) || 40;
const CACHE_MAX_EVENTS = Number(process.env.CACHE_MAX_EVENTS) || 120000;  // 约 45MB
const BYTES_PER_EVENT = 373;

const CACHE = new Map();      // key = skey:seqFrom -> { events, n }
const CACHE_STAT = { hit: 0, miss: 0, evicted: 0 };
let cacheEvents = 0;

function cacheGet(key) {
  const v = CACHE.get(key);
  if (v) { CACHE_STAT.hit++; CACHE.delete(key); CACHE.set(key, v); }   // 移到末尾（LRU）
  else CACHE_STAT.miss++;
  return v;
}

function cachePut(key, events) {
  const n = events.length;
  if (n > CACHE_MAX_EVENTS) return;           // 单块就超上限，不缓存
  CACHE.set(key, { events, n });
  cacheEvents += n;
  while ((CACHE.size > CACHE_MAX_BLOCKS || cacheEvents > CACHE_MAX_EVENTS) && CACHE.size > 0) {
    const k = CACHE.keys().next().value;
    const old = CACHE.get(k);
    cacheEvents -= old ? old.n : 0;
    CACHE.delete(k);
    CACHE_STAT.evicted++;
  }
}

function cacheClear() { CACHE.clear(); cacheEvents = 0; }
function cacheStats() {
  return {
    ...CACHE_STAT,
    blocks: CACHE.size,
    maxBlocks: CACHE_MAX_BLOCKS,
    events: cacheEvents,
    maxEvents: CACHE_MAX_EVENTS,
    approxMB: Math.round(cacheEvents * BYTES_PER_EVENT / 1024 / 1024),
  };
}

/** 取一个块的解码结果（带缓存） */
function loadBlock(db, skey, seqFrom, payload) {
  const key = skey + ":" + seqFrom;
  const hit = cacheGet(key);
  if (hit) return hit.events;
  const { events } = unpackBlock(payload);
  for (let i = 0; i < events.length; i++) events[i].seq = seqFrom + i;
  cachePut(key, events);
  return events;
}

/** 场次列表 */
function listSessions(db, opts) {
  const o = opts || {};
  const where = [];
  const params = [];
  if (o.uid) { where.push("s.uid=?"); params.push(Number(o.uid)); }
  if (o.from) { where.push("s.start_ms>=?"); params.push(Number(o.from)); }
  if (o.to) { where.push("s.start_ms<?"); params.push(Number(o.to)); }
  const w = where.length ? " WHERE " + where.join(" AND ") : "";
  const total = db.prepare("SELECT COUNT(*) n FROM session_map s" + w).get(...params).n;
  const limit = Math.min(Number(o.limit) || 50, 500);
  const offset = Number(o.offset) || 0;
  const rows = db.prepare(
    "SELECT s.skey, s.session_id, s.uid, s.start_ms, c.uname," +
      " (SELECT COALESCE(SUM(n_items),0) FROM dm_blob WHERE skey=s.skey) AS n_items," +
      " (SELECT COUNT(*) FROM dm_blob WHERE skey=s.skey) AS n_blocks," +
      " t.danmaku_count, t.interact_count, t.payer_count, t.speaker_count, t.total_income" +
    " FROM session_map s" +
    " LEFT JOIN channel c ON c.uid=s.uid" +
    " LEFT JOIN dm_session_stat t ON t.skey=s.skey" +
    w +
    " ORDER BY s.start_ms DESC LIMIT ? OFFSET ?"
  ).all(...params, limit, offset);
  return { total, offset, limit, rows, hasMore: offset + rows.length < total };
}

/** 组装单场回放所需的条件判断 */
function makeFilter(db, opt) {
  // types 里可能有 0 或空值，过滤后若为空数组要归一成 null，
  // 否则空数组是真值，会把所有弹幕都筛掉
  const rawTypes = opt.types ? String(opt.types).split(",").map(Number).filter(n => n > 0) : [];
  // 6 种类型全选等于不筛选：前端用「默认全选、点击排除」时仍能走只读 1 块的快速路径
  const ALL = [1, 2, 3, 4, 5, 6];
  const allSelected = rawTypes.length >= 6 && ALL.every(t => rawTypes.indexOf(t) >= 0);
  const types = (rawTypes.length && !allSelected) ? rawTypes : null;
  const q = opt.q ? String(opt.q) : "";
  const user = opt.user ? String(opt.user) : "";
  const from = opt.from != null && isFinite(Number(opt.from)) ? Number(opt.from) : null;
  const to = opt.to != null && isFinite(Number(opt.to)) ? Number(opt.to) : null;
  const hasFilter = !!(types || q || user || from != null || to != null);

  // user 支持 uid 或昵称片段
  // 昵称必须在过滤前解析成 uid 集合：解码出来的事件里 uname 是空的
  // （actor 表不存昵称，按 uid 从 user 表补，补名发生在分页之后）
  let uidEq = null, uidSet = null, nameTruncated = false;
  if (user) {
    if (/^\d+$/.test(user)) {
      uidEq = Number(user);
    } else {
      const rows = db.prepare("SELECT uid FROM user WHERE uname LIKE ? LIMIT 501").all("%" + user + "%");
      if (rows.length > 500) { nameTruncated = true; rows.length = 500; }
      uidSet = new Set(rows.map(r => Number(r.uid)));
      if (uidSet.size === 0) {
        // 昵称无匹配，直接返回永不命中的过滤器
        return { types, q, user, from, to, hasFilter: true, uidEq, uidSet, nameTruncated, test: () => false };
      }
    }
  }

  return {
    types, q, user, from, to, hasFilter, uidEq, uidSet, nameTruncated,
    test(e, baseTs) {
      if (types && types.indexOf(e.type) < 0) return false;
      if (uidEq !== null && Number(e.uid) !== uidEq) return false;
      if (uidSet && !uidSet.has(Number(e.uid))) return false;
      if (q && String(e.text || "").indexOf(q) < 0) return false;
      if (from != null || to != null) {
        const rel = (e.ts - baseTs) / 1000;
        if (from != null && rel < from) return false;
        if (to != null && rel > to) return false;
      }
      return true;
    },
  };
}

/**
 * 单场回放
 * 无筛选时只加载需要的块；有筛选时全量扫描后分页
 */
function replaySession(db, skey, opts) {
  const o = opts || {};
  const limit = Math.min(Number(o.limit) || 500, 2000);
  const offset = Number(o.offset) || 0;
  const f = makeFilter(db, o);

  const blks = db.prepare("SELECT seq_from, seq_to, n_items, payload FROM dm_blob WHERE skey=? ORDER BY seq_from").all(skey);
  if (!blks.length) return { total: 0, offset, limit, rows: [], blocks: 0 };

  const totalItems = blks.reduce((a, b) => a + b.n_items, 0);

  // ---- 无筛选：直接算 seq 区间，只加载覆盖到的块 ----
  if (!f.hasFilter) {
    const fromSeq = offset + 1;
    const toSeq = Math.min(offset + limit, totalItems);
    const need = blks.filter(b => b.seq_to >= fromSeq && b.seq_from <= toSeq);
    const rows = [];
    for (const b of need) {
      const evs = loadBlock(db, skey, b.seq_from, b.payload);
      for (const e of evs) if (e.seq >= fromSeq && e.seq <= toSeq) rows.push(e);
    }
    fillNames(db, rows);
    return { total: totalItems, offset, limit, rows, blocks: need.length, hasMore: offset + rows.length < totalItems };
  }

  // ---- 有筛选：全量扫描（相对秒以该场第一条弹幕为基准） ----
  let firstTs = null;
  const matched = [];
  for (const b of blks) {
    const evs = loadBlock(db, skey, b.seq_from, b.payload);
    for (const e of evs) {
      if (firstTs === null) firstTs = e.ts;
      if (f.test(e, firstTs)) matched.push(e);
    }
  }
  const total = matched.length;
  const rows = matched.slice(offset, offset + limit);
  fillNames(db, rows);
  return { total, offset, limit, rows, blocks: blks.length, hasMore: offset + rows.length < total };
}

/**
 * 用户跨场次发言
 * 先查倒排拿位置，再按场次分组只加载命中的块
 */
function userMessages(db, uid, opts) {
  const o = opts || {};
  const limit = Math.min(Number(o.limit) || 500, 2000);
  const offset = Number(o.offset) || 0;
  const rawT = o.types ? String(o.types).split(",").map(Number).filter(n => n > 0) : [];
  const types = rawT.length ? rawT : null;
  const skeyEq = o.skey != null && isFinite(Number(o.skey)) ? Number(o.skey) : null;

  let pos = getUserPositions(db, Number(uid));
  if (!pos.length) return { total: 0, offset, limit, rows: [], hasMore: false };

  if (skeyEq !== null) pos = pos.filter(p => p[0] === skeyEq);
  if (types) pos = pos.filter(p => types.indexOf(p[2]) >= 0);

  const total = pos.length;
  const page = pos.slice(offset, offset + limit);
  if (!page.length) return { total, offset, limit, rows: [], hasMore: offset < total };

  // 按 skey 分组，每个块只加载一次
  const bySkey = new Map();
  for (const [sk, seq] of page) {
    if (!bySkey.has(sk)) bySkey.set(sk, new Set());
    bySkey.get(sk).add(seq);
  }

  const rows = [];
  for (const [sk, seqSet] of bySkey) {
    const blks = db.prepare("SELECT seq_from, seq_to, payload FROM dm_blob WHERE skey=? AND seq_to>=? AND seq_from<=? ORDER BY seq_from")
      .all(sk, Math.min(...seqSet), Math.max(...seqSet));
    for (const b of blks) {
      const evs = loadBlock(db, sk, b.seq_from, b.payload);
      for (const e of evs) if (seqSet.has(e.seq)) rows.push(e);
    }
  }
  rows.sort((a, b) => a.ts - b.ts);
  fillNames(db, rows);
  return { total, offset, limit, rows, hasMore: offset + page.length < total };
}

/** 单场详情 */
function sessionInfo(db, skey) {
  const s = db.prepare("SELECT s.*, c.uname FROM session_map s LEFT JOIN channel c ON c.uid=s.uid WHERE s.skey=?").get(skey);
  if (!s) return null;
  const st = db.prepare("SELECT * FROM dm_session_stat WHERE skey=?").get(skey);
  const nb = db.prepare("SELECT COUNT(*) n, COALESCE(SUM(n_items),0) items FROM dm_blob WHERE skey=?").get(skey);
  return { ...s, stat: st || null, blocks: nb.n, n_items: nb.items };
}

module.exports = { listSessions, replaySession, userMessages, sessionInfo, makeFilter, cacheClear, cacheStats };
