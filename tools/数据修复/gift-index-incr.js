// gift_index 增量：把新归档的 dm_blob 块追加进 gift_index（游标表 gift_index_cursor 记录每个 skey 已处理到的 seq_to）
const { DatabaseSync } = require('node:sqlite');
const zlib = require('zlib');
const path = require('path');
const ROOT = path.join(__dirname, '../..');
const DB = process.env.DB_PATH || path.join(ROOT, 'data/v2.db');
const db = new DatabaseSync(DB);
db.exec('PRAGMA busy_timeout=20000');
db.exec("CREATE TABLE IF NOT EXISTS gift_index (uid INTEGER NOT NULL, ts_ms INTEGER NOT NULL, skey INTEGER NOT NULL DEFAULT 0, anchor_uid INTEGER NOT NULL DEFAULT 0, gift_id INTEGER NOT NULL DEFAULT 0, price REAL NOT NULL DEFAULT 0, count INTEGER NOT NULL DEFAULT 1, amount REAL NOT NULL DEFAULT 0, is_box INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (uid, ts_ms)) WITHOUT ROWID");
db.exec("CREATE TABLE IF NOT EXISTS gift_dict (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL UNIQUE)");
db.exec("CREATE TABLE IF NOT EXISTS gift_index_cursor (skey INTEGER PRIMARY KEY, last_seq_to INTEGER NOT NULL DEFAULT 0, updated_ms INTEGER NOT NULL DEFAULT 0)");
const decodeEvents = require(path.join(ROOT, 'lib/codec-decode.js')).decodeEvents;
const dict = new Map(db.prepare('SELECT id, name FROM gift_dict').all().map(r => [r.name, r.id]));
const insDict = db.prepare('INSERT OR IGNORE INTO gift_dict(name) VALUES (?)');
function gid(name) { let id = dict.get(name); if (id) return id; insDict.run(name); id = db.prepare('SELECT id FROM gift_dict WHERE name=?').get(name).id; dict.set(name, id); return id; }
const ins = db.prepare('INSERT OR IGNORE INTO gift_index(uid, ts_ms, skey, anchor_uid, gift_id, price, count, amount, is_box) VALUES (?,?,?,?,?,?,?,?,?)');
const upCur = db.prepare('INSERT INTO gift_index_cursor(skey,last_seq_to,updated_ms) VALUES (?,?,?) ON CONFLICT(skey) DO UPDATE SET last_seq_to=excluded.last_seq_to, updated_ms=excluded.updated_ms');
const blks = db.prepare("SELECT b.skey, b.seq_to, b.payload, l.uid AS anchor_uid FROM dm_blob b LEFT JOIN session_map m ON m.skey=b.skey LEFT JOIN live_session l ON l.session_id=m.session_id WHERE b.seq_to > COALESCE((SELECT c.last_seq_to FROM gift_index_cursor c WHERE c.skey=b.skey), 0) ORDER BY b.skey, b.seq_from").all();
let rows = 0, done = 0;
for (const b of blks) {
  let evs = []; try { evs = decodeEvents(JSON.parse(zlib.gunzipSync(b.payload))); } catch (e) { continue; }
  db.exec('BEGIN');
  for (const e of evs) {
    if (Number(e.type) !== 2) continue;
    const uid = Number(e.uid) || 0, ts = Number(e.ts) || 0; if (!uid || !ts) continue;
    const price = Number(e.price) || 0, cnt = Math.max(1, Number(e.count) || 1), isBox = e.boxName ? 1 : 0;
    const amount = (isBox && e.revealedPrice !== undefined && e.revealedPrice !== null && Number(e.revealedPrice) >= 0) ? Number(e.revealedPrice) : price * cnt;
    ins.run(uid, ts, Number(b.skey) || 0, Number(b.anchor_uid) || 0, gid(String(e.boxName || e.text || '礼物').slice(0, 40)), price, cnt, amount, isBox); rows++;
  }
  upCur.run(Number(b.skey), Number(b.seq_to) || 0, Date.now());
  db.exec('COMMIT'); done++;
}
console.log('[' + new Date().toLocaleString('zh-CN', { hour12: false }) + '] gift-index-incr blocks=' + done + ' rows=' + rows);
db.close();