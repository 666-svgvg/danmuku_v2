#!/usr/bin/env node
'use strict';
/* raw-frame-queue.cjs — default-off raw capture queue with durable consumer ownership.
 * Collector side: appendRawFrame() stores exact WS binary payload before any parsing; capacity limits
 * reject (backpressure) instead of dropping/overwriting. Consumer side: one leased owner per consumer,
 * monotonic fencing token, ordinal cursor committed in the same transaction as the real stage append
 * (wire.collect external.commit calls markOrdinalHandled/markFrameComplete). Maintenance: lag + prune of
 * fully-consumed rows only. This module never opens a socket, parses, or writes business tables. */
const crypto = require('node:crypto');

const RAW_FRAME_SCHEMA = `
CREATE TABLE IF NOT EXISTS raw_frame (
  stream_id      TEXT    NOT NULL CHECK(length(stream_id) > 0),
  source_seq     INTEGER NOT NULL CHECK(source_seq > 0),
  uid            TEXT    NOT NULL,
  room_id        TEXT    NOT NULL,
  received_ms    INTEGER NOT NULL CHECK(received_ms >= 0),
  byte_len       INTEGER NOT NULL CHECK(byte_len >= 0),
  frame_sha256   TEXT    NOT NULL CHECK(length(frame_sha256) = 64),
  frame          BLOB    NOT NULL,
  PRIMARY KEY (stream_id, source_seq)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS raw_frame_cursor (
  consumer           TEXT    NOT NULL CHECK(length(consumer) > 0),
  stream_id          TEXT    NOT NULL CHECK(length(stream_id) > 0),
  last_complete_seq  INTEGER NOT NULL DEFAULT 0 CHECK(last_complete_seq >= 0),
  pending_seq        INTEGER CHECK(pending_seq IS NULL OR pending_seq > last_complete_seq),
  next_ordinal       INTEGER NOT NULL DEFAULT 1 CHECK(next_ordinal >= 1),
  updated_ms         INTEGER NOT NULL CHECK(updated_ms >= 0),
  PRIMARY KEY (consumer, stream_id),
  CHECK ((pending_seq IS NULL AND next_ordinal = 1) OR (pending_seq IS NOT NULL AND next_ordinal > 1))
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS raw_consumer_lease (
  consumer     TEXT    PRIMARY KEY CHECK(length(consumer) > 0),
  owner        TEXT,
  token        INTEGER NOT NULL CHECK(token >= 0),
  expires_at   INTEGER NOT NULL DEFAULT 0 CHECK(expires_at >= 0),
  updated_ms   INTEGER NOT NULL DEFAULT 0 CHECK(updated_ms >= 0)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS raw_consumer_scope (
  consumer TEXT    NOT NULL CHECK(length(consumer) > 0),
  uid      INTEGER NOT NULL CHECK(uid >= 0),
  PRIMARY KEY (consumer, uid)
) WITHOUT ROWID;`;

function rawError(code, message, detail) { const e = new Error(message || code); e.code = code; if (detail !== undefined) e.detail = detail; return e; }
function ensureRawFrameSchema(db) {
  if (!db || typeof db.exec !== 'function') throw new Error('RAW_QUEUE_NEEDS_DB');
  db.exec(RAW_FRAME_SCHEMA);
  return { ok: true, tables: ['raw_frame', 'raw_frame_cursor', 'raw_consumer_lease'] };
}
function nonEmpty(value, label) { const text = String(value === undefined || value === null ? '' : value); if (!text) throw new Error('RAW_QUEUE_INVALID_' + label); return text; }
function positiveInt(value, label) { const number = Number(value); if (!Number.isSafeInteger(number) || number < 1) throw new Error('RAW_QUEUE_INVALID_' + label + ': ' + String(value)); return number; }
function bytesOf(value) {
  if (Buffer.isBuffer(value)) return Buffer.from(value);
  if (value instanceof Uint8Array) return Buffer.from(value);
  if (value instanceof ArrayBuffer) return Buffer.from(value);
  throw new Error('RAW_QUEUE_FRAME_MUST_BE_BINARY');
}
function sha256(bytes) { return crypto.createHash('sha256').update(bytes).digest('hex'); }

