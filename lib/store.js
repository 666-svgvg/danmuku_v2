/** 存储层：写入热区 + 下播归档 + 倒排合并 */
const { DatabaseSync } = require('node:sqlite');
const { SCHEMA, ensureSessionStatSchema, ensureHotMessageIndex } = require('./schema');
const { SCHEMA_MAIN } = require('./schema-main');
const { splitBlocks, packChunk } = require('./block');
const { encodePositions, decodePositions } = require('./poscodec');
const { priceMilli, normalizeGiftAmountInput } = require('./codec-encode');
const { giftAmount } = require('./amount');

const BLOCK_SIZE = 5000;

function openDb(file, readonly) {
  const db = new DatabaseSync(file, readonly ? { readOnly: true } : {});
  if (!readonly) {
    db.exec(SCHEMA_MAIN);
    db.exec(SCHEMA);
    ensureSessionStatSchema(db);
    ensureHotMessageIndex(db);
  }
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

function beginHotWrite(db) {
  const metrics = require('./sqlite-metrics');
  const beginAt = performance.now();
  try { db.exec("BEGIN IMMEDIATE"); }
  catch (err) {
    if ([5, 6].includes(err.errcode & 255)) metrics.counters.busy++;
    throw err;
  } finally { metrics.observeBegin(beginAt); }
}

// 与旧 db.js 的 flush 补全规则一致：提交时按 uid 补昵称/牌子/舰队等级。
function fillUserInfo(db, rows) {
  const uids = [...new Set(rows.map(r => Number(r.uid)).filter(u => u > 0))];
  const info = new Map();
  for (let i = 0; i < uids.length; i += 500) {
    const part = uids.slice(i, i + 500);
    const ph = part.map(() => "?").join(",");
    for (const u of db.prepare("SELECT uid,uname,medal_name,medal_level,guard_level FROM user WHERE uid IN (" + ph + ")").all(...part)) {
      info.set(Number(u.uid), u);
    }
  }
  for (const r of rows) {
    const u = info.get(Number(r.uid));
    if (!u) continue;
    if (!r.uname) r.uname = u.uname || "";
    if (!r.medal_name) r.medal_name = u.medal_name || "";
    if (!r.medal_level) r.medal_level = Number(u.medal_level) || 0;
    if (!r.guard_level) r.guard_level = Number(u.guard_level) || 0;
  }
  return rows;
}

// 必须在写事务内调用。dedupeMsgId=true 用于持久批次：同 msg_id 已由其他进程写入时
// 跳过该行，但整个 UUID 仍在同一事务内确认，绝不留下半批待恢复数据。
function saveOfflineBlindBox(db, sessionId, event) {
  if (Number(event.type) !== 2 || !event.extra) return;
  let extra;
  try { extra = JSON.parse(event.extra); } catch { return; }
  const box = extra?.blind;
  if (!box?.box_gift_id) return;
  const revealed = String(box.revealed_gift || extra.gift_name || (Array.isArray(extra.gift_names) && extra.gift_names[0]) || "").trim();
  const coins = Number(box.revealed_coin) || 0;
  db.prepare(`INSERT INTO blind_box
    (session_id, uid, uname, ts_ms, box_gift_id, box_name, box_price, cost_yuan,
     revealed_gift, revealed_coin, revealed_yuan, profit_yuan, raw_extra, box_num)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(sessionId, event.uid || 0, event.uname || "", event.ts_ms,
    box.box_gift_id, box.box_name || "", box.box_price || 0, box.cost_yuan || 0,
    revealed, coins, coins / 1000, box.profit_yuan || 0, event.extra, Number(box.total_num) || 1);
}

function applyRealtimeStats(db, sessionId, rows) {
  if (!rows.length || sessionId.startsWith("off-")) return;
  const s = db.prepare("SELECT start_ms AS start FROM live_session WHERE session_id=?").get(sessionId);
  if (!s) return;
  const sums = {dm:0,it:0,gift:0,guard:0,sc:0};
  const payers = new Set(), buckets = new Map();
  const fields = ["dm","it","gift","guard","sc"];
  for (const row of rows) {
    const k = ({1:"dm",2:"gift",3:"guard",4:"sc",5:"it"})[row.type];
    if (!k) continue;
    const index = Math.max(0,Math.floor((row.ts_ms-s.start)/900000));
    let b = buckets.get(index);
    if (!b) { b={dm:0,it:0,gift:0,guard:0,sc:0,payers:new Set()}; buckets.set(index,b); }
    let n = 1;
    if (row.type >= 2 && row.type <= 4) {
      let x; try { x=JSON.parse(row.extra || "{}"); } catch { x={}; }
      x ||= {};
      if (row.type===2) n=giftAmount(normalizeGiftAmountInput(row));
      else if (row.type===4) n=priceMilli(row)/1000;
      else {
        n=x.price!=null?Number(x.price)/1000:x.total_coin!=null?Number(x.total_coin)/1000:Number(x.yuan||0);
        if (n>0 && n<100 && Number(x.guard_level)===3) n=198;
        if (x.src==="v1" || n<100) n=0;
      }
      if (!Number.isFinite(n)) n=0;
    }
    sums[k]+=n; b[k]+=n;
    if (row.type >= 2 && row.type <= 4 && row.uid && (row.type !== 2 || n > 0)) {
      payers.add(row.uid); b.payers.add(row.uid);
    }
  }
  if (fields.some(k=>sums[k])) {
    db.prepare(`UPDATE live_session SET
    danmaku_count = danmaku_count + ?,
    interaction_count = interaction_count + ?,
    gift_income = gift_income + ?,
    guard_income = guard_income + ?,
    sc_income = sc_income + ?,
    total_income = total_income + ?
    WHERE session_id = ?`).run(...fields.map(k=>sums[k]), sums.gift+sums.guard+sums.sc,sessionId);
    const writeBucket=db.prepare(`INSERT INTO session_bucket
              (session_id, bucket_index, start_ms, end_ms, danmaku_count, interaction_count,
               gift_income, guard_income, sc_income, total_income, payer_count)
              VALUES (?,?,?,?,?,?,?,?,?,?,?)
              ON CONFLICT(session_id, bucket_index) DO UPDATE SET
                end_ms=excluded.end_ms,
                danmaku_count=danmaku_count+excluded.danmaku_count,
                interaction_count=interaction_count+excluded.interaction_count,
                gift_income=gift_income+excluded.gift_income,
                guard_income=guard_income+excluded.guard_income,
                sc_income=sc_income+excluded.sc_income,
                total_income=total_income+excluded.total_income,
                payer_count=payer_count+excluded.payer_count`);
    for (const [i,b] of buckets) {
      const at=s.start+i*900000;
      writeBucket.run(sessionId,i,at,at+900000,...fields.map(k=>b[k]),b.gift+b.guard+b.sc,b.payers.size);
    }
  }
  if (payers.size) {
    const add=db.prepare(`INSERT OR IGNORE INTO event (session_id, ts_ms, kind, uid, payload) VALUES (?, ?, 'payer', ?, NULL)`);
    const count=db.prepare(`SELECT COUNT(DISTINCT uid) n FROM event WHERE session_id=? AND kind='payer'`);
    for (const uid of payers) add.run(sessionId,Date.now(),uid);
    db.prepare(`UPDATE live_session SET pay_user_count=? WHERE session_id=?`).run(count.get(sessionId).n,sessionId);
  }
}

function insertHotRows(db, skey, events, dedupeMsgId, offlineSessionId, accepted) {
  const ins = db.prepare("INSERT INTO dm_hot(skey,seq,ts_ms,uid,type,text,extra,color,size,mode,medal_name,medal_level,guard_level,uname,msg_id,user_hash) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)");
  const hotMax = db.prepare("SELECT COALESCE(MAX(seq),0) m FROM dm_hot WHERE skey=?").get(skey).m;
  const blobMax = db.prepare("SELECT COALESCE(MAX(seq_to),0) m FROM dm_blob WHERE skey=?").get(skey).m;
  let seq = Math.max(hotMax, blobMax);
  let inserted = 0, skipped = 0;
  const seen = dedupeMsgId ? db.prepare(`SELECT 1 FROM dm_hot INDEXED BY i_hot_skey_msgid WHERE skey=? AND msg_id=? AND msg_id IS NOT NULL
    UNION ALL SELECT 1 FROM dm_archived_msg_id WHERE skey=? AND msg_id=? LIMIT 1`) : null;
  for (const e of events) {
    const mid = e.msg_id || null;
    if (seen && mid && seen.get(skey, String(mid), skey, String(mid))) { skipped++; continue; }
    seq++;
    ins.run(skey, seq, e.ts_ms, Number(e.uid) || 0, Number(e.type) || 1,
      e.text || "", e.extra || null, e.color || "#ffffff",
      Number(e.size) || 25, Number(e.mode) || 1,
      e.medal_name || "", Number(e.medal_level) || 0, Number(e.guard_level) || 0,
      e.uname || "", mid, (Number(e.uid) || 0) > 0 ? null : (e.user_hash || null));   // 只有匿名（uid=0）才存 user_hash，正常登录态不占空间
    if (offlineSessionId) saveOfflineBlindBox(db, offlineSessionId, e);
    accepted?.push(e);
    inserted++;
  }
  return { inserted, skipped };
}

/**
 * 追加事件到热区（旧接口不变）
 * @param {Array} events [{ts_ms, uid, type, text, extra, color, size, mode}]
 * @returns 写入条数
 */
function appendHot(db, skey, events) {
  if (!events || !events.length) return 0;
  // 交接期两个录制进程可能并发写同一 skey。
  //   BEGIN IMMEDIATE 立刻拿写锁 + 事务内读 MAX → 两个进程串行，busy_timeout 20 秒会等。
  beginHotWrite(db);
  try {
    insertHotRows(db, skey, events, false);
    db.exec("COMMIT");
  } catch (err) { try { db.exec("ROLLBACK"); } catch (e) {} throw err; }
  return events.length;
}

/**
 * 提交一个持久 outbox 批次：dm_hot 插入 + 移出待提交 + 写确认记录，全部同一事务。
 * 已确认的 UUID 再次提交返回 duplicate=true 且不插入任何行；没有 msg_id 也按 UUID 去重。
 */
function commitHotOutboxBatch(db, batchId) {
  beginHotWrite(db);
  try {
    const done = db.prepare("SELECT session_id,skey,row_count,committed_ms FROM dm_hot_outbox_done WHERE batch_id=?").get(batchId);
    if (done) {
      db.exec("COMMIT");
      return { batchId, duplicate: true, count: 0, skipped: 0, rows: Number(done.row_count),
        skey: Number(done.skey), session_id: done.session_id, committed_ms: Number(done.committed_ms) };
    }
    const meta = db.prepare("SELECT session_id,uid,start_ms FROM dm_hot_outbox WHERE batch_id=?").get(batchId);
    if (!meta) throw new Error("hot outbox batch missing: " + batchId);
    const rows = db.prepare(`SELECT ts_ms,uid,type,text,extra,color,size,mode,guard_level,medal_level,msg_id,uname,medal_name,user_hash
      FROM dm_hot_outbox_rows WHERE batch_id=? ORDER BY ordinal`).all(batchId);
    if (!rows.length) throw new Error("hot outbox batch has no rows: " + batchId);
    fillUserInfo(db, rows);
    const skey = ensureSkey(db, meta.session_id, meta.uid, meta.start_ms);
    const accepted = [];
    const result = insertHotRows(db, skey, rows, true, meta.session_id.startsWith("off-") ? meta.session_id : null, accepted);
    applyRealtimeStats(db, meta.session_id, accepted);
    db.prepare("DELETE FROM dm_hot_outbox_rows WHERE batch_id=?").run(batchId);
    db.prepare("DELETE FROM dm_hot_outbox WHERE batch_id=?").run(batchId);
    const committedMs = Date.now();
    db.prepare("INSERT INTO dm_hot_outbox_done(batch_id,session_id,skey,row_count,committed_ms) VALUES(?,?,?,?,?)")
      .run(batchId, meta.session_id, skey, rows.length, committedMs);
    db.exec("COMMIT");
    return { batchId, duplicate: false, count: result.inserted, skipped: result.skipped,
      rows: rows.length, skey, session_id: meta.session_id, committed_ms: committedMs };
  } catch (err) {
    try { db.exec("ROLLBACK"); } catch (e) {}
    throw err;
  }
}

/** 从 extra 取价格（礼物/舰长毫元，SC 元 -> 统一毫元再由调用方除） */
function priceOf(type, extra) {
  if (!extra) return 0;
  let o; try { o = typeof extra === "string" ? JSON.parse(extra) : extra; } catch { return 0; }
  if (!o) return 0;
  // 银瓜子免费礼物金额为 0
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

module.exports = { openDb, ensureSkey, appendHot, commitHotOutboxBatch, fillUserInfo, priceOf, wordCloud, BLOCK_SIZE, insertHotRowsTx: insertHotRows, applyRealtimeStatsTx: applyRealtimeStats };
