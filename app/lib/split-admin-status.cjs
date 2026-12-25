#!/usr/bin/env node
'use strict';
/* split-admin-status.cjs — read-only admin status for the 采集/消费分离 stack
 *   danmaku-split-collector (标准 unit 或临时 *-handover unit) + danmaku-split-consumer.
 *
 * 为什么需要它：管理页的「raw 拆分健康」原先只认 lib/raw-admin-status.cjs，那是给早先回退掉的老「raw 三服务」
 * （danmaku-raw-collector / raw-authority / main-raw-consumer）写的：要求 authority + index-main 两个 lease、
 * raw_authority_* / dm_stage_* 表、raw-split-state/ 下 collector/authority/main-projection 三个状态文件。
 * 老服务停用 + 45 张表已 DROP 后这些检查永远失败 → 面板恒报「异常」。分离架构（split collector + consumer）
 * 里真相是：只需要 index-main 一个 lease + split collector 的实时状态文件。
 *
 * Web 只读：固定 SELECT（调用方传入的 sqlite 句柄）+ 读 collector 状态 JSON；不写 DB/文件、不调 systemctl。
 * 由 app/server.js 的 GET /api/admin/raw-split/status 在 _adminSplitStackActive() 为真时调用。
 *
 * 输出：{ schema, mode:'split', generatedAt, readOnly, available, staleMs, stallLimitMs, tables,
 *         raw, leases, queue, cursors, collector, dmHot, sessions, warnings, reasons, healthy }
 */
const fs = require('node:fs');
const path = require('node:path');

const SCHEMA = 'admin-split-status-v1';
const DEFAULT_STALE_MS = 30000;        // split collector 状态文件约每 5s 写一次；30s 没更新算 stale
const DEFAULT_STALL_LIMIT_MS = 120000; // 启动期 >2 分钟没进展算卡住
const EXPECTED_CONSUMERS = ['index-main']; // split consumer（raw-consumer-lite）的 lease 名
const MAX_STATUS_FILE_BYTES = 4 * 1024 * 1024;
const BACKLOG_WARN_ROWS = 1000;        // 与 tools/监控/health-check.js 的 🟡 阈值一致
const LAG_WARN_MS = 90000;
const FRESH_WARN_MS = 60000;

function pidAlive(pid) {
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 0) return false;
  try { process.kill(n, 0); return true; } catch (_) { return false; }
}
function num(v) { return v === null || v === undefined ? 0 : (Number.isFinite(Number(v)) ? Number(v) : 0); }
function numOrNull(v) { return v === null || v === undefined ? null : (Number.isFinite(Number(v)) ? Number(v) : null); }
function ageOf(now, ts) { return ts === null || ts === undefined ? null : Math.max(0, now - Number(ts)); }

function safeTableExists(db, name) {
  try { return !!db.prepare("SELECT 1 AS x FROM sqlite_master WHERE type='table' AND name=?").get(name); }
  catch (_) { return false; }
}

/* 与 raw-admin-status.cjs / raw-frame-queue.cjs rawQueueLag() 同算法：只列 pending 的行。 */
function queueLagFor(db, consumer, hasScope, now) {
  let scopes = [];
  if (hasScope) { try { scopes = db.prepare('SELECT uid FROM raw_consumer_scope WHERE consumer=? ORDER BY uid').all(consumer).map(r => Number(r.uid)); } catch (_) { scopes = []; } }
  const global = scopes.includes(0);
  const scoped = scopes.filter(u => u > 0);
  let rows = [];
  if (global) {
    rows = db.prepare('SELECT f.stream_id, COUNT(*) AS pending_rows, COALESCE(SUM(f.byte_len),0) AS pending_bytes, MIN(f.received_ms) AS oldest_ms, MAX(f.source_seq) AS max_seq FROM raw_frame f LEFT JOIN raw_frame_cursor c ON c.consumer=? AND c.stream_id=f.stream_id WHERE f.source_seq>COALESCE(c.last_complete_seq,0) GROUP BY f.stream_id ORDER BY f.stream_id').all(consumer);
  } else if (scoped.length) {
    const ph = scoped.map(() => '?').join(',');
    rows = db.prepare('SELECT f.stream_id, COUNT(*) AS pending_rows, COALESCE(SUM(f.byte_len),0) AS pending_bytes, MIN(f.received_ms) AS oldest_ms, MAX(f.source_seq) AS max_seq FROM raw_frame f LEFT JOIN raw_frame_cursor c ON c.consumer=? AND c.stream_id=f.stream_id WHERE f.source_seq>COALESCE(c.last_complete_seq,0) AND f.uid IN (' + ph + ') GROUP BY f.stream_id ORDER BY f.stream_id').all(consumer, ...scoped.map(String));
  }
  const streams = rows.map(r => ({ streamId: String(r.stream_id), pendingRows: num(r.pending_rows), pendingBytes: num(r.pending_bytes), oldestMs: numOrNull(r.oldest_ms), maxSeq: num(r.max_seq) }));
  const pendingRows = streams.reduce((a, r) => a + r.pendingRows, 0);
  const pendingBytes = streams.reduce((a, r) => a + r.pendingBytes, 0);
  let oldest = null;
  for (const r of streams) { if (r.oldestMs !== null && (oldest === null || r.oldestMs < oldest)) oldest = r.oldestMs; }
  return { consumer: String(consumer), pendingRows, pendingBytes, oldestPendingMs: oldest, lagMs: oldest === null ? 0 : Math.max(0, now - oldest), streams };
}