function rawQueueUsage(db) {
  const r = db.prepare('SELECT COUNT(*) AS rows, COALESCE(SUM(byte_len),0) AS bytes, MIN(received_ms) AS oldest_ms FROM raw_frame').get();
  return { rows: Number(r.rows) || 0, bytes: Number(r.bytes) || 0, oldestMs: r.oldest_ms === null ? null : Number(r.oldest_ms) };
}

/* Single autocommit INSERT is the durable acknowledgement. Same identity+same bytes => duplicate.
 * Same identity+other bytes => RAW_FRAME_IDENTITY_CONFLICT and original stays. Optional maxBytes/maxRows
 * cap growth (new identities only); over cap => RAW_QUEUE_BACKPRESSURE and nothing is written. */
const _STMT_CACHE = new WeakMap();
function _stmt(db, sql) { let m = _STMT_CACHE.get(db); if (!m) { m = new Map(); _STMT_CACHE.set(db, m); } let st = m.get(sql); if (!st) { st = db.prepare(sql); m.set(sql, st); } return st; }
function appendRawFrame(db, input = {}) {
  if (!db || typeof db.prepare !== 'function') throw new Error('RAW_QUEUE_NEEDS_DB');
  const streamId = nonEmpty(input.stream_id !== undefined ? input.stream_id : input.streamId, 'STREAM_ID');
  const sourceSeq = positiveInt(input.source_seq !== undefined ? input.source_seq : input.sourceSeq, 'SOURCE_SEQ');
  const receivedMs = Number(input.received_ms !== undefined ? input.received_ms : input.receivedMs);
  if (!Number.isSafeInteger(receivedMs) || receivedMs < 0) throw new Error('RAW_QUEUE_INVALID_RECEIVED_MS');
  const bytes = bytesOf(input.bytes !== undefined ? input.bytes : input.raw);
  const digest = sha256(bytes);
  const uid = String(input.uid === undefined || input.uid === null ? '' : input.uid);
  const roomId = String(input.room_id !== undefined ? input.room_id : (input.roomId === undefined ? '' : input.roomId));
  // 去掉每帧的 SELECT 预查重：直接 INSERT，撞主键（重复帧）走下面的 catch 判重分支。
  const maxBytes = Number(input.maxBytes) > 0 ? Number(input.maxBytes) : 0;
  const maxRows = Number(input.maxRows) > 0 ? Number(input.maxRows) : 0;
  if (maxBytes || maxRows) {
    const usage = rawQueueUsage(db);
    if ((maxBytes && usage.bytes + bytes.length > maxBytes) || (maxRows && usage.rows + 1 > maxRows)) {
      throw rawError('RAW_QUEUE_BACKPRESSURE', 'RAW_QUEUE_BACKPRESSURE: usage=' + JSON.stringify(usage) + ' incomingBytes=' + bytes.length + ' maxBytes=' + maxBytes + ' maxRows=' + maxRows, { usage, incomingBytes: bytes.length, maxBytes, maxRows });
    }
  }
  try {
    _stmt(db, 'INSERT INTO raw_frame(stream_id,source_seq,uid,room_id,received_ms,byte_len,frame_sha256,frame) VALUES(?,?,?,?,?,?,?,?)')
      .run(streamId, sourceSeq, uid, roomId, receivedMs, bytes.length, digest, bytes);
    return { status: 'appended', streamId, sourceSeq, byteLen: bytes.length, sha256: digest };
  } catch (error) {
    const again = db.prepare('SELECT frame_sha256, byte_len FROM raw_frame WHERE stream_id=? AND source_seq=?').get(streamId, sourceSeq);
    if (again) {
      if (String(again.frame_sha256) === digest && Number(again.byte_len) === bytes.length) return { status: 'duplicate', streamId, sourceSeq, byteLen: bytes.length, sha256: digest };
      throw rawError('RAW_FRAME_IDENTITY_CONFLICT', 'RAW_FRAME_IDENTITY_CONFLICT: ' + streamId + '#' + sourceSeq);
    }
    throw error;
  }
}
function listRawStreamIds(db) { return db.prepare('SELECT DISTINCT stream_id FROM raw_frame ORDER BY stream_id').all().map(row => String(row.stream_id)); }
function listRawStreamIdsForUid(db, uid) { return db.prepare('SELECT DISTINCT stream_id FROM raw_frame WHERE uid=? ORDER BY stream_id').all(String(uid)).map(row => String(row.stream_id)); }

