// gift_index 全量回填：uid, ts_ms, skey, anchor_uid, gift_id, price, count, amount, is_box；PK(uid,ts_ms) WITHOUT ROWID；礼物名字典 gift_dict
const { DatabaseSync } = require('node:sqlite');
const zlib = require('zlib');
const path = require('path');
const ROOT = path.join(__dirname, '../..');
const DB = process.env.DB_PATH || path.join(ROOT, 'data/v2.db');
const db = new DatabaseSync(DB);
db.exec('PRAGMA busy_timeout=20000');
db.exec("CREATE TABLE IF NOT EXISTS gift_index (uid INTEGER NOT NULL, ts_ms INTEGER NOT NULL, skey INTEGER NOT NULL DEFAULT 0, anchor_uid INTEGER NOT NULL DEFAULT 0, gift_id INTEGER NOT NULL DEFAULT 0, price REAL NOT NULL DEFAULT 0, count INTEGER NOT NULL DEFAULT 1, amount REAL NOT NULL DEFAULT 0, is_box INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (uid, ts_ms)) WITHOUT ROWID");
db.exec("CREATE TABLE IF NOT EXISTS gift_dict (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL UNIQUE)");
const decodeEvents = require(path.join(ROOT, 'lib/codec-decode.js')).decodeEvents;
const dict = new Map(db.prepare('SELECT id, name FROM gift_dict').all().map(r => [r.name, r.id]));
const insDict = db.prepare('INSERT OR IGNORE INTO gift_dict(name) VALUES (?)');
function gid(name) { let id = dict.get(name); if (id) return id; insDict.run(name); id = db.prepare('SELECT id FROM gift_dict WHERE name=?').get(name).id; dict.set(name, id); return id; }
const ins = db.prepare('INSERT OR IGNORE INTO gift_index(uid, ts_ms, skey, anchor_uid, gift_id, price, count, amount, is_box) VALUES (?,?,?,?,?,?,?,?,?)');
const blks = db.prepare('SELECT b.skey, b.payload, l.uid AS anchor_uid, COALESCE(m.start_ms, 0) AS start_ms FROM dm_blob b LEFT JOIN session_map m ON m.skey=b.skey LEFT JOIN live_session l ON l.session_id=m.session_id ORDER BY b.skey, b.seq_from').all();
console.log('blocks', blks.length);
let done = 0, rows = 0, ev = 0;
const t0 = Date.now();
for (const b of blks) {
  let evs = []; try { evs = decodeEvents(JSON.parse(zlib.gunzipSync(b.payload))); } catch (e) { continue; }
  ev += evs.length;
  db.exec('BEGIN');
  for (const e of evs) {
    if (Number(e.type) !== 2) continue;
    const uid = Number(e.uid) || 0; if (!uid) continue;
    const ts = Number(e.ts) || 0; if (!ts) continue;
    const price = Number(e.price) || 0; const cnt = Math.max(1, Number(e.count) || 1);
    const isBox = e.boxName ? 1 : 0;
    const amount = (isBox && e.revealedPrice !== undefined && e.revealedPrice !== null && Number(e.revealedPrice) >= 0) ? Number(e.revealedPrice) : price * cnt;
    const nm = String(e.boxName || e.text || '礼物').slice(0, 40);
    ins.run(uid, ts, Number(b.skey) || 0, Number(b.anchor_uid) || 0, gid(nm), price, cnt, amount, isBox); rows++;
  }
  db.exec('COMMIT');
  if (++done % 200 === 0) console.log('progress', done + '/' + blks.length, 'rows', rows, 'ev', ev, ((Date.now() - t0) / 1000).toFixed(0) + 's');
}
console.log('DONE blocks=' + done + ' rows=' + rows + ' events=' + ev + ' ms=' + (Date.now() - t0));
db.exec('ANALYZE');
db.close();