function readStatusJson(file) {
  try {
    if (!fs.existsSync(file)) return null;
    const st = fs.statSync(file);
    if (!st.isFile() || st.size > MAX_STATUS_FILE_BYTES) return null;
    const body = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
    const updated = numOrNull(body.updatedMs !== undefined ? body.updatedMs : (body.updatedAt !== undefined ? body.updatedAt : body.updated_ms));
    if (updated === null) return null;
    return { file: path.basename(file), updatedMs: updated, body };
  } catch (_) { return null; }
}

/* rawsplit/status/ 里可能有多个 collector 状态文件：标准 unit 写 collector-status.json；
 * 临时交接 unit 写 handover*-new-status.json；还有控制文件 handover.json（无 updatedMs，自动被忽略）。
 * 取 updatedMs 最新的那个（正在跑的进程一直在写）。 */
function pickCollectorStatus(statusDir) {
  if (!statusDir) return null;
  let best = null;
  try {
    for (const name of fs.readdirSync(statusDir)) {
      if (!name.endsWith('.json')) continue;
      const f = readStatusJson(path.join(statusDir, name));
      if (f && (!best || f.updatedMs > best.updatedMs)) best = f;
    }
  } catch (_) { return null; }
  return best;
}

function summarizeCollector(f, now, staleMs, unit) {
  if (!f) return { file: null, unit: unit || null, exists: false, error: 'missing', fresh: false, pidAlive: false };
  const b = f.body;
  const pid = numOrNull(b.pid);
  const out = {
    file: f.file, unit: unit || null, exists: true, error: null,
    updatedMs: f.updatedMs, ageMs: ageOf(now, f.updatedMs), fresh: now - f.updatedMs <= staleMs,
    pid, pidAlive: pid ? pidAlive(pid) : false,
    stopped: b.stopped === true, rawOnly: b.rawOnly === true, fatal: b.fatal ? String(b.fatal) : null,
    startup: null, rooms: null,
  };
  const s = b.startup && typeof b.startup === 'object' ? b.startup : null;
  if (s) out.startup = {
    total: num(s.total), ready: num(s.ready), error: num(s.error), pending: num(s.pending), starting: num(s.starting), stopped: num(s.stopped),
    done: s.done === true, finished: s.finished === true, elapsedMs: num(s.elapsedMs), stalledMs: num(s.stalledMs),
    lastProgressAgeMs: numOrNull(s.lastProgressAgeMs), concurrency: num(s.concurrency), active: num(s.active), progressWrites: num(s.progressWrites),
  };
  const rooms = Array.isArray(b.rooms) ? b.rooms : null;
  if (rooms) {
    let authenticated = 0, appended = 0, duplicate = 0, failed = 0, backpressure = 0, lastErrors = 0, errored = 0;
    for (const r of rooms) {
      if (r && r.authenticated === true) authenticated += 1;
      if (r && r.startError) { errored += 1; lastErrors += 1; }
      const sink = r && r.sink;
      if (sink) { appended += num(sink.appended); duplicate += num(sink.duplicate); failed += num(sink.failed); backpressure += num(sink.backpressure); if (sink.lastError) lastErrors += 1; }
    }
    out.rooms = { total: rooms.length, authenticated, appended, duplicate, failed, backpressure, lastErrors, errored };
  }
  return out;
}