/* ===== consumer ownership: one active raw consumer name, monotonic fencing token ===== */
function getRawLease(db, consumer) {
  const r = db.prepare('SELECT consumer,owner,token,expires_at,updated_ms FROM raw_consumer_lease WHERE consumer=?').get(String(consumer));
  if (!r) return null;
  return { consumer: String(r.consumer), owner: r.owner === null ? null : String(r.owner), token: Number(r.token), expiresAt: Number(r.expires_at), updatedMs: Number(r.updated_ms) };
}
function acquireRawLease(db, consumer, owner, ttlMs, now = Date.now(), options = {}) {
  const name = nonEmpty(consumer, 'CONSUMER'); const who = nonEmpty(owner, 'OWNER'); const ttl = positiveInt(ttlMs, 'LEASE_TTL_MS');
  db.exec('BEGIN IMMEDIATE');
  try {
    const row = getRawLease(db, name);
    if (row && row.owner && row.owner !== who && row.expiresAt > now) throw rawError('RAW_CONSUMER_LEASE_HELD', 'RAW_CONSUMER_LEASE_HELD ' + name + ' holder=' + row.owner + ' expiresAt=' + row.expiresAt, row);
    const token = (row ? row.token : 0) + 1;
    db.prepare('INSERT INTO raw_consumer_lease(consumer,owner,token,expires_at,updated_ms) VALUES(?,?,?,?,?) ON CONFLICT(consumer) DO UPDATE SET owner=excluded.owner,token=excluded.token,expires_at=excluded.expires_at,updated_ms=excluded.updated_ms').run(name, who, token, now + ttl, now);
    // uid=0 is a global consumer (authority); a positive uid scopes this lease to one anchor room. Registration persists across release for retention.
    const scopeUid = Math.max(0, Number(options.scopeUid) || 0); db.prepare('INSERT OR IGNORE INTO raw_consumer_scope(consumer,uid) VALUES(?,?)').run(name, scopeUid);
    db.exec('COMMIT');
    return { consumer: name, owner: who, token, expiresAt: now + ttl, updatedMs: now };
  } catch (error) { try { db.exec('ROLLBACK'); } catch (_) {} throw error; }
}
function assertRawLease(db, lease, now = Date.now()) {
  if (!lease || !lease.consumer || !lease.owner || !Number.isInteger(Number(lease.token))) throw rawError('RAW_CONSUMER_LEASE_REQUIRED', 'RAW_CONSUMER_LEASE_REQUIRED');
  const row = getRawLease(db, lease.consumer);
  if (!row || row.owner !== lease.owner || row.token !== Number(lease.token) || row.expiresAt <= now) throw rawError('RAW_CONSUMER_LEASE_LOST', 'RAW_CONSUMER_LEASE_LOST ' + lease.consumer + ' owner=' + lease.owner + ' token=' + lease.token, row);
  return row;
}
function renewRawLease(db, lease, ttlMs, now = Date.now()) {
  const ttl = positiveInt(ttlMs, 'LEASE_TTL_MS');
  db.exec('BEGIN IMMEDIATE');
  try {
    assertRawLease(db, lease, now);
    const expiresAt = now + ttl;
    const r = db.prepare('UPDATE raw_consumer_lease SET expires_at=?,updated_ms=? WHERE consumer=? AND owner=? AND token=?').run(expiresAt, now, lease.consumer, lease.owner, Number(lease.token));
    if (Number(r.changes) !== 1) throw rawError('RAW_CONSUMER_LEASE_LOST', 'RAW_CONSUMER_LEASE_LOST renew');
    db.exec('COMMIT'); lease.expiresAt = expiresAt; lease.updatedMs = now; return getRawLease(db, lease.consumer);
  } catch (error) { try { db.exec('ROLLBACK'); } catch (_) {} throw error; }
}
function releaseRawLease(db, lease, now = Date.now()) {
  if (!lease || !lease.consumer || !lease.owner) return false;
  db.exec('BEGIN IMMEDIATE');
  try {
    const r = db.prepare('UPDATE raw_consumer_lease SET owner=NULL,expires_at=0,updated_ms=? WHERE consumer=? AND owner=? AND token=?').run(now, lease.consumer, lease.owner, Number(lease.token));
    if (Number(r.changes) !== 1) throw rawError('RAW_CONSUMER_LEASE_LOST', 'RAW_CONSUMER_LEASE_LOST release');
    db.exec('COMMIT'); lease.expiresAt = 0; return true;
  } catch (error) { try { db.exec('ROLLBACK'); } catch (_) {} throw error; }
}

