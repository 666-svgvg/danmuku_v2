'use strict';
// 持久热区发件箱：只存原始数据与确认凭据，不启动任何定时器/恢复流程。
const { randomUUID } = require('node:crypto');

const SCHEMA = `
CREATE TABLE IF NOT EXISTS dm_hot_outbox (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  batch_id TEXT NOT NULL UNIQUE,
  session_id TEXT NOT NULL,
  uid INTEGER NOT NULL DEFAULT 0,
  start_ms INTEGER NOT NULL DEFAULT 0,
  created_ms INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS dm_hot_outbox_rows (
  batch_id TEXT NOT NULL,
  ordinal INTEGER NOT NULL,
  ts_ms INTEGER NOT NULL,
  uid INTEGER NOT NULL DEFAULT 0,
  type INTEGER NOT NULL,
  text TEXT,
  extra TEXT,
  color TEXT,
  size INTEGER,
  mode INTEGER,
  guard_level INTEGER DEFAULT 0,
  medal_level INTEGER DEFAULT 0,
  msg_id TEXT,
  uname TEXT,
  medal_name TEXT,
  user_hash TEXT,
  PRIMARY KEY (batch_id, ordinal)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS dm_hot_outbox_done (
  batch_id TEXT PRIMARY KEY NOT NULL,
  session_id TEXT NOT NULL,
  skey INTEGER NOT NULL,
  row_count INTEGER NOT NULL,
  committed_ms INTEGER NOT NULL
) WITHOUT ROWID;
`;

function ensureSchema(db) {
  db.exec(SCHEMA);
  const has = column => db.prepare('PRAGMA table_info(dm_hot_outbox_rows)').all().some(row => row.name === column);
  for (const column of ['uname', 'medal_name', 'user_hash']) {
    if (has(column)) continue;
    try { db.exec('ALTER TABLE dm_hot_outbox_rows ADD COLUMN ' + column + ' TEXT'); }
    catch (error) { if (!has(column)) throw error; }
  }
}

// 与 hotRun 的旧参数归一化一致；不在这里读取 user 或补昵称（提交热区事务时再补）。
function normalizeHotRow(r) {
  if (!r || typeof r !== 'object') throw new TypeError('hot outbox row must be an object');
  return {
    ts_ms: Number(r.ts_ms) || Date.now(),
    uid: Number(r.uid) || 0,
    type: Number(r.type) || 1,
    text: r.text || '',
    extra: r.extra || null,
    color: r.color || '#ffffff',
    size: Number(r.size) || 25,
    mode: Number(r.mode) || 1,
    guard_level: Number(r.guard_level) || 0,
    medal_level: Number(r.medal_level) || 0,
    uname: r.uname || "",
    medal_name: r.medal_name || "",
    msg_id: (r.msg_id === null || r.msg_id === undefined || r.msg_id === '') ? null : String(r.msg_id),
    user_hash: (Number(r.uid) || 0) > 0 ? null : (r.user_hash ? String(r.user_hash) : null)   // 正常 uid>0 不存 hash（省空间）
  };
}

/** 一个事务内写入每场次一个 UUID 的完整批次。失败整个事务回滚并抛出。 */
function persistHotOutbox(db, groups) {
  if (!Array.isArray(groups) || !groups.length) return [];
  ensureSchema(db);
  const manifests = [];
  const insMeta = db.prepare('INSERT INTO dm_hot_outbox(batch_id,session_id,uid,start_ms,created_ms) VALUES(?,?,?,?,?)');
  const insRow = db.prepare(`INSERT INTO dm_hot_outbox_rows
    (batch_id,ordinal,ts_ms,uid,type,text,extra,color,size,mode,guard_level,medal_level,msg_id,uname,medal_name,user_hash)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
  db.exec('BEGIN IMMEDIATE');
  try {
    const now = Date.now();
    for (const g of groups) {
      if (!g || !g.rows || !g.rows.length) continue;
      if (typeof g.sessionId !== 'string' || !g.sessionId) throw new TypeError('hot outbox session_id required');
      const batchId = randomUUID();
      insMeta.run(batchId, g.sessionId, Number(g.uid) || 0, Number(g.startMs) || 0, now);
      for (let i = 0; i < g.rows.length; i++) {
        const r = g.rows[i];
        insRow.run(batchId, i + 1, r.ts_ms, r.uid, r.type, r.text, r.extra, r.color, r.size, r.mode,
          r.guard_level, r.medal_level, r.msg_id, r.uname, r.medal_name, r.user_hash);
      }
      manifests.push({ batchId, sessionId: g.sessionId, rowCount: g.rows.length });
    }
    db.exec('COMMIT');
    return manifests;
  } catch (err) {
    try { db.exec('ROLLBACK'); } catch (_) {}
    throw err;
  }
}

/** 仅读取未确认批次；seq/ordinal 决定恢复顺序。确认批次永久不返回。 */
function loadPendingOutbox(db) {
  ensureSchema(db);
  const metas = db.prepare('SELECT seq,batch_id,session_id,uid,start_ms,created_ms FROM dm_hot_outbox ORDER BY seq').all();
  const getRows = db.prepare(`SELECT ts_ms,uid,type,text,extra,color,size,mode,guard_level,medal_level,msg_id,uname,medal_name,user_hash
    FROM dm_hot_outbox_rows WHERE batch_id=? ORDER BY ordinal`);
  return metas.map(m => ({ ...m, rows: getRows.all(m.batch_id) }));
}

function counts(db) {
  ensureSchema(db);
  const pendingBatches = Number(db.prepare('SELECT COUNT(*) n FROM dm_hot_outbox').get().n);
  const pendingRows = Number(db.prepare('SELECT COUNT(*) n FROM dm_hot_outbox_rows').get().n);
  const confirmedBatches = Number(db.prepare('SELECT COUNT(*) n FROM dm_hot_outbox_done').get().n);
  return { pendingBatches, pendingRows, confirmedBatches };
}

// 只数「待确认批次」用这张小表（个位数行）；不要每次 flush 都去 COUNT(*) 整张 dm_hot_outbox_done（那是 consumer 的 CPU 大头）。
function pendingBatchCount(db) {
  try { return Number(db.prepare('SELECT COUNT(*) n FROM dm_hot_outbox').get().n) || 0; } catch (_) { return 0; }
}

module.exports = { ensureSchema, normalizeHotRow, persistHotOutbox, loadPendingOutbox, counts, pendingBatchCount };