function collectSplitAdminStatus(options = {}) {
  const db = options.db;
  if (!db || typeof db.prepare !== 'function') throw new Error('SPLIT_ADMIN_DB_REQUIRED');
  const now = Number.isFinite(Number(options.now)) ? Number(options.now) : Date.now();
  const staleMs = Math.max(1000, Number(options.staleMs) || DEFAULT_STALE_MS);
  const stallLimitMs = Math.max(1000, Number(options.stallLimitMs) || DEFAULT_STALL_LIMIT_MS);
  const statusDir = options.statusDir ? path.resolve(options.statusDir) : null;
  const unit = options.unit ? String(options.unit) : null;

  const reasons = [];
  const warnings = [];
  const tables = {};
  for (const t of ['raw_frame', 'raw_frame_cursor', 'raw_consumer_lease', 'raw_consumer_scope', 'dm_hot', 'live_session']) tables[t] = safeTableExists(db, t);
  const has = t => tables[t] === true;

  const out = {
    schema: SCHEMA, mode: 'split', generatedAt: now, readOnly: true,
    available: has('raw_frame') && has('raw_frame_cursor') && has('raw_consumer_lease'),
    staleMs, stallLimitMs, tables,
    raw: null, leases: [], queue: [], cursors: [], collector: null, dmHot: null, sessions: null,
    warnings, reasons, healthy: false,
  };

  try {
    if (!has('raw_consumer_lease')) reasons.push('MISSING_RAW_LEASE_TABLE');
    if (!has('raw_frame')) reasons.push('MISSING_RAW_FRAME_TABLE');
    if (!has('raw_frame_cursor')) reasons.push('MISSING_RAW_CURSOR_TABLE');

    if (has('raw_frame')) {
      const r = db.prepare('SELECT COUNT(*) AS rows, COALESCE(SUM(byte_len),0) AS bytes, MIN(received_ms) AS oldest_ms, MAX(received_ms) AS newest_ms FROM raw_frame').get();
      out.raw = { rows: num(r.rows), bytes: num(r.bytes), oldestMs: numOrNull(r.oldest_ms), newestMs: numOrNull(r.newest_ms), ageMs: r.oldest_ms === null ? 0 : Math.max(0, now - Number(r.oldest_ms)), newestAgeMs: ageOf(now, numOrNull(r.newest_ms)) };
    }

    const scopes = {};
    if (has('raw_consumer_scope')) {
      try { for (const r of db.prepare('SELECT consumer,uid FROM raw_consumer_scope ORDER BY consumer,uid').all()) { const k = String(r.consumer); (scopes[k] || (scopes[k] = [])).push(Number(r.uid)); } } catch (_) {}
    }
    if (has('raw_consumer_lease') && !has('raw_consumer_scope')) warnings.push('RAW_SCOPE_TABLE_ABSENT');
    if (has('raw_consumer_lease')) {
      for (const r of db.prepare('SELECT consumer,owner,token,expires_at,updated_ms FROM raw_consumer_lease ORDER BY consumer').all()) {
        const consumer = String(r.consumer);
        const owner = r.owner === null || r.owner === undefined ? null : String(r.owner);
        const expiresAt = num(r.expires_at);
        out.leases.push({ consumer, owner, token: num(r.token), expiresAt, expired: !owner || expiresAt <= now, updatedMs: num(r.updated_ms), ageMs: ageOf(now, numOrNull(r.updated_ms)), scopes: scopes[consumer] || [] });
      }
      for (const name of EXPECTED_CONSUMERS) {
        const l = out.leases.find(x => x.consumer === name);
        if (!l) reasons.push('MISSING_CONSUMER_LEASE ' + name);
        else if (!l.owner || l.expired) reasons.push('CONSUMER_LEASE_NOT_ACTIVE ' + name + ' token=' + l.token);
        else if ((l.expiresAt - l.updatedMs) > 0 && (now - l.updatedMs) > (l.expiresAt - l.updatedMs) * 0.8) warnings.push('CONSUMER_LEASE_TOUCH_LATE ' + name + ' ageMs=' + l.ageMs);
      }
      if (has('raw_frame_cursor') && has('raw_frame')) {
        for (const l of out.leases) { try { out.queue.push(queueLagFor(db, l.consumer, has('raw_consumer_scope'), now)); } catch (e) { out.queue.push({ consumer: l.consumer, error: String((e && e.message) || e) }); } }
      }
      if (has('raw_consumer_scope')) { for (const l of out.leases) { if (!(l.consumer in scopes)) warnings.push('CONSUMER_SCOPE_NOT_REGISTERED ' + l.consumer); } }
    }
    if (has('raw_frame_cursor')) {
      try {
        out.cursors = db.prepare('SELECT consumer, COUNT(*) AS streams, COALESCE(SUM(last_complete_seq),0) AS last_complete_sum, COALESCE(SUM(CASE WHEN pending_seq IS NOT NULL THEN 1 ELSE 0 END),0) AS pending_streams, MAX(updated_ms) AS updated_max, MIN(updated_ms) AS updated_min FROM raw_frame_cursor GROUP BY consumer ORDER BY consumer').all().map(r => ({ consumer: String(r.consumer), streams: num(r.streams), lastCompleteSum: num(r.last_complete_sum), pendingStreams: num(r.pending_streams), latestUpdatedMs: numOrNull(r.updated_max), earliestUpdatedMs: numOrNull(r.updated_min) }));
      } catch (e) { warnings.push('RAW_CURSOR_SUMMARY_FAILED: ' + String((e && e.message) || e)); }
    }
    if (has('dm_hot')) {
      try { const r = db.prepare('SELECT COUNT(*) AS rows, MAX(ts_ms) AS max_ts_ms FROM dm_hot').get(); out.dmHot = { rows: num(r.rows), maxTsMs: numOrNull(r.max_ts_ms), ageMs: ageOf(now, numOrNull(r.max_ts_ms)) }; } catch (e) { warnings.push('DM_HOT_READ_FAILED: ' + String((e && e.message) || e)); }
    } else warnings.push('DM_HOT_TABLE_ABSENT');
    if (has('live_session')) {
      try { const r = db.prepare("SELECT COUNT(*) AS live FROM live_session WHERE status='live'").get(); out.sessions = { live: num(r.live) }; } catch (_) {}
    }

    // ---- collector（split-collector，标准或临时交接 unit）----
    const cf = pickCollectorStatus(statusDir);
    out.collector = summarizeCollector(cf, now, staleMs, unit);
    const co = out.collector;
    if (!co.exists) reasons.push('COLLECTOR_STATUS_MISSING');
    else {
      if (!co.fresh) reasons.push('COLLECTOR_STATUS_STALE ageMs=' + co.ageMs);
      if (!co.pidAlive) reasons.push('COLLECTOR_PID_DEAD pid=' + co.pid);
      if (co.stopped) reasons.push('COLLECTOR_STOPPED');
      if (co.fatal) reasons.push('COLLECTOR_FATAL: ' + co.fatal);
      const s = co.startup;
      if (s) {
        if (s.error > 0) reasons.push('COLLECTOR_STARTUP_ERRORS ' + s.error + ' (ready ' + s.ready + '/' + s.total + ')');
        if (!s.done && s.stalledMs > stallLimitMs) reasons.push('COLLECTOR_START_STALLED ready=' + s.ready + '/' + s.total + ' lastProgressAgeMs=' + s.lastProgressAgeMs);
        if (!s.done && s.error === 0) warnings.push('COLLECTOR_STARTUP_IN_PROGRESS ready=' + s.ready + '/' + s.total);
      }
      if (co.rooms && co.rooms.failed > 0) warnings.push('COLLECTOR_SINK_FAILED ' + co.rooms.failed);
    }

    // ---- 消费侧积压（与 health-check 同阈值，只提示不判死）----
    for (const q of out.queue) {
      if (q.error) continue;
      if ((q.pendingRows || 0) > BACKLOG_WARN_ROWS) warnings.push('QUEUE_BACKLOG ' + q.consumer + ' rows=' + q.pendingRows);
      if ((q.lagMs || 0) > LAG_WARN_MS) warnings.push('QUEUE_LAG ' + q.consumer + ' lagMs=' + q.lagMs);
    }
    const liveNow = out.sessions ? out.sessions.live : 0;
    if (liveNow > 0) {
      if (out.raw && out.raw.newestAgeMs !== null && out.raw.newestAgeMs > FRESH_WARN_MS) warnings.push('RAW_FRAME_STALE newestAgeMs=' + out.raw.newestAgeMs);
      if (out.dmHot && out.dmHot.ageMs !== null && out.dmHot.ageMs > FRESH_WARN_MS) warnings.push('DM_HOT_STALE ageMs=' + out.dmHot.ageMs);
    }
  } catch (e) {
    reasons.push('HEALTH_QUERY_FAILED: ' + String((e && e.message) || e));
  }

  out.healthy = reasons.length === 0;
  return out;
}

module.exports = { SCHEMA, DEFAULT_STALE_MS, DEFAULT_STALL_LIMIT_MS, EXPECTED_CONSUMERS, pidAlive, queueLagFor, pickCollectorStatus, collectSplitAdminStatus };
