/** 存储层：写入热区 + 下播归档 + 倒排合并 */
const { DatabaseSync } = require('node:sqlite');
const { SCHEMA } = require('./schema');
const { SCHEMA_MAIN } = require('./schema-main');
const { splitBlocks, packChunk } = require('./block');
const { encodePositions, decodePositions } = require('./poscodec');

const BLOCK_SIZE = 5000;

function openDb(file, readonly) {
  const db = new DatabaseSync(file, readonly ? { readOnly: true } : {});
  if (!readonly) { db.exec(SCHEMA_MAIN); db.exec(SCHEMA); }
  return db;
}

/** 取或建场次键 */
function ensureSkey(db, sessionId, uid, startMs) {
  const hit = db.prepare("SELECT skey FROM session_map WHERE session_id=?").get(sessionId);
  if (hit) return hit.skey;
  const max = db.prepare("SELECT COALESCE(MAX(skey),0) m FROM session_map").get().m;
  const skey = max + 1;
  db.prepare("INSERT INTO session_map(skey,session_id,uid,start_ms,created) VALUES(?,?,?,?,?)")
    .run(skey, sessionId, uid || 0, startMs || 0, Date.now());
  return skey;
}

/**
 * 追加事件到热区
 * @param {Array} events [{ts_ms, uid, type, text, extra, color, size, mode}]
 * @returns 写入条数
 */
function appendHot(db, skey, events) {
  if (!events || !events.length) return 0;
  const ins = db.prepare("INSERT INTO dm_hot(skey,seq,ts_ms,uid,type,text,extra,color,size,mode,medal_name,medal_level,guard_level,uname,msg_id) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)");
  // [2026-12-16] 交接期两个录制进程可能并发写同一 skey。
  //   原来 MAX(seq) 在事务外读 → 两边拿到同一个号 → 主键冲突 → 整批 ROLLBACK 丢数据。
  //   BEGIN IMMEDIATE 立刻拿写锁 + 事务内读 MAX → 两个进程串行，busy_timeout 20 秒会等。
  db.exec("BEGIN IMMEDIATE");
  try {
    const hotMax = db.prepare("SELECT COALESCE(MAX(seq),0) m FROM dm_hot WHERE skey=?").get(skey).m;
    const blobMax = db.prepare("SELECT COALESCE(MAX(seq_to),0) m FROM dm_blob WHERE skey=?").get(skey).m;
    let seq = Math.max(hotMax, blobMax);
    for (const e of events) {
      seq++;
      ins.run(skey, seq, e.ts_ms, Number(e.uid) || 0, Number(e.type) || 1,
        e.text || "", e.extra || null, e.color || "#ffffff",
        Number(e.size) || 25, Number(e.mode) || 1,
        e.medal_name || "", Number(e.medal_level) || 0, Number(e.guard_level) || 0,
        e.uname || "", e.msg_id || null);
    }
    db.exec("COMMIT");
  } catch (err) { try { db.exec("ROLLBACK"); } catch (e) {} throw err; }
  return events.length;
}

/** 从 extra 取价格（礼物/舰长毫元，SC 元 -> 统一毫元再由调用方除） */
function priceOf(type, extra) {
  if (!extra) return 0;
  let o; try { o = typeof extra === "string" ? JSON.parse(extra) : extra; } catch { return 0; }
  if (!o) return 0;
  // [2026-12-17] 银瓜子免费礼物金额为 0
  if (o.coin_type === "silver") return 0;
  const p = Number(o.price || o.total_coin || 0);
  if (!isFinite(p) || p <= 0) return 0;
  return type === 4 ? p : p / 1000;   // 统一成元
}

/** 简单 2-gram 词频（中文无分词时的可用近似） */
function wordCloud(texts, topN) {
  const STOP = new Set(["哈哈","哈哈哈","233","666","的","了","是","我","你","他","她","这","那","啊","吧","吗","呢","呀","哦","嗯"]);
  const freq = new Map();
  for (const t of texts) {
    const s = String(t || "").replace(/[\[\]\s]/g, "");
    if (!s) continue;
    for (let i = 0; i + 2 <= s.length; i++) {
      const g = s.slice(i, i + 2);
      if (/^[\u4e00-\u9fa5]{2}$/.test(g) && !STOP.has(g)) {
        freq.set(g, (freq.get(g) || 0) + 1);
      }
    }
  }
  return [...freq.entries()].sort((a, b) => b[1] - a[1]).slice(0, topN || 20)
    .map(([w, n]) => ({ w, n }));
}

module.exports = { openDb, ensureSkey, appendHot, priceOf, wordCloud, BLOCK_SIZE };
