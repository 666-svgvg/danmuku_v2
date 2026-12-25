#!/usr/bin/env node
'use strict';
/* raw-consumer-lite.cjs — 精简版 raw 消费者（ 演练草稿，未上线）
 *
 * 和 raw-index-consumer.cjs 的区别：不接 lifecycle-wire / inbox（那 45 张表已删），
 * 直接把 raw_frame 解码出的消息，按 recorder.js 原先的分发逻辑，交给 Phase1 index.js
 * 原有的回调：onEvent / onRedPacket / onOnline / onLiveSignal。
 *
 * 游标：复用 raw-frame-queue.cjs（raw_consumer_lease + raw_frame_cursor）。
 *   - 每条 message 处理成功后 markOrdinalHandled 推游标；
 *   - 崩溃 → 从游标处重放（至少一次）；重复风险交给后续"关键事件幂等"。
 *   - 注意：Phase1 的 onEvent 内部（store.beginHotWrite 等）会自己 BEGIN IMMEDIATE，
 *     所以这里不能把整帧包在一个外层事务里（SQLite 不能嵌套 BEGIN）。
 */
const rawq = require('./raw-frame-queue.cjs');
const proto = require('./proto.js');

// 与 recorder.js 的 cmd 白名单逐字一致（分发改动时两处要一起改）
const WHITELIST = new Set([
  'DANMU_MSG', 'INTERACT_WORD', 'INTERACT_WORD_V2', 'SEND_GIFT', 'SEND_GIFT_V2', 'GUARD_BUY',
  'USER_TOAST_MSG_V2', 'USER_TOAST_MSG', 'SUPER_CHAT_MESSAGE', 'COMBO_SEND', 'LIKE_INFO_V3_CLICK',
  'WARNING', 'CUT_OFF', 'ROOM_LOCK',
  'POPULARITY_RED_POCKET_NEW', 'POPULARITY_RED_POCKET_V2_NEW',
  'POPULARITY_RED_POCKET_START', 'POPULARITY_RED_POCKET_V2_START',
  'POPULARITY_RED_POCKET_WINNER_LIST', 'POPULARITY_RED_POCKET_V2_WINNER_LIST'
]);

function decodeRawFrame(bytes) { return proto.extractMessages(bytes, null, true); }

