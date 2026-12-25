'use strict';

// 管理页只读录制器的同目录快照；不打开数据库，不把原始 JSON 透传给前端。
const fs = require('node:fs');
const path = require('node:path');

const FILE_NAME = 'sqlite-metrics.json';
const DEFAULT_STALE_AFTER_MS = 180000;
const MAX_SNAPSHOT_BYTES = 65536;
const COUNTER_FIELDS = Object.freeze([
  'batches', 'written', 'failedBatches', 'failedRows', 'busy',
  'archiveErrors', 'flushErrors', 'beginMaxMs', 'writeMaxMs',
  'pendingPeak', 'buffered', 'pending', 'walBytes'
]);
const hasOwn = (obj, key) => Object.prototype.hasOwnProperty.call(obj, key);

function snapshotPath(dbPath) {
  if (typeof dbPath !== 'string' || !dbPath.trim()) throw new TypeError('dbPath must be a non-empty string');
  return path.join(path.dirname(path.resolve(dbPath)), FILE_NAME);
}

function empty(state, reason, staleAfterMs) {
  return { state, reason, updatedAt: null, ageMs: null, staleAfterMs, metrics: null };
}

/**
 * 读取 <主库目录>/sqlite-metrics.json。返回的键、类型和状态均为固定白名单。
 * 时间参数仅供调用方注入时钟/测试；生产直接使用 Date.now() 与默认过期阈值。
 */
function readSqliteHealth(dbPath, options = {}) {
  const now = options.now === undefined ? Date.now() : options.now;
  const staleAfterMs = options.staleAfterMs === undefined ? DEFAULT_STALE_AFTER_MS : options.staleAfterMs;
  if (typeof now !== 'number' || !Number.isFinite(now)) throw new TypeError('now must be a finite number');
  if (typeof staleAfterMs !== 'number' || !Number.isFinite(staleAfterMs) || staleAfterMs <= 0) throw new TypeError('staleAfterMs must be positive');
  let file;
  try { file = snapshotPath(dbPath); } catch (e) { return empty('unreadable', 'invalid_db_path', staleAfterMs); }

  let stat;
  try { stat = fs.lstatSync(file); }
  catch (e) { return empty(e && e.code === 'ENOENT' ? 'missing' : 'unreadable', e && e.code === 'ENOENT' ? 'file_missing' : 'stat_failed', staleAfterMs); }
  if (!stat.isFile()) return empty('invalid', 'not_regular_file', staleAfterMs);
  if (stat.size > MAX_SNAPSHOT_BYTES) return empty('invalid', 'snapshot_too_large', staleAfterMs);

  let raw;
  try { raw = JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (e) {
    if (e && e.code === 'ENOENT') return empty('missing', 'file_missing', staleAfterMs);
    if (e instanceof SyntaxError) return empty('invalid', 'invalid_json', staleAfterMs);
    return empty('unreadable', 'read_failed', staleAfterMs);
  }
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return empty('invalid', 'not_an_object', staleAfterMs);
  if (!hasOwn(raw, 'updatedAt') || typeof raw.updatedAt !== 'number' || !Number.isFinite(raw.updatedAt) || raw.updatedAt <= 0) {
    return empty('invalid', 'invalid_updated_at', staleAfterMs);
  }

  const metrics = {};
  for (const key of COUNTER_FIELDS) {
    if (!hasOwn(raw, key)) return empty('invalid', 'missing_' + key, staleAfterMs);
    const value = raw[key];
    if (key === 'walBytes' && value === null) { metrics[key] = null; continue; }
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return empty('invalid', 'invalid_' + key, staleAfterMs);
    metrics[key] = value;
  }

  // 同机时钟一般不会倒退；若偶发向前偏移，年龄按 0 计，不把它误报为过期。
  const ageMs = Math.max(0, now - raw.updatedAt);
  return {
    state: ageMs > staleAfterMs ? 'stale' : 'fresh',
    reason: ageMs > staleAfterMs ? 'snapshot_expired' : 'ok',
    updatedAt: raw.updatedAt,
    ageMs,
    staleAfterMs,
    metrics,
  };
}

module.exports = { FILE_NAME, DEFAULT_STALE_AFTER_MS, MAX_SNAPSHOT_BYTES, COUNTER_FIELDS, snapshotPath, readSqliteHealth };