/* ===== durable raw cursor (consumer-name scoped; every production write is fenced) ===== */
function readCursor(db, consumer, streamId) {
  const row = db.prepare('SELECT last_complete_seq, pending_seq, next_ordinal, updated_ms FROM raw_frame_cursor WHERE consumer=? AND stream_id=?').get(String(consumer), String(streamId));
  if (!row) return { consumer: String(consumer), streamId: String(streamId), lastCompleteSeq: 0, pendingSeq: null, nextOrdinal: 1, updatedMs: null };
  return { consumer: String(consumer), streamId: String(streamId), lastCompleteSeq: Number(row.last_complete_seq), pendingSeq: row.pending_seq === null ? null : Number(row.pending_seq), nextOrdinal: Number(row.next_ordinal), updatedMs: Number(row.updated_ms) };
}
function writeCursor(db, consumer, streamId, position, now) {
  const last = Number(position.lastCompleteSeq); const pending = position.pendingSeq === null || position.pendingSeq === undefined ? null : Number(position.pendingSeq); const ordinal = Number(position.nextOrdinal);
  if (!Number.isSafeInteger(last) || last < 0) throw new Error('RAW_CURSOR_INVALID_LAST');
  if (pending === null) { if (ordinal !== 1) throw new Error('RAW_CURSOR_INVALID_COMPLETE'); } else if (!Number.isSafeInteger(pending) || pending <= last || !Number.isSafeInteger(ordinal) || ordinal < 2) throw new Error('RAW_CURSOR_INVALID_PENDING');
  const at = Number.isSafeInteger(Number(now)) ? Number(now) : Date.now();
  db.prepare(`INSERT INTO raw_frame_cursor(consumer,stream_id,last_complete_seq,pending_seq,next_ordinal,updated_ms) VALUES(?,?,?,?,?,?)
    ON CONFLICT(consumer,stream_id) DO UPDATE SET last_complete_seq=excluded.last_complete_seq, pending_seq=excluded.pending_seq, next_ordinal=excluded.next_ordinal, updated_ms=excluded.updated_ms`).run(String(consumer), String(streamId), last, pending, ordinal, at);
  return { consumer: String(consumer), streamId: String(streamId), lastCompleteSeq: last, pendingSeq: pending, nextOrdinal: ordinal, updatedMs: at };
}
function markOrdinalHandled(db, consumer, streamId, frameSeq, ordinal, total, now, fence) {
  const seq = positiveInt(frameSeq, 'FRAME_SEQ'); const n = positiveInt(total, 'TOTAL'); const k = positiveInt(ordinal, 'ORDINAL');
  if (k > n) throw new Error('RAW_CURSOR_ORDINAL_OUT_OF_RANGE');
  if (fence) assertRawLease(db, fence, Number.isSafeInteger(Number(now)) ? Number(now) : Date.now());
  const cur = readCursor(db, consumer, streamId);
  if (cur.pendingSeq !== null) { if (cur.pendingSeq !== seq || cur.nextOrdinal !== k) throw new Error('RAW_CURSOR_POSITION_MISMATCH: at ' + seq + '/' + cur.nextOrdinal + ' got ' + seq + '/' + k); }
  else if (seq <= cur.lastCompleteSeq || k !== 1) throw new Error('RAW_CURSOR_NOT_AT_FRAME_START: last=' + cur.lastCompleteSeq + ' frame=' + seq + ' ordinal=' + k);
  if (k === n) return writeCursor(db, consumer, streamId, { lastCompleteSeq: seq, pendingSeq: null, nextOrdinal: 1 }, now);
  return writeCursor(db, consumer, streamId, { lastCompleteSeq: cur.lastCompleteSeq, pendingSeq: seq, nextOrdinal: k + 1 }, now);
}
function markFrameComplete(db, consumer, streamId, frameSeq, now, fence) {
  const seq = positiveInt(frameSeq, 'FRAME_SEQ');
  if (fence) assertRawLease(db, fence, Number.isSafeInteger(Number(now)) ? Number(now) : Date.now());
  const cur = readCursor(db, consumer, streamId);
  if (cur.pendingSeq !== null) throw new Error('RAW_CURSOR_POSITION_MISMATCH: cannot complete mid frame ' + seq + ' at ' + cur.pendingSeq + '/' + cur.nextOrdinal);
  if (seq <= cur.lastCompleteSeq) throw new Error('RAW_CURSOR_NOT_AT_FRAME_START: last=' + cur.lastCompleteSeq + ' frame=' + seq);
  return writeCursor(db, consumer, streamId, { lastCompleteSeq: seq, pendingSeq: null, nextOrdinal: 1 }, now);
}
function readNextRawFrame(db, consumer, streamId) {
  const cur = readCursor(db, consumer, streamId); let row; let startOrdinal;
  if (cur.pendingSeq !== null) {
    row = db.prepare('SELECT stream_id,source_seq,uid,room_id,received_ms,byte_len,frame_sha256,frame FROM raw_frame WHERE stream_id=? AND source_seq=?').get(String(streamId), cur.pendingSeq);
    if (!row) throw new Error('RAW_CURSOR_PENDING_FRAME_MISSING: ' + streamId + '#' + cur.pendingSeq);
    startOrdinal = cur.nextOrdinal;
  } else {
    row = db.prepare('SELECT stream_id,source_seq,uid,room_id,received_ms,byte_len,frame_sha256,frame FROM raw_frame WHERE stream_id=? AND source_seq>? ORDER BY source_seq LIMIT 1').get(String(streamId), cur.lastCompleteSeq);
    startOrdinal = 1;
  }
  if (!row) return null;
  const bytes = Buffer.from(row.frame);
  if (bytes.length !== Number(row.byte_len) || sha256(bytes) !== String(row.frame_sha256)) throw new Error('RAW_FRAME_BYTES_CORRUPT: ' + streamId + '#' + row.source_seq);
  return { stream_id: String(row.stream_id), source_seq: Number(row.source_seq), uid: String(row.uid), room_id: String(row.room_id), received_ms: Number(row.received_ms), bytes, frame_sha256: String(row.frame_sha256), startOrdinal, cursor: cur };
}