function createRawConsumerLite(options = {}) {
  const db = options.db;
  if (!db || typeof db.prepare !== 'function') throw new Error('RAW_LITE_NEEDS_DB');
  if (typeof options.onEvent !== 'function') throw new Error('RAW_LITE_NEEDS_onEvent');
  const parseMessage = options.parseMessage || require('./parser').parseMessage;
  const log = typeof options.log === 'function' ? options.log : (() => {});
  const nowFn = typeof options.now === 'function' ? options.now : (() => Date.now());
  const consumerName = String(options.consumerName || 'index-main');
  const owner = 'raw-consumer-lite:' + process.pid + ':' + Math.random().toString(36).slice(2, 10);
  const leaseTtlMs = Number(options.leaseTtlMs) > 0 ? Number(options.leaseTtlMs) : 30000;
  const pollMs = Math.max(25, Number(options.pollMs) > 0 ? Number(options.pollMs) : 200);
  const budgetMs = Number(options.budgetMs) > 0 ? Number(options.budgetMs) : (Number(process.env.RAW_CONSUMER_BUDGET_MS) || 200);
  // [opt2] 一次 SELECT 取多少帧（批量取帧）
  const _BATCH_FRAMES = Math.max(1, Math.min(500, Number(process.env.RAW_CONSUMER_BATCH_FRAMES) || 50));
  // recFor(uid) 必须返回 Phase1 里给该房用的同一个 rec 对象（含 uid/roomId/channel）
  const recFor = typeof options.recFor === 'function' ? options.recFor : (uid => ({ uid: Number(uid) }));
  const channelOf = typeof options.channelOf === 'function' ? options.channelOf : (() => true);
  const onEvent = options.onEvent;
  const onRedPacket = typeof options.onRedPacket === 'function' ? options.onRedPacket : null;
  const onOnline = typeof options.onOnline === 'function' ? options.onOnline : null;
  const onLiveSignal = typeof options.onLiveSignal === 'function' ? options.onLiveSignal : null;

  rawq.ensureRawFrameSchema(db);
  try { db.exec('CREATE TABLE IF NOT EXISTS raw_ev_seen(k TEXT PRIMARY KEY, stream_id TEXT, ts_ms INTEGER) WITHOUT ROWID'); } catch (_) {}
  // pruneRawOnce 的 DELETE ... WHERE ts_ms < ? 原来是全表扫（几十万行，要卡几十秒）→ 建 ts_ms 索引；启动时自动补
  try { db.exec('CREATE INDEX IF NOT EXISTS idx_raw_ev_seen_ts ON raw_ev_seen(ts_ms)'); } catch (_) {}
  let lease = null; let stopped = false; let ticking = false; let pumpTimer = null; let retryTimer = null; let fatalError = null; let loggedHeld = false;
  const stats = { acquired: 0, frames: 0, events: 0, control: 0, ignored: 0, unknownFrames: 0, errors: 0, lastError: null, lastFrameMs: null };
  let faultLeft = Number(process.env.RAW_LITE_FAULT_KILL_BEFORE_MARK || 0) || 0;   // [test hook] after Nth dispatch, before mark: SIGKILL self (rehearsal mid-processing kill)

  function fatal(error) { fatalError = error; stats.errors += 1; stats.lastError = String(error && error.message || error); if (pumpTimer) { clearInterval(pumpTimer); pumpTimer = null; } log('[raw-lite] FATAL ' + stats.lastError); }
  // touchLease 原来每帧/每消息/每次 mark 都查一遍租约（约占 consumer 10% CPU）→ 改为最多 1 秒 1 次（TTL 30s 足够）。
  let _lastTouchMs = 0;
  function touchLease() { const t = nowFn(); if (t - _lastTouchMs < 1000) return; _lastTouchMs = t; if (lease.expiresAt - t < Math.max(20, Math.floor(leaseTtlMs / 2))) rawq.renewRawLease(db, lease, leaseTtlMs, t); else rawq.assertRawLease(db, lease, t); }
  // mark 不再每条消息做一次 lease SELECT（fence 传 null）——租约由上面的 touchLease 每秒保活+校验一次。
  function mark(sid, seq, ordinal, total) { rawq.markOrdinalHandled(db, consumerName, sid, seq, ordinal, total, nowFn(), null); }

  function dispatch(rec, j, receivedMs, sid) {
    const cmd = j && j.cmd;
    if (cmd === 'LOG_IN_NOTICE') { stats.ignored += 1; return; }
    if (cmd === 'ONLINE_RANK_COUNT') { const oc = Number((j.data || {}).online_count) || 0; if (oc > 0 && onOnline) onOnline(rec, oc, null); stats.control += 1; return; }
    if (cmd === 'WATCHED_CHANGE') { const w = Number((j.data || {}).num) || 0; if (w > 0 && onOnline) onOnline(rec, null, w); stats.control += 1; return; }
    if (cmd === 'LIVE' || cmd === 'PREPARING') { if (onLiveSignal) onLiveSignal(rec, cmd, j.data); stats.control += 1; return; }
    if (!WHITELIST.has(cmd)) { stats.ignored += 1; return; }
    const ev = parseMessage(j, receivedMs);
    if (!ev) { stats.ignored += 1; return; }
    // 交接窗口同一房两条 stream 都在收：另一条 stream 已处理过同一 msg_id -> 跳过
    let _mid = ev.msg_id ? String(ev.msg_id) : '';
    if (!_mid && ev.type === 3) { try { const _gx = JSON.parse(ev.extra || '{}'); _mid = 'G:' + (ev.uid || 0) + ':' + (_gx.guard_level || 0) + ':' + (_gx.start_time || 0) + ':' + (_gx.price || 0) + ':' + (_gx.num || 0) + ':' + (_gx.src || ''); } catch (_) {} }   // guard 去重 key（不改 ev.msg_id）
    if (!_mid) { try { _mid = 'H:' + ev.type + ':' + (ev.uid || 0) + ':' + require('node:crypto').createHash('md5').update(String(ev.text || '') + '|' + String(ev.extra || '')).digest('hex').slice(0, 16); } catch (_) {} }   // 无 msg_id 事件（进房/点赞/违规等）用内容 hash 兜底（仅 120s 内跨 stream 判重）
    if (_mid) {
      try {
        const _seen = db.prepare('SELECT stream_id, ts_ms FROM raw_ev_seen WHERE k=?').get(_mid);
        if (_seen && String(_seen.stream_id) !== String(sid) && (_mid.slice(0,2) !== 'H:' || (Date.now() - Number(_seen.ts_ms || 0) < 120000))) { stats.deduped = (stats.deduped || 0) + 1; return 0; }
        if (!_seen) db.prepare('INSERT OR REPLACE INTO raw_ev_seen(k,stream_id,ts_ms) VALUES(?,?,?)').run(_mid, String(sid), Date.now());
      } catch (_) {}
    }
    if (ev.type === 7) { if (onRedPacket) onRedPacket(rec, ev); }
    else onEvent(rec, ev);
    stats.events += 1;
    return ev.type;
  }
  // 旧实现每轮都从 listRawStreamIds 的头部重新开始，
  //   排前面的大房间把 200ms 预算吃光就 return，后面的流永远轮不到（有的流被饿死好几分钟）。
  //   现在：待办队列 shift/push 轮转（处理不完的放回队尾，追平的移出），谁也不能连占两轮预算。
  // 旧实现每个 pump 都 SELECT DISTINCT stream_id FROM raw_frame：
  //   raw_frame 是 WITHOUT ROWID + 大 BLOB，全表扫描要几十毫秒；再对每条流逐条 SELECT uid/游标/取帧也要几十毫秒。
  //   25ms 一次 => CPU 大半全花在空转上，吞吐远低于到货速度 => 永远追不上。
  //   现在：候选 stream_id 列表缓存 5s；是否有未消费帧用 PK 索引探针（微秒级），每 1s 只探一轮。
  let _candSids = []; let _candAt = 0; let _orphanLogged = '';
  let _pendingSids = []; let _pendingAt = 0;
  let _lastPruneAt = 0;
  let _probeStmt = null;
  const PROBE_PENDING_SQL = 'SELECT 1 AS x FROM raw_frame f WHERE f.stream_id=?1 AND f.source_seq > COALESCE((SELECT c.last_complete_seq FROM raw_frame_cursor c WHERE c.consumer=?2 AND c.stream_id=?1),0) LIMIT 1';
  function refreshPending(nowMs) {
    if (!_candAt || nowMs - _candAt >= 15000) {
      try { _candSids = db.prepare('SELECT DISTINCT stream_id FROM raw_frame ORDER BY stream_id').all().map(r => String(r.stream_id)); _candAt = nowMs; } catch (_) {}
    }
    const probe = _probeStmt || (_probeStmt = db.prepare(PROBE_PENDING_SQL));
    const out = [];
    for (const sid of _candSids) {
      try { if (probe.get(sid, consumerName)) out.push(sid); } catch (_) {}
    }
    // 保留当前队列里还没探到的（可能刚被本轮加进来的）顺序无所谓，统一重建
    _pendingSids = out; _pendingAt = nowMs;
  }
  function pruneRawOnce(nowMs) {
    if (nowMs - _lastPruneAt < 300000) return;   // [11:05] 清理从每 60s 改每 5 分钟（一次清 1062 条游标的 DELETE 循环比较贵）
    _lastPruneAt = nowMs;
    // pruneRawOnce 分批删（配合 idx_raw_ev_seen_ts）：每批 5000 行、最多 60 批、批间 touchLease()；
    //   原来一次 DELETE 24h 前的全部（全表扫）要卡几十秒。
    try {
      const cut = nowMs - 86400000;
      const delSeen = db.prepare('DELETE FROM raw_ev_seen WHERE k IN (SELECT k FROM raw_ev_seen WHERE ts_ms < ? LIMIT 5000)');
      let seenRemoved = 0;
      for (let i = 0; i < 60; i++) {
        const info = delSeen.run(cut);
        const n = Number(info && info.changes) || 0;
        seenRemoved += n;
        if (n < 5000) break;
        touchLease();
        if (Date.now() - nowMs > 5000) break;   // 一轮最多占 5 秒，剩下的 5 分钟后再删
      }
      if (seenRemoved) stats.prunedEvSeen = (stats.prunedEvSeen || 0) + seenRemoved;
      touchLease();
    } catch (_) {}
    // raw_frame 已消费行清理：只删「游标已确认完成 + 超过保留期（默认 30 分钟）」的行。
    //   之前从不清 => 上线几个小时就堆了几十万行、几十 MB。
    try {
      const keepMs = Math.max(60000, Number(process.env.RAW_FRAME_KEEP_MS) || 30 * 60 * 1000);
      const cutoff = nowMs - keepMs;
      const rows = db.prepare('SELECT stream_id, last_complete_seq FROM raw_frame_cursor WHERE consumer=? AND last_complete_seq > 0').all(consumerName);
      const del = db.prepare('DELETE FROM raw_frame WHERE stream_id=? AND source_seq<=? AND received_ms<?');
      let removed = 0;
      for (const r of rows) {
        touchLease();   // 清理大批行时单次 DELETE 循环可能超过 10s lease TTL -> 续租没发生 -> LEASE_LOST FATAL。
        try { const info = del.run(String(r.stream_id), Number(r.last_complete_seq), cutoff); removed += Number(info && info.changes) || 0; } catch (_) {}
      }
      touchLease();
      if (removed) { stats.prunedRows = (stats.prunedRows || 0) + removed; stats.lastPruneRows = removed; }
    } catch (_) {}
  }
  function pumpOnce() {
    if (stopped || fatalError || !lease || ticking) return null;
    ticking = true; touchLease(); const _t0 = Date.now();
    const before = { frames: 0, events: 0 };
    try {
      pruneRawOnce(_t0);
      if (!_pendingAt || _t0 - _pendingAt >= 2000 || (_pendingSids.length === 0 && _t0 - _pendingAt >= 250)) refreshPending(_t0);   // 队列吃空后 250ms 就再探（队列非空仍 2s，轮转公平不变）
      while (_pendingSids.length && Date.now() - _t0 <= budgetMs) {
        const sid = _pendingSids.shift();
        let outOfBudget = false;
        for (;;) {
          touchLease();
          // 一次取一批帧（_BATCH 帧一条 SELECT）+ 每帧只写一次游标（不再每条消息写）
          const frames = rawq.readRawFrameBatch(db, consumerName, sid, _BATCH_FRAMES);
          if (!frames.length) break;
          for (const frame of frames) {
            const rec = recFor(Number(frame.uid));
            // 该 uid 已不在监控名单（频道被删 / 停录）但 raw_frame 里还留着它未消费的帧：
            // 跳过并推进游标，不能让整个消费线报错卡住（否则 onOnline(undefined) 抛错 → 每轮都卡在这帧 → 其它房间也停摆）。
            if (!rec) {
              stats.orphanFrames = (stats.orphanFrames || 0) + 1;
              if (_orphanLogged !== String(frame.uid)) { _orphanLogged = String(frame.uid); log('[raw-lite] skip orphan frame uid=' + frame.uid + ' (not in channel list) ' + sid + '#' + frame.source_seq); }
              rawq.advanceFrame(db, consumerName, sid, frame.source_seq, 1, 1, nowFn(), null);
              stats.frames += 1; before.frames += 1;
              continue;
            }
            const msgs = decodeRawFrame(frame.bytes);
            if (!Array.isArray(msgs)) throw new Error('RAW_LITE_DECODE_NOT_ARRAY ' + sid);
            if (frame.startOrdinal > 1 && frame.startOrdinal > msgs.length) throw new Error('RAW_LITE_PARSE_BOUNDARY_CHANGED ' + sid + '#' + frame.source_seq);
            if (msgs.length === 0) { rawq.advanceFrame(db, consumerName, sid, frame.source_seq, 1, 1, nowFn(), null); stats.frames += 1; before.frames += 1; continue; }
            let handled = frame.startOrdinal - 1;
            for (let ordinal = frame.startOrdinal; ordinal <= msgs.length; ordinal += 1) {
              const _evType = dispatch(rec, msgs[ordinal - 1], frame.received_ms, sid);
              if (faultLeft > 0 && _evType === 1) { faultLeft -= 1; if (faultLeft === 0) { log('[raw-lite][fault] kill before mark (danmaku) at ' + sid + '#' + frame.source_seq + '/' + ordinal + '/' + msgs.length); process.kill(process.pid, 'SIGKILL'); } }
              handled = ordinal;
              before.events += 1;
              if (Date.now() - _t0 > budgetMs) break;
            }
            // 一次写游标：整帧处理完 → 完成态；预算到卡在帧中间 → pending 态（下次从 handled+1 续）
            rawq.advanceFrame(db, consumerName, sid, frame.source_seq, handled, msgs.length, nowFn(), null);
            if (handled < msgs.length) { outOfBudget = true; break; }
            stats.frames += 1; before.frames += 1; stats.lastFrameMs = nowFn();
            if (Date.now() - _t0 > budgetMs) { outOfBudget = true; break; }
          }
          if (outOfBudget) break;
        }
        if (outOfBudget) { _pendingSids.push(sid); return before; }   // 没处理完 → 放回队尾，下一轮从下一条流开始
      }
      return before;
    } catch (error) {
      stats.errors += 1; stats.lastError = String(error && error.message || error);
      if (error && (error.code === 'RAW_CONSUMER_LEASE_LOST' || /RAW_CONSUMER_LEASE_LOST/.test(stats.lastError))) {
        // 丢了租约不再永久 FATAL 停摆（旧行为：一次卡顿>10s 续租失败 => 整条消费线停到人工重启）。
        // 现在：清掉 pump → 2 秒后重新 acquire；acquireRawLease 只有「本 owner 的过期租约」或「无人持有效租约」才会成功。
        log('[raw-lite] lease lost, will re-acquire: ' + stats.lastError);
        if (pumpTimer) { clearInterval(pumpTimer); pumpTimer = null; }
        lease = null; loggedHeld = false;
        if (!stopped && !retryTimer) retryTimer = setTimeout(() => { retryTimer = null; acquire(); }, 2000);
      } else log('[raw-lite] pump error (will retry): ' + stats.lastError);
      return null;
    } finally { ticking = false; }
  }

  function schedulePump() { if (pumpTimer || stopped || fatalError) return; pumpOnce(); if (!stopped && !fatalError) pumpTimer = setInterval(() => { if (!stopped && !fatalError) pumpOnce(); }, pollMs); }
  function acquire() {
    if (stopped || lease || fatalError) return;
    try {
      lease = rawq.acquireRawLease(db, consumerName, owner, leaseTtlMs, nowFn(), { scopeUid: 0 });
      stats.acquired += 1; log('[raw-lite] acquired owner=' + owner + ' token=' + lease.token);
      schedulePump();
    } catch (error) {
      if (error && error.code === 'RAW_CONSUMER_LEASE_HELD') {
        if (!loggedHeld) { loggedHeld = true; log('[raw-lite] waiting for previous consumer lease expiry'); }
        if (!stopped) retryTimer = setTimeout(acquire, Math.min(250, Math.max(25, Math.floor(leaseTtlMs / 4))));
      } else { stats.errors += 1; stats.lastError = String(error && error.message || error); log('[raw-lite] acquire error, retrying: ' + stats.lastError); if (!stopped) retryTimer = setTimeout(acquire, 1000); }
    }
  }
  function start() { if (stopped || lease || retryTimer || pumpTimer) return; acquire(); }
  function stop() { stopped = true; if (retryTimer) { clearTimeout(retryTimer); retryTimer = null; } if (pumpTimer) { clearInterval(pumpTimer); pumpTimer = null; } if (lease) { try { rawq.releaseRawLease(db, lease, nowFn()); } catch (_) {} lease = null; } }
  function status() { return { pid: process.pid, owner, token: lease ? lease.token : null, acquired: !!lease, ticking, stopped, fatal: fatalError ? String(fatalError.message || fatalError) : null, consumerName, pollMs, leaseTtlMs, stats: { ...stats } }; }

  return { start, stop, pumpOnce, status, stats, get lease() { return lease; } };
}

module.exports = { WHITELIST, decodeRawFrame, createRawConsumerLite };