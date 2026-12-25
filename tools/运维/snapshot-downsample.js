// 同接快照降采样：>30 天的旧数据只保留每 5 分钟 1 条（每 (uid, 5min 桶) 留桶内最新一条），其余删掉
const path = require('path');
const { DatabaseSync } = require('node:sqlite');
const ROOT = path.join(__dirname, '../..');
const db = new DatabaseSync(process.env.DB_PATH || path.join(ROOT, 'data/v2.db'));
db.exec('PRAGMA busy_timeout=60000');
const DAY = 86400000, B = 300000;   // 5 分钟桶
const cut = Number(process.env.SNAPSHOT_DOWNSAMPLE_DAYS || 30) * DAY;
const cutoff = Date.now() - cut;
const uids = db.prepare('SELECT DISTINCT uid FROM snapshot WHERE ts_ms < ?').all(cutoff);
let del = 0, kept = 0;
const t0 = Date.now();
for (const { uid } of uids) {
  const rows = db.prepare('SELECT ts_ms FROM snapshot WHERE uid=? AND ts_ms < ? ORDER BY ts_ms').all(uid, cutoff);
  const keep = new Set(); const seen = new Set();
  for (let i = rows.length - 1; i >= 0; i--) {          // 从新到旧扫，每桶留最新一条
    const b = Math.floor(rows[i].ts_ms / B);
    if (!seen.has(b)) { seen.add(b); keep.add(rows[i].ts_ms); }
  }
  kept += keep.size;
  const st = db.prepare('DELETE FROM snapshot WHERE uid=? AND ts_ms=?');
  db.exec('BEGIN');
  for (const r of rows) if (!keep.has(r.ts_ms)) del += Number(st.run(uid, r.ts_ms).changes) || 0;
  db.exec('COMMIT');
}
console.log('[' + new Date().toLocaleString('zh-CN', { hour12: false }) + '] snapshot-downsample cutoffDays=' + (cut / DAY) + ' uids=' + uids.length + ' kept=' + kept + ' deleted=' + del + ' ms=' + (Date.now() - t0));
db.close();