/* ===== lag/retention/backpressure metrics ===== */
function rawQueueLag(db, consumer, now = Date.now()) {
  const scopes = db.prepare('SELECT uid FROM raw_consumer_scope WHERE consumer=? ORDER BY uid').all(String(consumer)).map(r => Number(r.uid)); const global = scopes.includes(0); const scoped = scopes.filter(u => u > 0);
  let rows; if (global) rows = db.prepare('SELECT f.stream_id, COUNT(*) AS pending_rows, COALESCE(SUM(f.byte_len),0) AS pending_bytes, MIN(f.received_ms) AS oldest_ms, MAX(f.source_seq) AS max_seq FROM raw_frame f LEFT JOIN raw_frame_cursor c ON c.consumer=? AND c.stream_id=f.stream_id WHERE f.source_seq>COALESCE(c.last_complete_seq,0) GROUP BY f.stream_id ORDER BY f.stream_id').all(String(consumer));
  else if (scoped.length) { const placeholders = scoped.map(() => '?').join(','); rows = db.prepare('SELECT f.stream_id, COUNT(*) AS pending_rows, COALESCE(SUM(f.byte_len),0) AS pending_bytes, MIN(f.received_ms) AS oldest_ms, MAX(f.source_seq) AS max_seq FROM raw_frame f LEFT JOIN raw_frame_cursor c ON c.consumer=? AND c.stream_id=f.stream_id WHERE f.source_seq>COALESCE(c.last_complete_seq,0) AND f.uid IN (' + placeholders + ') GROUP BY f.stream_id ORDER BY f.stream_id').all(String(consumer), ...scoped.map(String)); } else rows = [];
  const streams = rows;
  const mapped = streams.map(r => ({ streamId: String(r.stream_id), pendingRows: Number(r.pending_rows), pendingBytes: Number(r.pending_bytes), oldestMs: r.oldest_ms === null ? null : Number(r.oldest_ms), maxSeq: Number(r.max_seq) }));
  const pendingRows = mapped.reduce((n, r) => n + r.pendingRows, 0); const pendingBytes = mapped.reduce((n, r) => n + r.pendingBytes, 0);
  const oldest = mapped.filter(r => r.oldestMs !== null).reduce((m, r) => m === null || r.oldestMs < m ? r.oldestMs : m, null);
  const usage = rawQueueUsage(db);
  return { consumer: String(consumer), now, totalRows: usage.rows, totalBytes: usage.bytes, pendingRows, pendingBytes, oldestPendingMs: oldest, lagMs: oldest === null ? 0 : Math.max(0, now - oldest), streams: mapped };
}
function pruneRawFrames(db, options = {}) {
  const consumer = nonEmpty(options.consumer, 'CONSUMER'); const now = Number.isSafeInteger(Number(options.now)) ? Number(options.now) : Date.now();
  const keepMs = Math.max(0, Number(options.keepProcessedMs) || 0); const maxBytes = Number(options.maxBytes) > 0 ? Number(options.maxBytes) : 0;
  if (db.isTransaction === true) throw new Error('RAW_PRUNE_IN_TRANSACTION');
  const registered = db.prepare('SELECT consumer FROM raw_consumer_lease WHERE token>0 ORDER BY consumer').all().map(r => String(r.consumer)); if (!registered.includes(consumer)) throw rawError('RAW_PRUNE_UNREGISTERED_CONSUMER', 'RAW_PRUNE_UNREGISTERED_CONSUMER ' + consumer);
  // Every registered consumer interested in this anchor uid (global scope uid=0 plus per-room scopes) must have completed the row. Uninterested room consumers do not block, and never authorize deletion before an interested consumer has a cursor.
  const interestedStmt = db.prepare('SELECT DISTINCT l.consumer FROM raw_consumer_lease l JOIN raw_consumer_scope s ON s.consumer=l.consumer WHERE l.token>0 AND (s.uid=0 OR s.uid=?) ORDER BY l.consumer');
  const cursorStmt = db.prepare('SELECT last_complete_seq,updated_ms FROM raw_frame_cursor WHERE consumer=? AND stream_id=?');
  function interested(uid) { return interestedStmt.all(Number(uid) || 0).map(r => String(r.consumer)); }
  function positionFor(sid, uid) { const names = interested(uid); if (!names.length) return null; let limit = Infinity; let maxUpdated = 0; for (const name of names) { const c = cursorStmt.get(name, String(sid)); if (!c || c.updated_ms === null) return null; limit = Math.min(limit, Number(c.last_complete_seq)); maxUpdated = Math.max(maxUpdated, Number(c.updated_ms)); } return Number.isFinite(limit) ? { names, limit, maxUpdated } : null; }
  let deletedRows = 0; let deletedBytes = 0; const touchedNames = new Set();
  const del = db.prepare('DELETE FROM raw_frame WHERE stream_id=? AND source_seq<=? AND byte_len=? AND received_ms=?');
  function removeRows(rows) { for (const r of rows) { const info = del.run(String(r.stream_id), Number(r.source_seq), Number(r.byte_len), Number(r.received_ms)); if (Number(info.changes) === 1) { deletedRows += 1; deletedBytes += Number(r.byte_len); } } }
  if (keepMs > 0) {
    const cutoff = now - keepMs; const streamOwners = db.prepare('SELECT stream_id,uid FROM raw_frame GROUP BY stream_id,uid').all();
    for (const so of streamOwners) { const pos = positionFor(so.stream_id, so.uid); if (!pos || pos.limit <= 0 || pos.maxUpdated > cutoff) continue; for (const n of pos.names) touchedNames.add(n); const rows = db.prepare('SELECT stream_id,source_seq,byte_len,received_ms FROM raw_frame WHERE stream_id=? AND uid=? AND source_seq<=? ORDER BY source_seq').all(String(so.stream_id), String(so.uid), pos.limit); removeRows(rows); }
  }
  let usage = rawQueueUsage(db);
  if (maxBytes > 0 && usage.bytes > maxBytes) {
    const eligible = db.prepare('SELECT stream_id,uid,source_seq,byte_len,received_ms FROM raw_frame ORDER BY received_ms,stream_id,source_seq').all();
    for (const r of eligible) { if (usage.bytes <= maxBytes) break; const pos = positionFor(r.stream_id, r.uid); if (!pos || Number(r.source_seq) > pos.limit) continue; for (const n of pos.names) touchedNames.add(n); removeRows([r]); usage = rawQueueUsage(db); }
  }
  usage = rawQueueUsage(db);
  return { consumer, consumedByAll: [...touchedNames], deletedRows, deletedBytes, totalRows: usage.rows, totalBytes: usage.bytes, maxBytes, overBudget: maxBytes > 0 ? usage.bytes > maxBytes : false };
}

/* ===== 批量读帧 + 一次写游标 ===== */
// 一下取最多 limit 帧（一次 SELECT），省掉每帧一次 readCursor+SELECT；
// 返回数组元素与 readNextRawFrame 同形（第一帧带游标里的 startOrdinal，后续帧 startOrdinal=1）。
function readRawFrameBatch(db, consumer, streamId, limit) {
  const lim = Math.max(1, Math.min(1000, Number(limit) || 50));
  const cur = readCursor(db, consumer, streamId);
  let rows; let startOrdinal = 1;
  if (cur.pendingSeq !== null) {
    rows = db.prepare('SELECT stream_id,source_seq,uid,room_id,received_ms,byte_len,frame_sha256,frame FROM raw_frame WHERE stream_id=? AND source_seq>=? ORDER BY source_seq LIMIT ?').all(String(streamId), cur.pendingSeq, lim);
    startOrdinal = cur.nextOrdinal;
    if (!rows.length || Number(rows[0].source_seq) !== cur.pendingSeq) throw new Error('RAW_CURSOR_PENDING_FRAME_MISSING: ' + streamId + '#' + cur.pendingSeq);
  } else {
    rows = db.prepare('SELECT stream_id,source_seq,uid,room_id,received_ms,byte_len,frame_sha256,frame FROM raw_frame WHERE stream_id=? AND source_seq>? ORDER BY source_seq LIMIT ?').all(String(streamId), cur.lastCompleteSeq, lim);
  }
  const out = [];
  for (let i = 0; i < rows.length; i += 1) {
    const row = rows[i];
    const bytes = Buffer.from(row.frame);
    if (bytes.length !== Number(row.byte_len) || sha256(bytes) !== String(row.frame_sha256)) throw new Error('RAW_FRAME_BYTES_CORRUPT: ' + streamId + '#' + row.source_seq);
    out.push({ stream_id: String(row.stream_id), source_seq: Number(row.source_seq), uid: String(row.uid), room_id: String(row.room_id), received_ms: Number(row.received_ms), bytes, frame_sha256: String(row.frame_sha256), startOrdinal: i === 0 ? startOrdinal : 1 });
  }
  return out;
}

// 游标推进：ordinal = 这一帧已经处理完的消息序号（1..total）。
// ordinal === total → 整帧完成（last_complete_seq=seq）；否则 → 停在帧中间（pending_seq=seq, next_ordinal=ordinal+1）。
// 与 markOrdinalHandled 的区别：允许「pending_seq 为 null 时一次跳到 ordinal>1」（因为中间步骤不再逐条持久化）。
function advanceFrame(db, consumer, streamId, frameSeq, ordinal, total, now, fence) {
  const seq = positiveInt(frameSeq, 'FRAME_SEQ'); const n = positiveInt(total, 'TOTAL'); const k = positiveInt(ordinal, 'ORDINAL');
  if (k > n) throw new Error('RAW_CURSOR_ORDINAL_OUT_OF_RANGE');
  if (fence) assertRawLease(db, fence, Number.isSafeInteger(Number(now)) ? Number(now) : Date.now());
  const cur = readCursor(db, consumer, streamId);
  if (cur.pendingSeq !== null) { if (cur.pendingSeq !== seq) throw new Error('RAW_CURSOR_POSITION_MISMATCH: at ' + seq + ' pending ' + cur.pendingSeq); }
  else if (seq <= cur.lastCompleteSeq) throw new Error('RAW_CURSOR_NOT_AT_FRAME_START: last=' + cur.lastCompleteSeq + ' frame=' + seq);
  if (k === n) return writeCursor(db, consumer, streamId, { lastCompleteSeq: seq, pendingSeq: null, nextOrdinal: 1 }, now);
  return writeCursor(db, consumer, streamId, { lastCompleteSeq: cur.lastCompleteSeq, pendingSeq: seq, nextOrdinal: k + 1 }, now);
}

module.exports = { RAW_FRAME_SCHEMA, ensureRawFrameSchema, appendRawFrame, rawQueueUsage, listRawStreamIds, getRawLease, acquireRawLease, assertRawLease, renewRawLease, releaseRawLease, readCursor, writeCursor, markOrdinalHandled, markFrameComplete, readNextRawFrame, readRawFrameBatch, advanceFrame, listRawStreamIdsForUid, rawQueueLag, pruneRawFrames };