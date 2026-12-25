// index.js — 主程序：调度录制 + 快照轮询
const fs = require('fs');
const path = require('path');
const dbMod = require('./lib/db');
const { db, st } = dbMod;
const RoomRecorder = require('./lib/recorder');
const { PARSER_VERSION } = require('./lib/parser');
// 采集/消费分离：RAW_CONSUMER=1 时本进程做「消费者」——不连 WS、不拿 token，从 raw_frame 读帧跑原业务回调。
// 采集器是 app/lib/raw-collector-service.cjs（另一个进程）。详见 docs/部署指南-服务器版.md。
const RAW_CONSUMER = process.env.RAW_CONSUMER === '1';
const { mapLimit, jitter } = require('./lib/limiter');
const bili = require('./lib/bili');
const store = require('../lib/store');   // v2 热区写入（下播流水用）
const fanmedal = require('./lib/fanmedal');
const overlapLocal = require('./lib/overlapLocal');
const statusAuthority = require('./lib/status-authority.cjs');

const CONFIG_PATH = process.env.CONFIG || path.join(__dirname, 'config.json');
const cfg = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));

const SNAPSHOT_LIVE_MS = (cfg.snapshotLiveSec || 60) * 1000;   // 默认 60 秒，保证同接曲线有分钟级分辨率
const SNAPSHOT_IDLE_MS = (cfg.snapshotIdleSec || 1800) * 1000;
const APPDATA = process.env.APPDATA_DIR || path.join(__dirname, 'appdata');
fs.mkdirSync(APPDATA, { recursive: true });

// 北京时间（不能用 toISOString，那是 UTC，差 8 小时）
function ts() {
  const d = new Date();
  const p = n => String(n).padStart(2, '0');
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' +
         p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds());
}
function log(...a) {
  const s = `[${ts()}] ` + a.join(' ');
  console.log(s);
  try { fs.appendFileSync(path.join(APPDATA, 'recorder.log'), s + '\n'); } catch {}
}

// ---------- 会话与缓冲 ----------
const sessions = new Map();   // uid -> { sessionId, startMs }
// 开播缓冲：WS 一连上就收事件，等 HTTP 确认开播后回填
// 开播缓冲：WS 一连上就收事件，等 HTTP 确认开播后回填
// 放大到 120 秒 / 8192 条，容忍快照延迟更久，也扛得住热门房间开播刷屏
// 内存代价：最坏 50 频道 × 8192 条 × ~200B ≈ 80MB（实际远低于此）
const OPEN_BUFFER_MS = 360000;    // 6 分钟：配合 180 秒快照，开播初期绝不留白
const OPEN_BUFFER_MAX = 16384;   // 热门房间刷屏也不截断
const _liveFlag = new Map();
const _lastSnapWrite = new Map();   // uid -> 上次写快照的时间，用于去重   // uid -> {t,v} 批量接口在播状态缓存（30 秒）
const openBuffer = new Map();
let _lastIngestActivityAt = Date.now();   // legacy 入库活动（停滞监控用）

// 下播宽限期：断线 180 秒内复播，沿用原场次
const GRACE_MS = 3000;     // 下播即切场：60s→3s（只留 3 秒确认余量；短复播 ≥3s 会切成新场）
const grace = new Map();  // uid -> 弱事件暂存（进房/点赞），攒够 5 条才开场
const buffers = new Map();    // uid -> rows[]
// ===== 直写类小语句失败(如 SQLITE_BUSY) -> 进内存重试队列，每 5 秒重试到成功 =====
const _wrFailQueue = [];
function _wrRetryPush(kind, args) { if (_wrFailQueue.length < 5000) _wrFailQueue.push({ kind: kind, args: args, at: Date.now() }); }
const _wrRetryTimer = setInterval(function () {
  if (!_wrFailQueue.length) return;
  for (let i = _wrFailQueue.length - 1; i >= 0; i--) {
    const it = _wrFailQueue[i];
    try {
      if (it.kind === 'blind') st.insertBlindBox.run.apply(st.insertBlindBox, it.args);
      else if (it.kind === 'user') st.upsertUser.run.apply(st.upsertUser, it.args);
      _wrFailQueue.splice(i, 1);
    } catch (e) { /* 保留在队列里下次再试 */ }
  }
}, 5000);
if (_wrRetryTimer && _wrRetryTimer.unref) _wrRetryTimer.unref();
// 交接写入门控：新进程连接期间先不写库（旧进程还在写），缓冲后回放
let HANDOFF_GATE = false;
let HANDOFF_BUFFER = [];
const HANDOFF_BUFFER_LIMIT = 20000;
let HANDOFF_DROPPED = 0;
function queueHandoffEvent(rec, ev) {
  if (HANDOFF_BUFFER.length < HANDOFF_BUFFER_LIMIT) {
    HANDOFF_BUFFER.push({ rec, ev });
    return;
  }
  HANDOFF_DROPPED++;
  if (HANDOFF_DROPPED === 1) log('[交接] 缓冲达到 20000 条，后续超额事件将被丢弃');
}
function openHandoffGate(stopAt) {
  HANDOFF_GATE = false;
  const buf = HANDOFF_BUFFER; HANDOFF_BUFFER = [];
  let replayed = 0, skipped = 0;
  for (const it of buf) {
    // 有消息 ID 的迟到事件交给同场数据库去重；来源时间早于回执并非已入库的证明。
    if (stopAt && !it.ev.msg_id && it.ev.ts_ms < stopAt) { skipped++; continue; }
    replayed++;
    if (it.ev.type === 7) { try { onRedPacket(it.rec, it.ev); } catch (e) {} }
    else { try { onEvent(it.rec, it.ev); } catch (e) {} }
  }
  if (buf.length) log('[交接] 写入门控打开：回放 ' + replayed + ' 条，按回执时间跳过无 ID 事件 ' + skipped + ' 条');
  if (HANDOFF_DROPPED) log('[交接] 本次缓冲溢出丢弃 ' + HANDOFF_DROPPED + ' 条');
  HANDOFF_DROPPED = 0;
}
const FLUSH_MS = 2000;
// 仅调整在线缓冲的首次持久化；离线重试和热区刷盘保持原节奏。
const FIRST_PERSIST_MS = process.env.RECORDER_FIRST_PERSIST_MS === "1000" ? 1000 : FLUSH_MS;
const MAX_BUF = 500;

// 交接回执文件（旧格式 pid/at/ok 只读兼容）
const ACK_FILE = path.join(APPDATA, 'handoff-ack.json');
function recoverBeforeIntake() {
  const recovery = dbMod.recoverHotBatches();
  const flushed = dbMod.flushHot({ force: true });
  if (recovery?.failed || flushed?.failed) log('[恢复] 仍有待写批次，保留重试');
}

function ensureUser(ev) {
  // 匿名用户（uid=0 且昵称打码）不入 user 表
  if (ev.anonymous) return;
  if (!ev.uid) return;
  try {
    st.upsertUser.run(ev.uid, ev.uname || '', ev.medal_name || '', ev.medal_level || 0, ev.guard_level || 0, ev.ts_ms);
  } catch (e) {}
}

function parseGiftValue(ev) {
  try {
    const x = JSON.parse(ev.extra || '{}');
    // 银瓜子礼物 = 免费，不算钱
    if (x.coin_type === 'silver') return 0;
    // total_coin 是金瓜子，/1000 = 元
    if (x.total_coin) return Number(x.total_coin) / 1000;
    // 连击包没有 total_coin，用 price*num
    if (x.price && x.num) return (Number(x.price) * Number(x.num)) / 1000;
    if (x.coin_type === 'silver') return 0;   // 银瓜子不算钱
  } catch {}
  return 0;
}
function parseGuardValue(ev) {
  try {
    const x = JSON.parse(ev.extra || '{}');
    // 一律优先用 price：V2 的 price 已是多月总价，
    //   total_coin 是旧解析器乘过月数的值（12月提督会变 N 元）；
    //   V1（GUARD_BUY）的 price 是单月价，1 个月就是它本身。
    let v = x.price ? Number(x.price) / 1000 : (x.total_coin ? Number(x.total_coin) / 1000 : 0);
    // 0.1 折上舰（舰长 1.9 元）：主播收益按官方原价 198 计（只涉及舰长）
    if (v > 0 && v < 100 && Number(x.guard_level) === 3) v = 198;
    return v;
  } catch { return 0; }
}
function parseScValue(ev) {
  try { const x = JSON.parse(ev.extra || '{}'); return Number(x.price || 0); } catch { return 0; }
}

// ===== 违规片段时长台账（对标千秋 session_duration.account_duration）=====
// 违规时只作废「当前正常片段」的时长（累加 duration_invalid_ms），置 paused_since；
// 复播（HTTP 确认在播 / grace 恢复）时开启新片段并从该时刻重新计有效时长。
// duration_valid 仍保留（0 = 本场有过违规），有效天计算改用 duration_invalid_ms。
function invalidateDurationAt(sessionId, atMs, cmd) {
  try {
    const r = db.prepare('SELECT start_ms, duration_seg_start_ms, duration_paused_since_ms, duration_invalid_ms, duration_ledger FROM live_session WHERE session_id=?').get(sessionId);
    if (!r) return;
    const T = Number(atMs) || Date.now();
    const segStart = Number(r.duration_seg_start_ms) || Number(r.start_ms) || T;
    let inv = Number(r.duration_invalid_ms) || 0;
    if (!r.duration_paused_since_ms) inv += Math.max(0, T - segStart);
    const paused = Number(r.duration_paused_since_ms) || T;
    db.prepare('UPDATE live_session SET duration_valid=0, duration_seg_start_ms=NULL, duration_paused_since_ms=?, duration_invalid_ms=?, duration_ledger=? WHERE session_id=?')
      .run(paused, inv, String(r.duration_ledger || '') + JSON.stringify({ cmd, at: T, invalid_ms: inv }) + ';', sessionId);
  } catch (e) {}
}
function resumeDurationIfPaused(uid, t) {
  try {
    const s = sessions.get(Number(uid));
    const sid = s && s.sessionId;
    if (!sid) return;
    const r = db.prepare('SELECT duration_paused_since_ms, duration_invalid_ms FROM live_session WHERE session_id=?').get(sid);
    if (!r || r.duration_paused_since_ms == null) return;
    const inv = (Number(r.duration_invalid_ms) || 0) + Math.max(0, t - Number(r.duration_paused_since_ms));
    db.prepare('UPDATE live_session SET duration_invalid_ms=?, duration_paused_since_ms=NULL, duration_seg_start_ms=?, duration_valid=1 WHERE session_id=?')
      .run(inv, t, sid);
    log(`[违规恢复] 场次 ${sid} 恢复计有效时长（${new Date(t).toLocaleString('zh-CN')}）`);
  } catch (e) {}
}
function finalizeDurationAtEnd(sessionId, endMs) {
  try {
    const r = db.prepare('SELECT duration_paused_since_ms, duration_invalid_ms FROM live_session WHERE session_id=?').get(sessionId);
    if (!r || r.duration_paused_since_ms == null) return;
    const inv = (Number(r.duration_invalid_ms) || 0) + Math.max(0, endMs - Number(r.duration_paused_since_ms));
    db.prepare('UPDATE live_session SET duration_invalid_ms=?, duration_paused_since_ms=NULL WHERE session_id=?').run(inv, sessionId);
  } catch (e) {}
}


// ===== 礼物/盲盒字典自动维护 =====
// 作用：从实时 WS 数据自动构建字典，能发现 B站 的新礼物、改名、改价
function updateGiftDict(extra, tsMs) {
  try {
    const gid = Number(extra.gift_id) || 0;
    const name = extra.gift_name || '';
    const price = Number(extra.price) || 0;
    const coin = extra.coin_type || 'gold';
    if (!gid || !name) return;

    const old = db.prepare('SELECT gift_name, price, change_log FROM gift_dict WHERE gift_id=?').get(gid);
    if (!old) {
      db.prepare(`INSERT INTO gift_dict
        (gift_id, gift_name, price, coin_type, first_seen_ms, last_seen_ms, seen_count, change_log)
        VALUES (?,?,?,?,?,?,1,'[]')`).run(gid, name, price, coin, tsMs, tsMs);
      log(`[新礼物] ${name} (id ${gid}) 单价 ${price} ${coin}`);
      return;
    }

    // 已有：检测变化
    const changes = [];
    if (old.gift_name !== name) changes.push({ t: '改名', from: old.gift_name, to: name });
    if (old.price !== price) changes.push({ t: '改价', from: old.price, to: price });

    if (changes.length) {
      let hist = [];
      try { hist = JSON.parse(old.change_log || '[]'); } catch (e) {}
      for (const ch of changes) {
        hist.push({ ...ch, at: tsMs });
        if (ch.t === '改名') log(`[礼物改名] ${ch.from} → ${ch.to} (id ${gid})`);
        else log(`[礼物改价] ${name} ${ch.from} → ${ch.to} 金瓜子`);
      }
      // 只保留最近 20 条
      if (hist.length > 20) hist = hist.slice(-20);
      db.prepare(`UPDATE gift_dict SET gift_name=?, price=?, coin_type=?,
        prev_name=?, prev_price=?, last_seen_ms=?, seen_count=seen_count+1, change_log=?
        WHERE gift_id=?`).run(
        name, price, coin,
        old.gift_name, old.price, tsMs, JSON.stringify(hist), gid
      );
    } else {
      db.prepare('UPDATE gift_dict SET last_seen_ms=?, seen_count=seen_count+1 WHERE gift_id=?')
        .run(tsMs, gid);
    }
  } catch (e) {}
}

function updateBlindDict(blind, tsMs) {
  try {
    const bid = Number(blind.box_gift_id) || 0;
    const name = blind.box_name || '';
    const price = Number(blind.box_price) || 0;
    if (!bid) return;

    // 爆出礼物池
    const revealedNames = (blind.revealed_list || []).map(g => g.name).filter(Boolean);

    const old = db.prepare('SELECT box_name, box_price, revealed_pool, change_log FROM blind_dict WHERE box_gift_id=?').get(bid);
    if (!old) {
      db.prepare(`INSERT INTO blind_dict
        (box_gift_id, box_name, box_price, revealed_pool, first_seen_ms, last_seen_ms, seen_count, change_log)
        VALUES (?,?,?,?,?,?,1,'[]')`).run(
        bid, name, price, JSON.stringify(revealedNames), tsMs, tsMs);
      log(`[新盲盒] ${name} (id ${bid}) 单价 ${price} 金瓜子 | 爆出池: ${revealedNames.join(', ')}`);
      return;
    }

    let pool = [];
    try { pool = JSON.parse(old.revealed_pool || '[]'); } catch (e) {}

    const changes = [];
    if (old.box_name !== name) changes.push(`盲盒改名 ${old.box_name} → ${name}`);
    if (old.box_price !== price) changes.push(`盲盒改价 ${old.box_price} → ${price}`);

    const newItems = [];
    for (const n of revealedNames) {
      if (!pool.includes(n)) { pool.push(n); newItems.push(n); }
    }
    if (newItems.length) changes.push(`新增爆出礼物: ${newItems.join(', ')}`);

    if (changes.length) {
      let hist = [];
      try { hist = JSON.parse(old.change_log || '[]'); } catch (e) {}
      for (const c of changes) hist.push({ t: c, at: tsMs });
      if (hist.length > 20) hist = hist.slice(-20);

      for (const c of changes) log(`[盲盒变化] ${name}: ${c}`);

      db.prepare(`UPDATE blind_dict SET box_name=?, box_price=?, prev_name=?, prev_price=?,
        revealed_pool=?, last_seen_ms=?, seen_count=seen_count+1, change_log=?
        WHERE box_gift_id=?`).run(
        name, price, old.box_name, old.box_price,
        JSON.stringify(pool), tsMs, JSON.stringify(hist), bid
      );
    } else {
      db.prepare('UPDATE blind_dict SET last_seen_ms=?, seen_count=seen_count+1 WHERE box_gift_id=?')
        .run(tsMs, bid);
    }
  } catch (e) {}
}

// 离线事件：下播期间的礼物/舰长/SC
// 单独存成 status='offline' 的场次（每天一条），这样报表能自然汇总到收入里
const _offlineCache = new Map();   // uid -> sessionId

// off-<uid>-<YYYYMMDD> → 当天 00:00 的时间戳
function sessionStartOf(sessionId) {
  const m = /-(\d{8})$/.exec(String(sessionId || ''));
  if (!m) return Date.now();
  const y = m[1].slice(0, 4), mo = m[1].slice(4, 6), dd = m[1].slice(6, 8);
  return new Date(Number(y), Number(mo) - 1, Number(dd)).getTime();
}

function getOfflineSessionId(uid, tsMs) {
  const d = new Date(tsMs || Date.now());
  const day = d.getFullYear() + String(d.getMonth() + 1).padStart(2, '0') + String(d.getDate()).padStart(2, '0');
  const key = uid + '|' + day;
  const hit = _offlineCache.get(key);
  if (hit) return hit;

  const sessionId = 'off-' + uid + '-' + day;
  const dayStart = new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  try {
    // 补 end_ms：原来没写，导致显示成 1970/1/1
    const dayEnd = dayStart + 86400000 - 1000;   // 当天 23:59:59
    db.prepare(`INSERT OR IGNORE INTO live_session
      (session_id, uid, room_id, title, area, start_ms, end_ms, status, duration_min)
      VALUES (?, ?, ?, ?, ?, ?, ?, 'offline', 0)`).run(
      sessionId, uid, 0, '下播期间', 'offline', dayStart, dayEnd);
    // 已存在但 end_ms 为空的老记录，顺手补上
    db.prepare("UPDATE live_session SET end_ms=? WHERE session_id=? AND (end_ms IS NULL OR end_ms=0)")
      .run(dayEnd, sessionId);
  } catch (e) {}
  _offlineCache.set(key, sessionId);
  return sessionId;
}

function recordOfflineEvent(rec, ev) {
  const uid = rec.uid;
  const sessionId = getOfflineSessionId(uid, ev.ts_ms);
  // 离线事件沿用归档统计口径。仅在持久化事务尚未提交时保留原始事件重试。
  const row = { session_id: sessionId, ts_ms: ev.ts_ms, uid: ev.uid || 0, type: ev.type,
    text: ev.text || "", extra: ev.extra || null, msg_id: ev.msg_id || null,
    color: ev.color || "#ffffff", size: ev.size || 25, mode: ev.mode || 1,
    medal_name: ev.medal_name || ev.medalName || "", medal_level: ev.medal_level || ev.medalLevel || 0,
    guard_level: ev.guard_level || ev.guardLevel || 0, uname: ev.uname || "" };
  enqueueOffline(row);

  // 累加到离线场次
  let gift = 0, guard = 0, sc = 0;
  if (ev.type === 2) gift = parseGiftValue(ev);
  else if (ev.type === 3) guard = parseGuardValue(ev);
  else if (ev.type === 4) sc = parseScValue(ev);
  // 不再单独累加 live_session 金额：
  // 事件已进 dm_hot，日终 archiveSession 会算出 dm_session_stat（唯一口径）
  // 保留 live_session 的字段只为老代码兼容，改由日终同步任务统一写

  const amount = gift + guard + sc;
  if (amount > 0) {
    log(`[下播流水] ${rec.channel.uname} ${ev.type === 2 ? '礼物' : ev.type === 3 ? '舰长' : 'SC'} ¥${amount.toFixed(2)}（${ev.uname || ev.uid}）`);
  }
}

// 红包入库：NEW / START / WINNER_LIST 三种事件各自 update 同一行（按 lot_id）。
// 同 lot_id 的两条消息（V1/V2）靠 UPSERT 天然去重。
function onRedPacket(rec, ev) {
  if (shuttingDown) return;
  if (HANDOFF_GATE) { queueHandoffEvent(rec, ev); return; }
  let x;
  try { x = JSON.parse(ev.extra || '{}'); } catch (e) { return; }
  const lot = Number(x.lot_id) || 0;
  if (!lot) return;
  const room = Number(rec && rec.channel && rec.channel.room_id) || 0;
  const anchorUid = Number(rec && rec.channel && rec.channel.uid) || 0;
  // 当前场次 skey（红包跟着场次走）
  let skey = null;
  try {
    const s0 = sessions.get(anchorUid);
    if (s0 && s0.sessionId) {
      const sm = db.prepare('SELECT skey FROM session_map WHERE session_id=?').get(s0.sessionId);
      skey = sm ? sm.skey : null;
    }
  } catch (e) {}
  try {
    // 亲密度红包不入库：它不是花钱买的（price=0），不产生流水
    if (x.rp === 'new' && x.kind !== 'intimacy') {
      // 补主播名：之前没写，页面「主播」列一直显示 -
      // 原来只补了主播名，没补社团名 → 25 条新红包 group_name 为空，
      // 一按社团筛选就全消失（看起来像「VR 的红包变少了」）。
      let _anchorName = '', _groupName = '';
      try {
        const _c = db.prepare('SELECT uname, group_name FROM channel WHERE uid=?').get(anchorUid);
        if (_c) { _anchorName = _c.uname || ''; _groupName = _c.group_name || ''; }
      } catch (e) {}
      st.rpNew.run(lot, skey, Number(ev.uid) || 0, ev.uname || '', room,
        x.kind || '', x.gift_name || '', Number(x.price) || 0, Number(x.num) || 1,
        Number(x.ts_send) || ev.ts_ms, anchorUid, _anchorName, x.awards || null, _groupName);
      // NEW 建好记录后，把先到的 START 补回来（清单 + 开奖时间）
      try {
        const _p = st.rpPendingGet.get(lot);
        if (_p) {
          if (_p.awards) {
            db.prepare("UPDATE dm_redpacket SET awards=? WHERE lot_id=? AND COALESCE(awards,'')=''")
              .run(_p.awards, lot);
          }
          if (_p.ts_draw) {
            db.prepare('UPDATE dm_redpacket SET ts_draw=? WHERE lot_id=? AND COALESCE(ts_draw,0)=0')
              .run(_p.ts_draw, lot);
          }
          st.rpPendingDel.run(lot);
        }
      } catch (e) {}
    } else if (x.rp === 'start') {
      // awards[] 来自 START（礼物红包的「内容」）。
      // 原来只 UPDATE 已有行 —— 但 START 可能比 NEW 先到，那时 dm_redpacket 还没这行，
      // UPDATE 影响 0 行，礼物清单就永久丢了（多数缺清单的红包里，中奖名单其实都在）。
      // 现在：先尝试直接更新；同时写进 rp_pending，等 NEW 建好记录后再补一次。
      const _tsDraw = Number(x.ts_draw) || ev.ts_ms;
      const _awJson = (Array.isArray(x.awards) && x.awards.length) ? JSON.stringify(x.awards) : null;
      st.rpStart.run(_tsDraw, lot);
      if (_awJson) {
        try {
          db.prepare('UPDATE dm_redpacket SET awards=? WHERE lot_id=?').run(_awJson, lot);
        } catch (e) {}
      }
      // 亲密度红包不入库，START 也不要往待补表里写。
      //   原因：亲密度红包不花钱（price=0），NEW 分支里有 x.kind !== 'intimacy' 的拦截，
      //   但 START 分支原来是无条件暂存 → 这类红包的 START 到了就永久躺在 rp_pending 里，
      //   NEW 永远不会来清理（来了也被拦掉）。例如 lot=29186970（示例主播 10:49）
      //   就是一条「亲密度红包×100」，主表里根本没有这个 lot。
      //   START 消息里没有 gift_name 字段，只能从 awards 的礼物名判断。
      const _isIntimacy = (function(){
        try {
          const _a = Array.isArray(x.awards) ? x.awards : [];
          if (!_a.length) return false;
          return _a.every(function(g){ return /亲密度/.test(String((g && g.gift_name) || '')); });
        } catch (e) { return false; }
      })();
      if (_isIntimacy) {
        // 亲密度红包：什么都不做（不 UPDATE 主表、不写待补表）
      } else {
        // 无条件暂存：NEW 若已先到，这里存的是冗余；NEW 若还没到，这里就是唯一副本
        try { st.rpStartPending.run(lot, _tsDraw, _awJson, Date.now()); } catch (e) {}
      }
      // 若记录已存在（NEW 先到），补完就可以删掉待补条目
      try {
        const _has = db.prepare('SELECT 1 x FROM dm_redpacket WHERE lot_id=?').get(lot);
        if (_has) st.rpPendingDel.run(lot);
      } catch (e) {}
    } else if (x.rp === 'winner') {
      const rows = Array.isArray(x.rows) ? x.rows : [];
      // 中奖者的礼物名不要靠 winner_info 的数组位置去猜——位置不固定，
      // 猜出来的是别的字段（gift_coin 里混进 16639979 这种值就是这么来的）。
      // 正确做法：用每人的 gift_id 去 dm_redpacket.awards 里查名字（awards 里是标准的 {gift_id,gift_name}）。
      let _awMap = null;
      try {
        const _rp = db.prepare('SELECT awards FROM dm_redpacket WHERE lot_id=?').get(lot);
        if (_rp && _rp.awards) {
          _awMap = new Map();
          for (const a of JSON.parse(_rp.awards)) {
            const gid = Number(a.gift_id) || 0;
            if (gid && a.gift_name) _awMap.set(gid, a.gift_name);
          }
        }
      } catch (e) { _awMap = null; }
      for (const w of rows) {
        const _gid = Number(w.gift_id) || 0;
        const _name = (w.gift_name || '') || (_awMap && _awMap.get(_gid)) || '';
        st.rpWinner.run(lot, Number(w.uid) || 0, w.uname || '', _gid,
          _name,
          Number(w.win_ts) || ev.ts_ms, Number(w.amount) || 0, Number(w.gift_coin) || 0);
      }
      // START 比 WINNER_LIST 后到的情况：清单有了，把这场里礼物名为空的中奖记录补上
      if (_awMap && _awMap.size) {
        try {
          const _upd = db.prepare("UPDATE dm_rp_winner SET gift_name=? WHERE lot_id=? AND gift_id=? AND COALESCE(gift_name,'')=''");
          for (const [gid, nm] of _awMap) _upd.run(nm, lot, gid);
        } catch (e) {}
      }
      st.rpSum.run(Number(x.total_num) || rows.length, Number(x.award_num) || rows.length, lot);
      // START 事件可能丢失，导致 ts_draw 一直 NULL、页面显示「待开奖」。
      // 中奖名单到了就说明已经开奖，用它的事件时间兜底补上 ts_draw。
      try {
        db.prepare('UPDATE dm_redpacket SET ts_draw=? WHERE lot_id=? AND ts_draw IS NULL')
          .run(Number(ev.ts_ms) || Date.now(), lot);
      } catch (e) {}
    }
  } catch (e) {
    try { log('红包入库失败 lot=' + lot + ': ' + e.message); } catch (e2) {}
  }
}

// 多月舰长单独告警：舰长金额只可能是 138 / 168 / 198 或红包 1.9，
// 出现「开通 N 月」且 N>1 就推一条，人工去核对金额是否等于 N × 单价。
// 多月舰长单独告警：舰长金额只可能是 138 / 168 / 198 或红包 1.9，
// 出现「开通 N 月」且 N>1 就推一条，人工去核对金额是否等于 N × 单价。
// 可选推送：config/alert-groups.json 配群号列表，再设环境变量 ALERT_WEBHOOK_URL
// （本地机器人 HTTP 接口，POST {group_id,message}）才会真发；缺任一项静默跳过。
function alertGroups() {
  try {
    const f = path.join(__dirname, '..', 'config', 'alert-groups.json');
    const j = JSON.parse(fs.readFileSync(f, 'utf8'));
    return Array.isArray(j.groups) ? j.groups.map(Number).filter(Boolean) : [];
  } catch (e) { return []; }
}

function pushAlert(title, body) {
  const groups = alertGroups();
  const endpoint = process.env.ALERT_WEBHOOK_URL;
  if (!groups.length || !endpoint) return;
  const text = '【' + title + '】\n' + body;
  const mod = endpoint.indexOf('https:') === 0 ? require('https') : require('http');
  for (const g of groups) {
    try {
      const data = JSON.stringify({ group_id: g, message: text });
      const req = mod.request(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) },
        timeout: 8000
      }, function (res) { res.resume(); });
      req.on('error', function () {});
      req.on('timeout', function () { try { req.destroy(); } catch (e) {} });
      req.write(data); req.end();
    } catch (e) {}
  }
}

const _multiAlerted = new Set();
function checkMultiMonthGuard(rec, ev) {
  let x; try { x = JSON.parse(ev.extra || '{}'); } catch (e) { return; }
  if (String(x.kind) !== 'guard') return;
  const num = Number(x.num) || 1;
  if (num <= 1) return;
  const key = (rec.channel && rec.channel.uid) + '|' + ev.uid + '|' + ev.ts_ms;
  if (_multiAlerted.has(key)) return;
  _multiAlerted.add(key);
  if (_multiAlerted.size > 5000) _multiAlerted.clear();
  const price = Number(x.price) || 0;
  const totalCoin = Number(x.total_coin) || 0;
  const perMonth = num ? Math.round(totalCoin / num) : 0;
  pushAlert('多月舰长需核对',
    '主播：' + (rec.channel && rec.channel.uname || '') + '\n' +
    '用户：' + (ev.uname || ev.uid) + '\n' +
    '月数：' + num + '\n' +
    'pay.price=' + price + '  total_coin=' + totalCoin + '\n' +
    '折算每月：￥' + (perMonth / 1000).toFixed(2) + '\n' +
    '应等于 138/168/198 之一，若不等说明 parser 的 price×num 有问题');
  try { fs.appendFileSync(path.join(__dirname, '..', 'logs', 'guard-multimonth.jsonl'),
    JSON.stringify({ ts: Date.now(), anchor: rec.channel && rec.channel.uname, uid: ev.uid, uname: ev.uname, num, price, total_coin: totalCoin, extra: ev.extra }) + '\n'); } catch (e) {}
}

const hotReloadTrace = new WeakMap();
function traceIntake(rec, stage) {
  if (String(rec.uid) !== process.env.RECORDER_TRACE_UID) return;
  let seen = hotReloadTrace.get(rec);
  if (!seen) { seen = new Set(); hotReloadTrace.set(rec, seen); }
  if (seen.has(stage)) return;
  seen.add(stage);
  log(`[录制诊断] uid=${rec.uid} ${stage}`);
}

function onEvent(rec, ev) {
  traceIntake(rec, 'intake');
  _lastIngestActivityAt = Date.now();
  if (shuttingDown) return;
  if (HANDOFF_GATE) { queueHandoffEvent(rec, ev); return; }
  const uid = rec.uid;

  // 违规事件：警告/强制下播/锁定 → 当前片段时长作废
  if (ev.type === 9 && ev.extra) {
    try {
      const x = JSON.parse(ev.extra);
      const roomId = Number(x.room_id) || rec.roomId;
      if (roomId === rec.roomId) {
        const sess = sessions.get(uid) || db.prepare("SELECT session_id FROM live_session WHERE uid=? AND status='live' ORDER BY start_ms DESC LIMIT 1").get(uid);
        if (sess) {
          invalidateDurationAt(sess.sessionId, ev.ts_ms, x.violation);
          log(`[违规] ${rec.channel.uname} ${x.violation} → 场次 ${sess.sessionId} 当前片段时长作废`);
        }
        // CUT_OFF / ROOM_LOCK 立即进入下播判定（等下一次批量确认）
        if (x.violation === 'CUT_OFF' || x.violation === 'ROOM_LOCK') {
          const rs = roomState.get(uid) || { offCount: 0, liveCount: 0 };
          rs.offCount = 2; rs.liveCount = 0; roomState.set(uid, rs);
          // 让快照循环下一轮立刻确认
          lastSnap.set(uid, { ...(lastSnap.get(uid) || {}), living: false });
        }
      }
    } catch (e) {}
    return;
  }

  const snap = lastSnap.get(uid) || {};

  // 未开播时：弹幕/进房没价值，丢弃；付费事件（礼物/舰长/SC）要收
  // 这就是「下播流水」的来源 —— 靠保持 WS 连接拿到
  // WS 刚报 LIVE 时：HTTPS 还没确认前先让事件进入开播缓冲（不丢）
  const _wsHint0 = wsStatusHint.get(Number(uid));
  const _wsLiveFresh = _wsHint0 && _wsHint0.value === 1 && (Date.now() - _wsHint0.at < 30000);
  if (snap.living === false && !snap.__forceLive && !_wsLiveFresh) {
    const isPaidOff = (ev.type === 2 || ev.type === 3 || ev.type === 4);
    if (!isPaidOff) return;
    return recordOfflineEvent(rec, ev);
  }

  // ===== 开播缓冲（30 秒 / 2048 条）=====
  // 原理：WS 一连上就开始收事件，此时 B站 HTTP 状态可能还没确认开播
  // 先把事件存进环形缓冲；等确认开播后回填，避免漏录开头几十秒
  if (!ev.__released && !sessions.has(uid)) {
    let buf = openBuffer.get(uid);
    if (!buf) { buf = { list: [], firstTs: ev.ts_ms }; openBuffer.set(uid, buf); }
    buf.list.push(ev);
    // 超过 2048 条或 30 秒，淘汰最早的
    while (buf.list.length > OPEN_BUFFER_MAX) buf.list.shift();
    while (buf.list.length && (ev.ts_ms - buf.list[0].ts_ms) > OPEN_BUFFER_MS) buf.list.shift();

    // 若已确认开播（批量接口或详细快照标记 living），立刻回填
    // 坑：逐房间快照 snap.living 有时不刷新（个别房间一直是 false），
    // 但批量接口已经判定在播（channel.is_living=1）。只信 snap 会导致
    // 事件永远堆在缓冲里被丢弃、也不建场次。这里再兜一层批量结果。
    let _batchLive = false;
    {
      const hit = _liveFlag.get(uid);
      if (hit && Date.now() - hit.t < 30000) {
        _batchLive = hit.v;
      } else {
        try {
          const row = db.prepare('SELECT is_living FROM channel WHERE uid=?').get(uid);
          _batchLive = !!(row && row.is_living);
        } catch (e) { _batchLive = false; }
        _liveFlag.set(uid, { t: Date.now(), v: _batchLive });
      }
    }
    traceIntake(rec, snap.living === true || _batchLive ? 'live_confirmed' : 'awaiting_live_confirmation');
    if (snap.living === true || _batchLive) {
      const list = buf.list.splice(0);
      openBuffer.delete(uid);
      log(`[${rec.channel.uname}] 回填开播缓冲 ${list.length} 条`);
      for (const e of list) { e.__released = true; onEvent(rec, e); }
      return;
    }

    // 付费事件在未开播房间也可能出现，不能用它创建直播场次。
    return;
  }

  let s = sessions.get(uid);

  // 沿用或新建场次
  if (!s) {
    let existing = null;
    try {
      existing = db.prepare(
        "SELECT session_id, start_ms FROM live_session WHERE uid=? AND status='live' ORDER BY start_ms DESC LIMIT 1"
      ).get(uid);
    } catch {}

    const biliStart = snap.liveTimeMs || 0;

    // B站 开播时间与记录差异太大 → 视为新场次
    if (existing && biliStart > 0) {
      const diffMin = Math.abs(existing.start_ms - biliStart) / 60000;
      if (diffMin > 5 && diffMin < 1e9) {
        const gapMs = biliStart - existing.start_ms;
        // 只有「新场次开播更晚」且间隔大于宽限期，才切分
        if (gapMs > GRACE_MS) {
          log(`[${rec.channel.uname}] 新场次（B站 ${new Date(biliStart).toLocaleString('zh-CN')}），结束旧场`);
          try {
            // 保护：end 必须晚于 start，否则时长会是负数（出现过 -901 分钟这种异常值）
            const _end = Math.max(biliStart, existing.start_ms + 60000, Date.now() - 86400000);
            const _dur = Math.max(1, Math.round((_end - existing.start_ms) / 60000));
            db.prepare("UPDATE live_session SET end_ms=?, duration_min=?, status='ended' WHERE session_id=? AND status='live'")
              .run(_end, _dur, existing.session_id);
            // 切分也要归档 + 重算 + 建索引（原来这里直接 UPDATE，漏了后续处理）
            try {
              const _ar = dbMod.archiveOnEnd(existing.session_id);
              if (_ar && _ar.blocks) log(`[${rec.channel.uname}] 切分归档 ${_ar.blocks} 块`);
            } catch (e2) {}
          } catch (e) {}
          existing = null;
        }
      }
    }

    if (existing) {
      s = { sessionId: existing.session_id, startMs: existing.start_ms };
      sessions.set(uid, s);
      grace.delete(uid);
      log(`[${rec.channel.uname}] 沿用场次 ${s.sessionId}`);
    } else {
      const sessionId = `${uid}-${Date.now()}`;
      const realStart = biliStart || (ev.ts_ms - 1000);
      // 保护：同一 uid + 同一开播时间已经有场次（含 live 的）就不再新建，避免重复
      try {
        // 只认还在 live 的同开场次；否则会沿用一条已结束的，新场永远建不出来
        // 原来只认 status='live'，但第一条常常已被误判 ended，
        // 查不到就建第二条 → 重复场次。现在也认「10 分钟内刚结束」的，直接复活。
        const dup = db.prepare(
          "SELECT session_id, status FROM live_session WHERE uid=? AND start_ms=? " +
          "AND (status='live' OR (status='ended' AND COALESCE(end_ms,0) > ?)) LIMIT 1"
        ).get(uid, realStart, Date.now() - 600000);
        if (dup) {
          if (dup.status === 'ended') {
            db.prepare("UPDATE live_session SET status='live', end_ms=NULL, duration_min=NULL WHERE session_id=?").run(dup.session_id);
            log(`[${rec.channel.uname}] 复活刚结束的场次 ${dup.session_id}`);
          } else {
            log(`[${rec.channel.uname}] 已有同开场次，沿用 ${dup.session_id}`);
          }
          s = { sessionId: dup.session_id, startMs: realStart };
          sessions.set(uid, s);
          grace.delete(uid);
          return;
        }
      } catch (e) {}
      s = { sessionId, startMs: realStart };
      sessions.set(uid, s);
      grace.delete(uid);
      try {
        // 开播时记下粉丝/舰长基数，供详情页算「本场增长」
    var _sf = st.latestFans.get(uid, realStart);
    var _sg = st.latestGuard.get(uid, realStart);
    st.createSession.run(sessionId, uid, rec.channel.room_id || 0, rec.channel.uname || '', '', realStart,
      _sf ? _sf.fans : null, (_sg && _sg.total != null) ? _sg.total : (_sf ? _sf.guard_total : null), _sf ? _sf.ts_ms : null);
      } catch (e) {}
      log(`[${rec.channel.uname}] 新场次 ${sessionId}（开播 ${new Date(realStart).toLocaleString('zh-CN')}）`);
    }
  }

  // 写入缓冲区（每 2 秒批量落盘）
  if (!buffers.has(uid)) buffers.set(uid, []);
  // ===== 身份快照 =====
  // 舰长等级：用户「当时」的舰队等级（取消舰长后 user 表会归零，所以必须存快照）
  let _gl = Number(ev.guard_level) || 0;
  if (!_gl) {
    try {
      const u = st.getUserLvl ? st.getUserLvl.get(ev.uid || 0) : null;
      if (u) _gl = u.guard_level || 0;
    } catch (e) {}
  }

  // 粉丝牌：只记录「本直播间的牌子」
  // 原因：观众可能佩戴其他直播间的牌子，但能否显示取决于各间规则
  //   · 允许跨间显示的间 → 弹幕里带着外站牌子
  //   · 不允许的间     → 只显示本间牌子
  // 判据：info[3][3]（牌子所属 roomid）=== 当前直播间 room_id
  // 若在本间没有牌子 → 不记录牌子（medal_level=0, medal_name=null）
  // ===== 牌子快照 =====
  // 口径调整（）：弹幕流/回放要「真实记录他当时戴的是什么牌子」
  //   · 戴本间牌子 → 记录本间的 uid + 等级
  //   · 戴外站牌子 → 也记录（uid 是外站主播的），这样回放看到的是真实佩戴状态
  //   · 隐藏牌子/无牌子 → 不记录
  // 另存 is_local 标记，便于统计时区分「本间粉丝」和「外来观众」
  let _ml = 0, _mu = 0, _local = 0;
  const _mRoom = Number(ev.medal_room_id) || 0;
  const _curRoom = Number(rec.channel.room_id) || 0;
  if (_mRoom && Number(ev.medal_level) > 0) {
    _ml = Number(ev.medal_level);
    _mu = Number(ev.medal_uid) || 0;
    _local = (_mRoom === _curRoom) ? 1 : 0;
    // 维护牌子名映射（本间和外站的都记）
    // 弹幕里同时带了：牌子名[1]、主播名[2]、roomid[3]、主播uid[12]
    // 所以即使是「我们没监控的主播」，也能完整记录牌子名和主播名
    if (_mu && ev.medal_name) {
      if (!global.__medalDict) global.__medalDict = new Map();
      const _k = _mu + ':' + ev.medal_name;
      if (!global.__medalDict.has(_k)) {
        global.__medalDict.set(_k, 1);
        try {
          st.setMedalDict.run(_mu, ev.medal_name, ev.medal_anchor || null, _mRoom || null, Date.now(), Date.now());
        } catch (e) {}
      }
    }
  }

  traceIntake(rec, 'session_buffer');
  buffers.get(uid).push({
    // rel_sec 语义是「相对开播秒数」，这里按秒写入（原为毫秒差，会得到一个很大的数）。
    // ⚠️ 但请注意：这个字段在 v2 里是【死字段】，改它不影响任何页面显示 ——
    //   ① 落盘时被丢弃：dm_hot / dm_blob 的编码器只存 ts_ms 的差值(delta)，不存 rel_sec
    //   ② 查询侧不重算：/api/danmaku 返回的 rel_sec 是从旧存储还原出来的，与这里无关
    //   ③ 前端不读它：public/index.html 里 0 处引用，时间轴用 ts_ms - start_ms 现场算
    // 保留这行是因为语义正确、留着无害。不要以为改它能解决"回放时间轴不准"。
    // 真要让 rel_sec 有意义，得改 lib/codec-encode.js 的存储格式 —— 那是另一件事。
    session_id: s.sessionId, uid: ev.uid || 0, ts_ms: ev.ts_ms, rel_sec: Math.round((ev.ts_ms - s.startMs) / 1000),
    type: ev.type, text: ev.text || '', color: ev.color || '', size: ev.size || 25, mode: ev.mode || 1,
    extra: ev.extra || null, user_hash: ev.user_hash || null, msg_id: ev.msg_id || null,
    guard_level: _gl, medal_level: _ml, medal_uid: _mu, medal_local: _local
  });

  // 内存累加
  if (ev.type === 1) { s.danmaku = (s.danmaku || 0) + 1; }
  else if (ev.type === 5) { s.interaction = (s.interaction || 0) + 1; }
  else if (ev.type === 2) { s.gift = (s.gift || 0) + parseGiftValue(ev); }
  else if (ev.type === 3) {
    // 多月舰长：金额只可能是 138/168/198，出现 N>1 就推告警人工核对
    checkMultiMonthGuard(rec, ev);
    // 舰长去重：GUARD_BUY(V1) 与 USER_TOAST_MSG_V2(V2) 是同一次上舰的两条消息
    // 只计 V2（有真实支付金额）；若 V1 先到，先计入、V2 到达时扣回重算
    const isV2 = (ev.extra || '').includes('"kind":"guard"');
    const gk = uid + ':' + (ev.uid || 0);
    const nowMs = ev.ts_ms;
    if (!s.__guardSeen) s.__guardSeen = new Map();
    const prev = s.__guardSeen.get(gk);
    if (isV2) {
      // V2 到达：若有同用户的 V1 已计入，先扣除
      if (prev && prev.v1 && nowMs - prev.ts <= 2000) {
        s.guard = Math.max(0, (s.guard || 0) - prev.v1);
      }
      s.guard = (s.guard || 0) + parseGuardValue(ev);
      s.__guardSeen.set(gk, { v1: 0, ts: nowMs });
    } else {
      // V1 到达：先记着，等 V2 来了再修正
      const gv = parseGuardValue(ev);
      s.guard = (s.guard || 0) + gv;
      s.__guardSeen.set(gk, { v1: gv, ts: nowMs });
    }
  }
  else if (ev.type === 4) { s.sc = (s.sc || 0) + parseScValue(ev); }

  // 付费用户
  if ((ev.type === 2 || ev.type === 3 || ev.type === 4) && ev.uid) {
    if (!s.payers) s.payers = new Set();
    s.payers.add(ev.uid);
  }

  // 用户信息
  if (ev.uid && ev.uname) {
    try { st.upsertUser.run(ev.uid, ev.uname, ev.medal_name || '', ev.medal_level || 0, ev.guard_level || 0, Date.now()); } catch (e) { _wrRetryPush('user', [ev.uid, ev.uname, ev.medal_name || '', ev.medal_level || 0, ev.guard_level || 0, Date.now()]); }
  }

  // 盲盒
  if (ev.type === 2 && ev.extra) {
    try {
      const x = JSON.parse(ev.extra);
      if (x.blind && x.blind.box_gift_id) {
        const b = x.blind;
        const revealedYuan = (b.revealed_coin || 0) / 1000;
        const profit = b.profit_yuan !== undefined ? b.profit_yuan : (revealedYuan - (b.cost_yuan || 0));
        // 同一场/同一毫秒/同一人/同一盲盒只记一次：raw 重放或 B站重发都不重复计
        var _bbDupe = false;
        try { _bbDupe = !!db.prepare('SELECT 1 AS x FROM blind_box WHERE session_id=? AND ts_ms=? AND uid=? AND box_gift_id=? LIMIT 1').get(s.sessionId, ev.ts_ms, ev.uid || 0, b.box_gift_id); } catch (_e) {}
        if (!_bbDupe) {
          const _bbArgs = [s.sessionId, ev.uid || 0, ev.uname || '', ev.ts_ms,
            b.box_gift_id, b.box_name || '', b.box_price || 0, b.cost_yuan || 0,
            b.revealed_gift || '', b.revealed_coin || 0, revealedYuan,
            profit, ev.extra, Number(b.total_num) || 1];
          try { st.insertBlindBox.run.apply(st.insertBlindBox, _bbArgs); }
          catch (_be) { _wrRetryPush('blind', _bbArgs); log('[失败补记] 盲盒写入失败入队: ' + _be.message); }
        }
        log(`[盲盒] ${ev.uname || ev.uid} 开${b.box_name || '盲盒'} → ${b.revealed_gift || '?'} | 盈亏 ${profit >= 0 ? '+' : ''}${profit.toFixed(2)}元`);
      }
    } catch (e) {}
  }
}

// ---------- 实时同接 ----------
const liveOnline = new Map();  // uid -> { online, watched, ts }
// WS LIVE/PREPARING 信号版本号：HTTP 状态轮询返回时校验，防止过期结果覆盖新信号
const liveSignalRev = new Map();   // uid -> number
function onLiveSignal(rec, cmd, data) {
  try {
    const uid = Number(rec.uid);
    if (!uid) return;
    liveSignalRev.set(uid, (liveSignalRev.get(uid) || 0) + 1);
    // WS 开下播提示：登记该房间，2 秒内用 HTTPS 立即确认一次（照千秋 ws_metric_sampling.status_priority + 优先轮询）
    wsStatusHint.set(uid, { value: cmd === 'LIVE' ? 1 : 0, at: Date.now() });
    wsConfirmQueue.add(uid);
  } catch (e) {}
}

const wsStatusHint = new Map();   // uid -> { value: 1|0, at }
const wsConfirmQueue = new Set();
const wsConfirmLast = new Map();
let _wsConfirmBusy = false;

// 确认在播后，把 WS LIVE 之后暂存在开播缓冲里的事件回填
function _flushOpenBuffer(uid) {
  const buf = openBuffer.get(uid);
  if (!buf || !buf.list.length) return;
  const rec = recorders.get(Number(uid));
  if (!rec) return;
  const list = buf.list.splice(0);
  openBuffer.delete(uid);
  log(`[${rec.channel.uname}] WS 确认在播，回填开播缓冲 ${list.length} 条`);
  for (const e of list) { e.__released = true; onEvent(rec, e); }
}

async function _wsConfirmTick() {
  if (_wsConfirmBusy || !wsConfirmQueue.size) return;
  const now = Date.now();
  const uids = [];
  for (const uid of wsConfirmQueue) {
    if (now - (wsConfirmLast.get(uid) || 0) < 3000) continue;   // 同一房间 3 秒内不重复确认
    uids.push(uid);
    if (uids.length >= 100) break;
  }
  if (!uids.length) return;
  _wsConfirmBusy = true;
  const revs = new Map();
  for (const uid of uids) { wsConfirmLast.set(uid, now); wsConfirmQueue.delete(uid); revs.set(uid, liveSignalRev.get(uid) || 0); }
  try {
    const map = await bili.batchStatus(uids);   // 一次批量（≤100 uid）
    const t = Date.now();
    for (const uid of uids) {
      if ((liveSignalRev.get(uid) || 0) !== revs.get(uid)) continue;   // 期间 WS 又有新信号 → 丢弃过期结果
      const ch = channelMap.get(uid);
      if (!ch) continue;
      const info = map[String(uid)];
      if (!info || info.live_status == null) continue;
      const stt = Number(info.live_status);
      if (![0, 1, 2].includes(stt)) continue;
      const isLive = stt === 1;
      const prev = lastSnap.get(uid) || {};
      lastSnap.set(uid, { ts: prev.ts || 0, living: isLive,
        liveTimeMs: (info.live_time > 0) ? info.live_time * 1000 : 0,
        title: info.title || prev.title || '', batchCheckedAt: t });
      try { db.prepare('UPDATE channel SET is_living=? WHERE uid=?').run(isLive ? 1 : 0, uid); } catch (e) {}
      _liveFlag.set(uid, { t, v: isLive });
      if (isLive) {
        try { _flushOpenBuffer(uid); } catch (e) {}
        try { resumeDurationIfPaused(uid, t); } catch (e) {}
      } else {
        const hint = wsStatusHint.get(uid);
        if (hint && hint.value === 0 && t - hint.at < 30000) {
          // WS PREPARING + HTTPS 确认下播 → 跳过「连续 3 次离线」(仍保留 60 秒宽限期防抖)
          const rs = roomState.get(uid) || { offCount: 0, liveCount: 0 };
          if (rs.offCount < 2) { rs.offCount = 2; roomState.set(uid, rs); }
        }
      }
      try { reconcileRoomStatus(ch, isLive, t); } catch (e) {}
    }
  } catch (e) {}
  _wsConfirmBusy = false;
}
setInterval(_wsConfirmTick, 2000);

function onOnline(rec, onlineCount, watched) {
  const uid = rec.uid;
  let o = liveOnline.get(uid);
  if (!o) { o = { online: 0, watched: 0, ts: 0 }; liveOnline.set(uid, o); }
  if (onlineCount != null) o.online = onlineCount;
  if (watched != null) o.watched = watched;
  o.ts = Date.now();
  // 同接时间积分（15s 有效窗口，见下方 concObserve）
  try { if (onlineCount != null) concObserve(Number(uid), Number(onlineCount), o.ts); } catch (e) {}

  // 每 60 秒落一次快照（标题沿用已有值，不要覆盖成空）
  // 重要：WS 连接下播后不断开（还要收礼物），所以不能无条件写 is_living=1
  // 必须查 channel.is_living（那是批量接口的最新状态）
  // 与批量轮询路径共用同一份节流表，否则两条路径互不知道，重复写入照旧
  const _lwWS = _lastSnapWrite.get(Number(uid)) || 0;
  if ((!o.lastWrite || Date.now() - o.lastWrite > 60000) && (Date.now() - _lwWS >= 25000)) {
    o.lastWrite = Date.now();
    _lastSnapWrite.set(Number(uid), Date.now());
    try {
      let isLive = 1;
      try {
        const ch = db.prepare('SELECT is_living FROM channel WHERE uid=?').get(uid);
        if (ch && ch.is_living === 0) {
          // 坑：批量接口会误报 0（抖动 / 风控 / 轮播切换），一旦记成 0，
          // 巡查看到「长时间无在播快照」就会把还在播的场次强制收尾。
          // 这里加一道交叉验证：只要最近 3 分钟还有 WS 事件进来，就仍算在播。
          const s2 = sessions.get(uid);
          const lastEvt = (s2 && liveOnline.get(uid) && liveOnline.get(uid).ts) || 0;
          const recent = lastEvt && (Date.now() - lastEvt < 3 * 60000);
          isLive = recent ? 1 : 0;
        }
      } catch {}
      st.insertSnapshotFull.run(uid, o.ts, o.online, isLive, o.online, o.watched, 0);
    } catch (e) {}
  }

  // avg_online / max_online 改用同接时间积分（60s 写一次）
  const s = sessions.get(Number(uid));
  if (s) {
    try { concWrite(Number(uid), s.sessionId, false); } catch (e) {}
  }
}

// ===== 同接时间积分（照 QianQiu v1.2.2 思路） =====
// 每次 ONLINE_RANK_COUNT 推来的值自该时刻起 15 秒内有效；按「人 × 毫秒」积分求平均。
// WS 超过 15 秒没推送 → 全局每秒最多一次 HTTP 兜底（queryContributionRank.data.count）
const CONC_VALID_MS = 15000;
const liveConc = new Map();   // uid -> { sessionId, value, observedMs, settledMs, area, coveredMs, samples, max, lastWrite }

function concForSession(uid, sid, startMs) {
  let c = liveConc.get(uid);
  if (!c || c.sessionId !== sid) {
    const base = startMs || Date.now();
    c = { sessionId: sid, value: null, observedMs: base, settledMs: base, area: 0, coveredMs: 0, samples: 0, max: 0, lastWrite: 0 };
    // 重启恢复：live_session 里存的同接积分检查点（area / covered / until）
    try {
      const row = db.prepare('SELECT conc_area_ms, conc_covered_ms, conc_observed_ms, max_online FROM live_session WHERE session_id=?').get(sid);
      if (row && Number(row.conc_covered_ms) > 0) {
        c.area = Number(row.conc_area_ms) || 0;
        c.coveredMs = Number(row.conc_covered_ms) || 0;
        c.observedMs = Number(row.conc_observed_ms) || base;
        c.settledMs = c.observedMs;
        c.max = Number(row.max_online) || 0;
      }
    } catch (e) {}
    liveConc.set(uid, c);
  }
  return c;
}
function concSettleTo(c, at) {
  if (c.value == null) return;
  const end = Math.max(c.settledMs, Math.min(at, c.observedMs + CONC_VALID_MS));
  const dt = Math.max(0, end - c.settledMs);
  if (dt > 0) { c.area += c.value * dt; c.coveredMs += dt; c.settledMs = end; }
}
function concObserve(uid, count, at) {
  const s = sessions.get(Number(uid));
  if (!s) return;
  const c = concForSession(Number(uid), s.sessionId, s.startMs);
  concSettleTo(c, at);
  c.value = count;
  c.observedMs = at;
  c.settledMs = at;
  c.samples++;
  if (count > c.max) c.max = count;
}
function concSnapshot(uid, at) {
  const c = liveConc.get(Number(uid));
  if (!c || c.value == null) return null;
  const until = Math.min(at, c.observedMs + CONC_VALID_MS);
  const tail = Math.max(0, until - c.settledMs);
  const covered = c.coveredMs + tail;
  const area = c.area + c.value * tail;
  return { avg: covered > 0 ? area / covered : 0, max: c.max, covered, area, until };
}
function saveOnlineCurve(uid, sid, startMs, endMs) {
  // 同接曲线（每分钟在线均值）存进 dm_session_stat.online_curve —— 供场次详情 / 完整报告读取，不用再扫 snapshot
  try {
    const snaps = db.prepare('SELECT ts_ms, online_count FROM snapshot WHERE uid=? AND ts_ms>=? AND ts_ms<=? ORDER BY ts_ms').all(uid, startMs, endMs);
    if (!snaps.length) return;
    const nMin = Math.max(1, Math.ceil((endMs - startMs) / 60000));
    const sum = new Array(nMin).fill(0), cnt = new Array(nMin).fill(0);
    for (const sn of snaps) {
      if (!(sn.online_count > 0)) continue;
      const i = Math.min(nMin - 1, Math.max(0, Math.floor((sn.ts_ms - startMs) / 60000)));
      sum[i] += sn.online_count; cnt[i]++;
    }
    const v = new Array(nMin);
    for (let i = 0; i < nMin; i++) v[i] = cnt[i] ? Math.round(sum[i] / cnt[i]) : 0;
    db.prepare('UPDATE dm_session_stat SET online_curve=? WHERE skey=(SELECT skey FROM session_map WHERE session_id=?)')
      .run(JSON.stringify({ s: startMs, n: nMin, v: v }), sid);
  } catch (e) {}
}

function concWrite(uid, sid, force) {
  const c = liveConc.get(Number(uid));
  if (!c || c.sessionId !== sid) return;
  const now = Date.now();
  if (!force && now - c.lastWrite < 60000) return;
  c.lastWrite = now;
  const sn = concSnapshot(uid, now);
  if (!sn || !sn.covered) return;
  try {
    db.prepare('UPDATE live_session SET avg_online=?, max_online=?, conc_area_ms=?, conc_covered_ms=?, conc_observed_ms=? WHERE session_id=?')
      .run(Math.round(sn.avg), sn.max, Math.round(sn.area), Math.round(sn.covered), sn.until, sid);
  } catch (e) {}
}
let _concFbBusy = false;
const _concFbLastTry = new Map();
setInterval(async () => {
  if (_concFbBusy) return;
  const now = Date.now();
  for (const [uidRaw, s] of sessions) {
    const uid = Number(uidRaw);
    const c = concForSession(uid, s.sessionId, s.startMs);
    if (now - c.observedMs < CONC_VALID_MS) continue;
    if (now - (_concFbLastTry.get(uid) || 0) < CONC_VALID_MS) continue;
    let roomId = 0;
    try { const r = db.prepare('SELECT room_id FROM channel WHERE uid=?').get(uid); roomId = r && r.room_id; } catch (e) {}
    if (!roomId) continue;
    _concFbBusy = true;
    _concFbLastTry.set(uid, now);
    try {
      const cnt = await bili.contributionCount(uid, roomId);
      if (cnt != null) {
        const cur = sessions.get(uid);
        if (cur && cur.sessionId === c.sessionId) concObserve(uid, cnt, Date.now());
      }
    } catch (e) {}
    _concFbBusy = false;
    break;
  }
}, 1000);

function flush(uid) {
  let rows = buffers.get(uid);
  if (!rows || !rows.length) return;
  buffers.set(uid, []);
  try {
    // 提交前筛选也按场次；事务提交仍负责最终去重。
    const seen = new Set();
    let exists;
    rows = rows.filter(r => {
      if (!r.msg_id) return true;
      const mid = String(r.msg_id);
      const key = JSON.stringify([r.session_id, mid]);
      if (seen.has(key)) return false;
      seen.add(key);
      try {
        exists ||= db.prepare(`SELECT 1 FROM session_map s JOIN dm_hot h ON h.skey=s.skey
          WHERE s.session_id=?1 AND h.msg_id=?2
          UNION ALL SELECT 1 FROM session_map s JOIN dm_archived_msg_id a ON a.skey=s.skey
          WHERE s.session_id=?1 AND a.msg_id=?2 LIMIT 1`);
        return !exists.get(r.session_id, mid);
      } catch (e) {
        return true; // 批次事务仍会验重。
      }
    });
    if (!rows.length) return;
    let persisted;
    try { persisted = dbMod.persistHotBatch(rows); } catch (e) {
      buffers.set(uid, rows.concat(buffers.get(uid) || []));
      throw e;
    }
    if (persisted?.failed) {
      try { dbMod.recoverHotBatches(); } catch (e) { log('[恢复] 持久批次待补入队: ' + e.message); }
    }
  } catch (e) { sqliteMetrics.counters.flushErrors++; log('flush err', e.message); }
}

const sqliteMetrics = require('../lib/sqlite-metrics');
const offlineRetry = [];
function enqueueOffline(row) {
  offlineRetry.push(row);
  drainOffline();
}
function drainOffline() {
  if (!offlineRetry.length) return;
  let result;
  try { result = dbMod.persistOfflineBatch(offlineRetry); }
  catch (e) { sqliteMetrics.counters.flushErrors++; log("[下播流水] 待写重试: " + e.message); return; }
  offlineRetry.length = 0;
  if (result.failed) {
    try { dbMod.recoverHotBatches(); } catch (e) { log("[下播流水] 重载失败: " + e.message); }
  }
}
setInterval(drainOffline, FLUSH_MS).unref();
let stopMaintenance;
let shuttingDown = false;
setInterval(() => { for (const uid of buffers.keys()) flush(uid); }, FIRST_PERSIST_MS);

// ---------- 快照 ----------
const lastSnap = new Map();
const channels = (cfg.channels || []).map(c => ({ ...c }));

// ===== 下播快照 =====
// 检测到下播时立即异步采集（不等整点），宽限结束落库；复播则丢弃
// 字段独立：某接口失败只留空，不影响其它字段
const endSnapshotCache = new Map();   // uid -> { ms, g1,g2,g3,total, fans, followers }

async function collectEndSnapshot(ch, sessionId) {
  const uid = Number(ch.uid);
  const snap = { ms: Date.now(), g1: null, g2: null, g3: null, total: null, fans: null, followers: null };
  try {
    // 舰队分级（翻页，较慢）
    const g = await bili.guardInfo(ch.room_id, uid, { levels: true, maxPages: 60 });
    if (g) {
      snap.g1 = g.g1; snap.g2 = g.g2; snap.g3 = g.g3;
      snap.total = g.total;
      snap.capped = g.capped;
    }
  } catch (e) { log(`[下播快照] ${ch.uname} 舰队采集失败: ${e.message}`); }

  try {
    const rel = await bili.relationStat(uid);
    if (rel) snap.followers = rel.follower || null;
  } catch (e) {}

  // 粉丝团人数：从 snapshot 表拿最近一次采到的 online 之外的信息没有；
  // ch.lastFans 是周期采到的粉丝数，作为兜底
  // 粉丝数兜底顺序：fans_snapshot 最新 > ch.lastFans
  if (snap.fans === null) {
    try { const fs2 = st.latestFans.get(uid, snap.ms); if (fs2 && fs2.fans != null) snap.fans = fs2.fans; } catch (e) {}
  }
  if (snap.fans === null && ch.lastFans) snap.fans = ch.lastFans;

  endSnapshotCache.set(uid, snap);
  log(`[下播快照] ${ch.uname} 舰队总${snap.total ?? '-'} 关注${snap.followers ?? '-'}（${new Date(snap.ms).toLocaleTimeString('zh-CN')}）`);

  // 若场次已结束（宽限期已过），直接落库；否则等宽限结束时写
  if (sessionId) {
    writeEndSnapshot(uid, sessionId);
  }
}

function writeEndSnapshot(uid, sessionId) {
  const es = endSnapshotCache.get(uid);
  if (!es) return false;
  try {
    st.setEndSnapshot.run(
      es.g1 ?? null, es.g2 ?? null, es.g3 ?? null, es.total ?? null,
      es.fans ?? null, es.followers ?? null, es.ms, sessionId);
    return true;
  } catch (e) { log('[下播快照] 写入失败: ' + e.message); return false; }
}

function dropEndSnapshot(uid) { endSnapshotCache.delete(uid); }

// 定期清理超过 10 分钟的缓存，防止内存泄漏
setInterval(() => {
  const cut = Date.now() - 600000;
  for (const [uid, es] of endSnapshotCache) {
    if (es.ms < cut) endSnapshotCache.delete(uid);
  }
}, 600000).unref?.();

// 房间状态收敛：必须「连续 2 次」才认，避免 B站 状态抖动
// 背景： 某主播下播后，批量接口在 live=1/0 之间抖动。
// 旧逻辑一旦看到 live=1 就 grace.delete()，导致宽限期被无限重置，场次永远结束不了。
const roomState = new Map();   // uid -> { offCount, liveCount }

function reconcileRoomStatus(ch, isLive, now) {
  const uid = Number(ch.uid);
  const rec = recorders.get(uid);
  const rs = roomState.get(uid) || { offCount: 0, liveCount: 0 };

  if (isLive) {
    rs.offCount = 0;
    rs.liveCount++;
    rs.lastLiveMs = now;          // 最后一次确认在线的时刻，用于精确算结束时间
    roomState.set(uid, rs);
    // 连续 2 次在线才认为真的开播，才清宽限
    if (rs.liveCount >= 2) {
      if (grace.delete(uid)) { log(`[${ch.uname}] 状态恢复在线，取消宽限`); dropEndSnapshot(uid); }
      try { resumeDurationIfPaused(uid, now); } catch (e) {}
      if (rec && rec.stopped) { rec.stopped = false; rec.start(); }
    }
    // 关键修复：B站在播但库里没有 live 场次（场次被误判结束后录制器停了，
    // 没有事件进来就永远建不了新场）→ 立刻拉起录制器，让事件流重新触发建场
    try {
      const hasLive = db.prepare("SELECT 1 x FROM live_session WHERE uid=? AND status='live' AND session_id NOT LIKE 'off-%' LIMIT 1").get(uid);
      if (!hasLive) {
        sessions.delete(uid);
        // B站说在播但库里没场次 → 直接建，不等 WS 事件（事件可能一直不来）
        const realStart = (lastSnap.get(uid) || {}).liveTimeMs || Date.now();
        const sid = `${uid}-${Date.now()}`;
        // 同 uid+start 已有场次：live 的直接沿用；ended 的**复活**它
        // 否则会出现「同一开播时间两条记录」的重复（曾遇到过十几组）
        const anyDup = db.prepare('SELECT session_id, status FROM live_session WHERE uid=? AND start_ms=? LIMIT 1').get(uid, realStart);
        if (anyDup && anyDup.status !== 'live') {
          try {
            db.prepare("UPDATE live_session SET status='live', end_ms=NULL, duration_min=NULL WHERE session_id=?").run(anyDup.session_id);
            sessions.set(uid, { sessionId: anyDup.session_id, startMs: realStart });
            log(`[${ch.uname}] 复用已结束的同开场次 ${anyDup.session_id}`);
            return;
          } catch (e) {}
        }
        const dup2 = db.prepare("SELECT session_id FROM live_session WHERE uid=? AND start_ms=? AND status='live' LIMIT 1").get(uid, realStart);
        if (!dup2) {
          try {
            var _sf2 = st.latestFans.get(uid, realStart);
    var _sg2 = st.latestGuard.get(uid, realStart);
    st.createSession.run(sid, uid, ch.room_id || 0, ch.uname || '', '', realStart,
      _sf2 ? _sf2.fans : null, (_sg2 && _sg2.total != null) ? _sg2.total : (_sf2 ? _sf2.guard_total : null), _sf2 ? _sf2.ts_ms : null);
            sessions.set(uid, { sessionId: sid, startMs: realStart });
            log(`[${ch.uname}] 在播但无场次，直接建场 ${sid}（开播 ${new Date(realStart).toLocaleString('zh-CN')}）`);
          } catch (e) { log(`[${ch.uname}] 建场失败: ${e.message}`); }
        } else {
          sessions.set(uid, { sessionId: dup2.session_id, startMs: realStart });
        }
        if (rec && rec.stopped) { rec.stopped = false; rec.start(); }
      }
    } catch (e) {}
    return;
  }

  rs.liveCount = 0;
  rs.offCount++;
  roomState.set(uid, rs);

  // 连续 3 次离线才判定（间隔 1 分钟 = 3 分钟窗口）
  // 单次/两次离线可能只是批量接口抖动或短断流
  if (rs.offCount < 3) return;

  // 没有正在进行的场次 → 纯未开播状态，不做宽限/快照
  // 否则会每 4 分钟循环一次（进宽限→无场次可结束→清空→重新计数），刷屏且浪费请求
  const openRows = db.prepare("SELECT session_id FROM live_session WHERE uid=? AND status='live'").all(uid);
  if (!openRows.length) {
    if (grace.delete(uid)) dropEndSnapshot(uid);
    roomState.delete(uid);
    return;
  }

  let pending = grace.get(uid);
  if (!pending) {
    pending = { since: now };
    grace.set(uid, pending);
    log(`[${ch.uname}] 连续确认离线，进入 ${GRACE_MS/1000} 秒宽限期`);
    // 立即异步采下播快照（不等整点，复播则丢弃）
    collectEndSnapshot(ch, openRows[0].sessionId);
    // 宽限期一到立即收尾，不再等下一次批量轮询（原来最多多等 1~2 分钟导致下播总结延迟）
    setTimeout(() => {
      try {
        if (grace.get(uid) !== pending) return;   // 已复播或宽限被取消
        const _open2 = db.prepare("SELECT session_id FROM live_session WHERE uid=? AND status='live'").get(uid);
        if (!_open2) { grace.delete(uid); return; }
        log(`[${ch.uname}] 宽限期结束，立即收尾`);
        endOpenSession(ch, rs.lastLiveMs || Date.now(), '批量接口确认下播（宽限期到）');
      } catch (e) {}
    }, GRACE_MS + 500);
  }
  if (now - pending.since < GRACE_MS) return;

  // 宽限期过，正式结束场次
  // 注意：不再断开 WS —— 下播期间的礼物/舰长/SC 照样要收
  endOpenSession(ch, rs.lastLiveMs || now, '批量接口确认下播');
}

// ===== 兜底：基于快照时间戳强制收尾 =====
// 背景：B站批量接口会在 live=1/0 之间抖动（抽查时同一房间 6 次里有 2 次缺失、
// 某主播甚至 12 分钟内在播/下播反复跳），单靠「连续 N 次离线」判定不可靠。
// 这里每 2 分钟扫一遍：channel.is_living=0 且 最近 8 分钟没有 is_living=1 的快照
// → 直接结束场次，不再依赖状态机计数。
// ===== 未知 cmd 转储（抓红包事件用）=====
// 现有解析器只认已知 cmd，红包类事件的 cmd 名未知会被静默丢弃。
// 这里把「白名单房间」的全部未知 cmd 原样落盘，供离线分析。
// 启用方式：环境变量 DUMP_UNKNOWN_CMDS=1，白名单见 DUMP_ROOMS（room_id）。
// 默认开启：范围由 config/dump-rooms.json 的白名单控制，
// 不用再设环境变量（原来需要 DUMP_UNKNOWN_CMDS=1，容易忘记）。
// 想彻底关掉：设 DUMP_UNKNOWN_CMDS=0。
const DUMP_ON = process.env.DUMP_UNKNOWN_CMDS !== '0';
// 白名单改成运行时读配置文件，改名单不用重启录制器。
// 配置：config/dump-rooms.json  {"rooms":[12345678,...]}  或  {"all":true}
let _dumpCfg = { rooms: new Set(), all: false, mtime: 0 };
function _loadDumpCfg() {
  const f = path.join(__dirname, '..', 'config', 'dump-rooms.json');
  try {
    const st = fs.statSync(f);
    if (st.mtimeMs === _dumpCfg.mtime) return _dumpCfg;
    const j = JSON.parse(fs.readFileSync(f, 'utf8'));
    _dumpCfg = { rooms: new Set((j.rooms || []).map(Number).filter(Boolean)), all: !!j.all, mtime: st.mtimeMs };
    log('[转储] 配置已加载 rooms=' + _dumpCfg.rooms.size + ' all=' + _dumpCfg.all);
  } catch (e) {}
  return _dumpCfg;
}
const DUMP_ROOMS = { has: (r) => { const c = _loadDumpCfg(); return c.all || c.rooms.has(Number(r)); } };
const DUMP_KNOWN = new Set([
  'DANMU_MSG','SEND_GIFT','COMBO_SEND','GUARD_BUY','SUPER_CHAT_MESSAGE',
  'SUPER_CHAT_MESSAGE_JPN','SUPER_CHAT_MESSAGE_DELETE','INTERACT_WORD','INTERACT_WORD_V2',
  'ONLINE_RANK_COUNT','ONLINE_RANK_V2','ONLINE_RANK_TOP3','WATCHED_CHANGE',
  'ROOM_REAL_TIME_MESSAGE_UPDATE','STOP_LIVE_ROOM_LIST','LIVE','PREPARING',
  'ENTRY_EFFECT','ENTRY_EFFECT_MUST_RECEIVE','USER_TOAST_MSG','USER_TOAST_MSG_V2',
  'NOTICE_MSG','ROOM_CHANGE','ROOM_BLOCK_MSG','ROOM_SILENT_ON','ROOM_SILENT_OFF',
  'ANCHOR_LOT_START','ANCHOR_LOT_END','ANCHOR_LOT_AWARD','ANCHOR_LOT_CHECKSTATUS',
  'POPULARITY_RED_POCKET_START','POPULARITY_RED_POCKET_NEW','POPULARITY_RED_POCKET_V2_NEW',
  'POPULARITY_RED_POCKET_WINNER_LIST','POPULARITY_RED_POCKET_V2_WINNER_LIST',
  'POPULARITY_RED_POCKET_LOTTERY_END','POPULARITY_RED_POCKET_END',
  'COMMON_NOTICE_DANMAKU','LIKE_INFO_V3_CLICK','LIKE_INFO_V3_UPDATE',
  'DM_INTERACTION','RANK_CHANGED','RANK_REM','VOICE_JOIN_ROOM_COUNT_INFO',
  'WARNING','CUT_OFF','ROOM_LOCK',
]);
function dumpUnknown(cmd, data, roomId) {
  if (!DUMP_ON) return;
  if (!DUMP_ROOMS.has(Number(roomId))) return;
  if (DUMP_KNOWN.has(cmd)) return;
  try {
    const line = JSON.stringify({ t: Date.now(), room: Number(roomId), cmd, data }) + String.fromCharCode(10);
    fs.appendFileSync(path.join(__dirname, '..', 'logs', 'unknown-cmd.jsonl'), line);
  } catch (e) {}
}

// 把转储函数挂到全局，供 parser.js 的钩子调用
global.__dumpUnknown = dumpUnknown;
function endOpenSession(ch, endMs, reason) {
  const uid = Number(ch.uid);
  flush(uid);
  if (buffers.get(uid)?.length) { log('[归档] 待写日志未落盘，延后收尾 uid=' + uid); return 0; }
  const rows = db.prepare("SELECT session_id, start_ms FROM live_session WHERE uid=? AND status='live'").all(uid);
  if (!rows.length) { sessions.delete(uid); grace.delete(uid); roomState.delete(uid); return 0; }
  const endAt = endMs || Date.now();
  for (const row of rows) {
    // 刚建的场次不许结束。
    // B站 批量接口的 live_status 在开播瞬间会抖（抽查时同一房间 6 次里有 2 次缺失），
    // 兜底逻辑会把只建了十几秒的场次直接 ended，接着下一个 WS 事件
    // 又建一条新场次 → 一个真实直播变成两条场次。
    if (Date.now() - row.start_ms < 180000) {
      log(`[${ch.uname}] 场次刚建 ${Math.round((Date.now()-row.start_ms)/1000)} 秒，跳过下播判定（防抖动）`);
      continue;
    }
    let lastEvt = 0;
    try { lastEvt = db.prepare('SELECT MAX(ts_ms) m FROM danmaku WHERE session_id=?').get(row.session_id).m || 0; } catch (e) {}
    const cand = Math.max(row.start_ms, lastEvt, endAt);
    // 原来 Math.min(cand, endAt) 在 endAt < start_ms 时会得到负数。
    // 成因：同一主播有重复的 live 行（重启/对账时建了两条），
    //       后建那条的 start_ms 晚于 lastLiveMs，就会被算成负时长。
    // 兜底：结束时间至少是开播后 1 分钟；若 endAt 明显早于开播，说明这条是脏数据，用当前时间收尾。
    let end = Math.min(cand, endAt);
    if (end < row.start_ms) {
      end = (endAt < row.start_ms) ? Math.max(Date.now(), row.start_ms + 60000) : row.start_ms + 60000;
    }
    if (end <= row.start_ms) end = row.start_ms + 60000;
    // 场次结束 → 用同接时间积分结果写 avg_online / max_online
    try { concWrite(uid, row.session_id, true); } catch (e) {}
    try { finalizeDurationAtEnd(row.session_id, end); } catch (e) {}
    st.endSession.run(end, Math.round((end - row.start_ms) / 60000), row.session_id);
    // 紧凑存储：把本场热区压缩归档进 dm_blob，并算精确统计
    try {
      const ar = dbMod.archiveOnEnd(row.session_id);
      if (ar && !ar.skipped) log(`[${ch.uname}] 已归档 ${ar.blocks} 块 ${(ar.bytes/1024/1024).toFixed(2)}MB (${ar.ms}ms)`);
      // 归档后异步预热：本地 GET 一次 session-full 把落盘缓存填好（fire-and-forget，不等结果、不重试）
      if (ar && !ar.skipped) { try { const _h = require('http'); const _prq = _h.get('http://127.0.0.1:' + (process.env.PORT || 8788) + '/api/report/session-full?sid=' + encodeURIComponent(row.session_id), (rs) => { rs.resume(); }); _prq.on('error', () => {}); _prq.setTimeout(30000, () => { try { _prq.destroy(); } catch (e) {} }); } catch (e) {} }
    } catch (e) { log(`[归档] ${row.session_id} 失败: ${e.message}`); }
    // 同接曲线存进 dm_session_stat.online_curve（每分钟均值），供场次详情/完整报告用
    try { saveOnlineCurve(row.uid, row.session_id, row.start_ms, end); } catch (e) {}

    if (writeEndSnapshot(uid, row.session_id)) {
      log(`[${ch.uname}] 下播快照已写入 场次 ${row.session_id}`);
    }
    log(`[${ch.uname}] 场次结束（${reason}）时长 ${Math.round((end - row.start_ms)/60000)} 分钟`);
  }
  setTimeout(() => { try { collectGuardLevels(ch); } catch (e) {} }, 30000);
  sessions.delete(uid);
  grace.delete(uid);
  roomState.delete(uid);
  dropEndSnapshot(uid);
  return rows.length;
}

// ===== 巡查兜底：不依赖状态机，直接看「多久没有在播快照」 =====
// 背景：B站批量接口会在 live=1/0 之间抖动（见过某主播 12 分钟内反复跳），
// 单靠「连续 N 次离线」判定不可靠。这里每 2 分钟扫一遍，
// channel.is_living=0 且 最近 8 分钟没有 is_living=1 快照 → 强制收尾。
const STALE_OFF_MS = 5 * 60000;   // 5 分钟无在播快照就收尾（B站下播后 WS 不断开，最长延迟就是这个）
// snapshot.is_living 和 channel.is_living 是两个独立来源：
// 遇到过某主播已下播（channel.is_living=0），但 snapshot 仍每分钟写 is_living=1，
// 导致上面「5 分钟无在播快照」永远不成立，场次一直挂着。
// 这里额外记录「channel 明确下播」的起始时刻，持续 OFF_CONFIRM_MS 就直接收尾。
const OFF_CONFIRM_MS = 3 * 60000;
const _offSince = new Map();   // uid -> ts（channel.is_living=0 的起始时刻）
// 冷启动/热加载宽限 + 巡查强制收尾必须先有新鲜的权威状态读取。
// 缺失/无效 API 响应时保留旧连接和场次，不能把历史快照缺失误判为下播。
const PATROL_GRACE_MS = 10 * 60 * 1000;
const _patrolFirstSeen = new Map();
const AUTHORITY_FRESH_MS = 3 * 60 * 1000;
setInterval(() => {
  try {
    const open = db.prepare("SELECT l.session_id, l.uid, l.start_ms, c.uname FROM live_session l " +
      "JOIN channel c ON c.uid=l.uid WHERE l.status='live' AND COALESCE(l.end_ms,0)=0").all();
    if (!open.length) return;
    const now = Date.now();
    for (const r of open) {
      const _ruid = Number(r.uid);
      if (!_patrolFirstSeen.has(_ruid)) { _patrolFirstSeen.set(_ruid, now); continue; }
      if (now - _patrolFirstSeen.get(_ruid) < PATROL_GRACE_MS) continue;
      const _authSnap = lastSnap.get(_ruid) || {};
      if (!statusAuthority.hasFreshAuthority(_authSnap, now, AUTHORITY_FRESH_MS)) {
        _offSince.delete(_ruid);
        continue;
      }
      const ch2 = channelMap.get(Number(r.uid)) || { uid: r.uid, uname: r.uname };
      const lastLive = db.prepare("SELECT MAX(ts_ms) m FROM snapshot WHERE uid=? AND is_living=1").get(r.uid);
      const age = (lastLive && lastLive.m) ? (now - lastLive.m) : Infinity;

      // channel 表是 B站 批量接口的权威状态
      let chOff = false;
      try {
        const cr = db.prepare('SELECT is_living FROM channel WHERE uid=?').get(r.uid);
        chOff = !!(cr && Number(cr.is_living) === 0);
      } catch (e) {}
      if (chOff) {
        if (!_offSince.has(Number(r.uid))) _offSince.set(Number(r.uid), now);
      } else {
        _offSince.delete(Number(r.uid));
      }
      const offAge = chOff ? (now - (_offSince.get(Number(r.uid)) || now)) : 0;

      if (age > STALE_OFF_MS) {
        log(`[${r.uname}] 巡查：${Math.round(age/60000)} 分钟无在播快照，强制收尾`);
        endOpenSession(ch2, (lastLive && lastLive.m) ? lastLive.m : now, '巡查兜底');
      } else if (chOff && offAge > OFF_CONFIRM_MS) {
        log(`[${r.uname}] 巡查：channel 已下播 ${Math.round(offAge/60000)} 分钟，强制收尾`);
        _offSince.delete(Number(r.uid));
        endOpenSession(ch2, now, 'channel 确认下播');
      }
    }
  } catch (e) { log('[巡查] 失败: ' + e.message); }
}, 60000).unref?.();

// 分级采集舰队（贵：要翻页），只在「下播时」和「每天 00:30」跑
async function collectGuardLevels(ch) {
  try {
    // maxPages 60：大主播最多 2200+ 人 = 220 页，60 页能覆盖 600 人
    // 但要算准分级必须翻完；示例主播一般 10 页、2 页就够
    // 用 60 兜底，超出会标 capped（数字偏小，不会错）
    const g = await bili.guardInfo(ch.room_id, ch.uid, { levels: true, maxPages: 60 });
    if (!g) return;
    ch.lastGuard = g.total;
    ch.guard1 = g.g1 || 0;
    ch.guard2 = g.g2 || 0;
    ch.guard3 = g.g3 || 0;
    st.insertGuardSnap.run(ch.uid, Date.now(), ch.guard1, ch.guard2, ch.guard3, ch.lastGuard);
    // 同一份数据里把名单也存下来（不多一次请求）
    // 按天快照，回放历史场次时能取到「那一天的名册」
    let _mn = 0;
    try {
      if (g.members && g.members.length) _mn = dbMod.saveGuardMembers(db, ch.uid, g.members);
    } catch (e) { log('[舰队] 名单写入失败 ' + ch.uname + ': ' + e.message); }
    log(`[舰队] ${ch.uname} 总督${g.g1} 提督${g.g2} 舰长${g.g3} 总${g.total}（翻${g.pages}页${g.capped?' ⚠️未翻完，数字偏小':''}，名单${_mn}人）`);
  } catch (e) {}
}

// 每天 00:30 全量采一次分级舰队
function scheduleDailyGuardLevels() {
  const tick = () => {
    const now = new Date();
    const next = new Date(now);
    next.setHours(0, 30, 0, 0);
    if (next <= now) next.setDate(next.getDate() + 1);
    const wait = next - now;
    setTimeout(async () => {
      log('[舰队] 开始每日 00:30 分级采集');
      for (const ch of channels) {
        await collectGuardLevels(ch);
        await new Promise(r => setTimeout(r, 600));
      }
      log('[舰队] 每日分级采集完成');
      tick();
    }, wait);
    log(`[舰队] 下次分级采集: ${next.toLocaleString('zh-CN')}`);
  };
  tick();
}

async function snapshotExtras(ch) {
  try {
    const rel = await bili.relationStat(ch.uid);
    if (rel) ch.lastFans = rel.follower;
    const g = await bili.guardInfo(ch.room_id, ch.uid);
    if (g) {
      // 只有总数可靠（分级接口从 rank4 起返回，倒推会错）
      ch.lastGuard = g.total;
    }
    // 必须用本地日期，toISOString 是 UTC，凌晨 0-8 点会算成昨天
    const nowD = new Date();
    const d = nowD.getFullYear() + '-' + String(nowD.getMonth() + 1).padStart(2, '0') + '-' + String(nowD.getDate()).padStart(2, '0');
    // 当日付费人数 / 新增舰长：按该主播的场次统计（不能跨主播混算）
    let payToday = 0, newGuard = 0;
    try {
      const dayStart = new Date(d + 'T00:00:00').getTime();
      const r1 = db.prepare(`SELECT COUNT(DISTINCT d.uid) n FROM danmaku d
        JOIN live_session l ON l.session_id=d.session_id
        WHERE l.uid=? AND d.uid>0 AND d.type IN (2,3,4) AND d.ts_ms>=?`).get(ch.uid, dayStart);
      payToday = r1 ? r1.n : 0;
      const r2 = db.prepare(`SELECT COUNT(*) n FROM danmaku d
        JOIN live_session l ON l.session_id=d.session_id
        WHERE l.uid=? AND d.type=3 AND d.ts_ms>=?`).get(ch.uid, dayStart);
      newGuard = r2 ? r2.n : 0;
    } catch (e) {}
    // 小时级舰长快照：用于「下播流水对账」（fans_daily 是日级会覆盖，看不出日内变化）
    try {
      // g1/g2/g3 用 -1 表示「本次未采分级」，避免覆盖下播时采到的分级值
      st.insertGuardSnap.run(ch.uid, Date.now(), -1, -1, -1, ch.lastGuard || 0);
    } catch (e) {}

    // 舰队分级：ch.guard1/2/3 只在「下播时」和「每天 00:30」才采到，
    // 平时是 undefined。如果这时写 0 会把真实值覆盖掉（曾经导致粉丝日报全是 0）。
    // 处理：本次有值就用新的，没值就沿用库里已有的。
    let _g1 = Number(ch.guard1), _g2 = Number(ch.guard2), _g3 = Number(ch.guard3);
    const _hasLv = Number.isFinite(_g1) && Number.isFinite(_g2) && Number.isFinite(_g3);
    if (!_hasLv) {
      try {
        const prev = db.prepare('SELECT guard_1, guard_2, guard_3 FROM fans_daily WHERE uid=? AND date=?').get(ch.uid, d);
        if (prev && (prev.guard_3 > 0 || prev.guard_2 > 0 || prev.guard_1 > 0)) {
          _g1 = prev.guard_1 || 0; _g2 = prev.guard_2 || 0; _g3 = prev.guard_3 || 0;
        } else {
          // 当天还没记录：从最近一次真实快照兜底
          const snap = db.prepare('SELECT g1, g2, g3 FROM guard_snapshot WHERE uid=? AND g3>0 ORDER BY ts_ms DESC LIMIT 1').get(ch.uid);
          if (snap) { _g1 = snap.g1||0; _g2 = snap.g2||0; _g3 = snap.g3||0; }
          else { _g1 = 0; _g2 = 0; _g3 = 0; }
        }
      } catch (e) { _g1 = 0; _g2 = 0; _g3 = 0; }
    }
    st.upsertFans.run(ch.uid, d, ch.lastFans || 0, _g1 || 0, _g2 || 0, _g3 || 0, payToday, newGuard);

    // 高频快照：供「粉丝监控」页看日内涨粉曲线
    // 只在粉丝数有效时写，避免脏值
    if (ch.lastFans > 0) {
      try { st.insFansSnap.run(ch.uid, Date.now(), ch.lastFans, ch.lastGuard || 0); } catch (e) {}
    }
    log(`[粉丝] ${ch.uname} 粉丝${ch.lastFans} 舰长总数${ch.lastGuard||0} 当日付费${payToday} 新增舰长${newGuard}`);
  } catch (e) { log(`[粉丝] ${ch.uname} 采集失败: ${e.message}`); }
}

// 快照循环：两阶段
//  阶段1  批量查开播状态（不占账号、77ms 查 20 个）
//  阶段2  只对在播房间做详细快照（粉丝/舰队/标题/同接）
let snapshotRunning = false;

async function snapshotLoop() {
  if (snapshotRunning) return;
  snapshotRunning = true;
  let liveNow = [];   // 必须提到函数作用域：原来在 try 里用 const 声明，
                      // 到下面的 setTimeout 时是 undefined，导致永远走空闲间隔（30 分钟）
  try {
    // ===== 阶段1：批量查开播状态（匿名，30 秒一轮）=====
    const uids = channels.map(c => Number(c.uid));
    let batchMap = {};
    // 发起 HTTP 前记录每个房间的 WS 信号版本（返回后对比，变了就丢弃过期结果）
    const _revBefore = new Map();
    for (const ch of channels) _revBefore.set(Number(ch.uid), liveSignalRev.get(Number(ch.uid)) || 0);
    try {
      batchMap = await bili.batchStatus(uids);
    } catch (e) { log('[批量状态] 失败:', e.message); }

    // 状态轮询分级兜底（照千秋 live_status_polling.py）：
    //   主：get_status_info_by_uids（上面已调）→ 无效房间第 2 级 getRoomBaseInfo（按 room_id 批量）
    //   → 仍无效：第 3 级 get_info 逐房（1 秒一个，每轮最多 10 间）
    //   恢复后主接口结果自动覆盖下级；迟到保护走下面现有的 revision 校验
    const statusMap = { ...batchMap };
    const _normFallback = (x) => {
      if (!x) return x;
      const lt = typeof x.live_time === 'string' ? bili.parseLiveTime(x.live_time) : (Number(x.live_time) || 0) * 1000;
      return { ...x, live_time: lt > 0 ? Math.floor(lt / 1000) : 0 };
    };
    const _validStatus = (info, ch) => statusAuthority.isValidRoomStatus(info, ch);
    const _bad = channels.filter(ch => !_validStatus(statusMap[String(ch.uid)], ch));
    if (_bad.length) {
      try {
        const rids = _bad.map(ch => ch.room_id).filter(Boolean);
        const base = await bili.batchRoomBase(rids);
        for (const ch of _bad) {
          const x = base[String(ch.room_id)];
          if (x && _validStatus(x, ch)) statusMap[String(ch.uid)] = _normFallback(x);
        }
      } catch (e) {}
      const _still = _bad.filter(ch => !_validStatus(statusMap[String(ch.uid)], ch));
      // 逐房兜底：1 秒一间，每轮最多 10 间；房间多时轮转起点（避免总查前 10 间）
      const _rot = (snapshotLoop._rot || 0) % Math.max(1, _still.length);
      const _pick = _still.length > 10 ? Array.from({ length: 10 }, (_, i) => _still[(_rot + i) % _still.length]) : _still;
      snapshotLoop._rot = (_rot + 10) % Math.max(1, _still.length);
      for (const ch of _pick) {
        try {
          const x = await bili.roomInfo(ch.room_id);
          if (x && _validStatus(x, ch)) statusMap[String(ch.uid)] = _normFallback(x);
        } catch (e) {}
        await new Promise(r => setTimeout(r, 1000));
      }
      log(`[状态兜底] 主接口无效 ${_bad.length} 间 → 备用后仍无效 ${_still.length} 间` + (_still.length > 10 ? '（逐房本轮只查前 10 间）' : ''));
    }

    liveNow = [];
    for (const ch of channels) {
      // revision 保护：请求期间若收到过 WS LIVE/PREPARING，跳过这份过期的 HTTP 结果
      if ((liveSignalRev.get(Number(ch.uid)) || 0) !== (_revBefore.get(Number(ch.uid)) || 0)) continue;
      const info = statusMap[String(ch.uid)];
      // 缺失/无效的批量结果 = 未知，不是离线也不是在播：
      // 不沿用旧 living 写 snapshot/channel/reconcile，也不刷新 batchCheckedAt；保旧连接等待好数据。
      if (!_validStatus(info, ch)) {
        const prevKnown = lastSnap.get(ch.uid) || {};
        if (prevKnown.living === true) liveNow.push(ch);   // 维持自适应轮询，尽快拿到有效结果
        continue;
      }
      const isLive = Number(info.live_status) === 1;
      const liveTimeMs = (info && info.live_time > 0) ? info.live_time * 1000 : 0;
      const prev = lastSnap.get(ch.uid) || {};

      // 开播 / 下播 状态迁移
      if (isLive && !prev.living) {
        log(`[${ch.uname}] 检测到开播（批量接口）`);
      } else if (!isLive && prev.living) {
        log(`[${ch.uname}] 检测到下播（批量接口）`);
      }

      lastSnap.set(ch.uid, {
        ts: prev.ts || 0,
        living: isLive,
        liveTimeMs,
        title: (info && info.title) || prev.title || '',
        batchCheckedAt: Date.now()
      });

      // 批量结果不一定包含关注数/头像；字段缺失时保留上次采样。
      try {
        const saved = db.prepare('SELECT uname, face_url, area, fans_count, attention, guard_total FROM channel WHERE uid=?').get(ch.uid);
        // 这条走的是 5 列版本，会留下 online_count=NULL；补成完整 8 列，
      // 同接用 WS 报的实时值（info.online 其实是人气值，不是同接）
      // 只给「在播」或「有进行中场次」的主播写快照
      // 否则每个频道每分钟一行，一天下来行数和体积都会涨好几倍
      if (isLive || sessions.has(Number(ch.uid))) {
        // 去重：WS 心跳路径也在写快照，两边撞在一起会多出重复行（约占五分之一）
        const _lu = Number(ch.uid);
        const _lw = _lastSnapWrite.get(_lu) || 0;
        if (Date.now() - _lw >= 25000) {
          _lastSnapWrite.set(_lu, Date.now());
          const _o = liveOnline.get(_lu) || {};
          st.insertSnapshotFull.run(ch.uid, Date.now(), (info && info.online) || 0, isLive ? 1 : 0, _o.online || 0, _o.watched || 0, 0);
        }
      }
        st.upsertChannel.run(ch.uid, (info && info.uname) || ch.uname || saved?.uname || String(ch.uid), ch.room_id,
          (info && info.face) || ch.face || saved?.face_url || '',
          (info && (info.area_v2_name || info.area_name)) || saved?.area || '',
          ch.lastFans ?? saved?.fans_count ?? 0, (info && info.attention) ?? saved?.attention ?? 0,
          ch.lastGuard ?? saved?.guard_total ?? 0, isLive ? 1 : 0, ch.group || '');
      } catch (e) { log(`[快照] ${ch.uname} 写入失败: ${e.message}`); }
      reconcileRoomStatus(ch, isLive, Date.now());

      // 同步标题到场次
      const sess = sessions.get(ch.uid);
      if (sess && isLive && info && info.title) {
        try { db.prepare('UPDATE live_session SET title=? WHERE session_id=?').run(info.title, sess.sessionId); } catch (e) {}
      }

      if (isLive) liveNow.push(ch);
    }

    // 下播判定已在上面的 reconcileRoomStatus 里完成
    // 只更新 lastSnap 的时间戳，供开播缓冲判断用
    for (const ch of liveNow) {
      const s = lastSnap.get(ch.uid);
      if (s) s.ts = Date.now();
    }
    if (liveNow.length) log(`[快照] 在播 ${liveNow.length} 个（批量+快照合一，无额外请求）`);
  } catch (e) {
    log('[快照循环] 异常:', e.message);
  } finally {
    snapshotRunning = false;
  }
  // 自适应快照间隔（读配置，之前写死 30 秒导致 snapshotLiveSec 完全没生效）
  const _liveNow = (typeof liveNow !== 'undefined' && liveNow) ? liveNow.length : 0;
  const _iv = _liveNow > 0 ? SNAPSHOT_LIVE_MS : SNAPSHOT_IDLE_MS;
  setTimeout(snapshotLoop, _iv);
}

// 粉丝/舰长采集并发（原来串行 + 1.5秒间隔，81 个要 2 分钟）
const EXTRAS_CONCURRENCY = 6;

// ===== 粉丝团成员抓取 =====
// 每天凌晨 2:00 启动，逐个主播抓（每个约 1-3 分钟），全部抓完预计 2-3 小时
// 单页 30 条、5 页/秒 → 1 万人的主播约 70 秒
const FANMEDAL_HOUR = 2;
const FANMEDAL_GAP_MS = 3000;    // 两个主播之间停 3 秒

function msUntilFanmedal() {
  const now = new Date();
  const next = new Date(now);
  next.setHours(FANMEDAL_HOUR, 0, 0, 0);
  if (next.getTime() <= now.getTime()) next.setDate(next.getDate() + 1);
  return next.getTime() - now.getTime();
}

let _fanmedalRunning = false;

async function fanmedalLoop() {
  if (_fanmedalRunning) { setTimeout(fanmedalLoop, msUntilFanmedal()); return; }
  _fanmedalRunning = true;
  const t0 = Date.now();
  log('[粉丝团] 开始每日抓取');

  // 按粉丝数从少到多排序（小的先完成，尽快有数据）
  const list = channels.slice().sort((a, b) => (a.lastFans || 0) - (b.lastFans || 0));
  let done = 0, failed = 0;

  // ===== 时间预算：把全部请求摊到 01:00 - 05:00 =====
  // 用估算页数算总预算，留 30% 余量
  const RATIO = 0.0055;                       // 粉丝团人数 ≈ 关注数 × 0.55%（经验系数）
  let estPages = 0;
  for (const c of list) estPages += Math.ceil(Math.max(0, Math.round((c.lastFans || 0) * RATIO)) / 30);
  const WINDOW_MS = 4 * 3600 * 1000;          // 4 小时窗口
  const budgetMs = WINDOW_MS * 0.7;           // 只用 70%，留 30% 余量
  const deadlineMs = t0 + budgetMs;
  log(`[粉丝团] 预算 ${Math.round(budgetMs/60000)} 分钟 / 估算 ${estPages} 页 → 每页约 ${(budgetMs/Math.max(1,estPages)/1000).toFixed(1)} 秒`);

  // 动态间隔：按「剩余时间 / 剩余估算页数」
  let pagesLeftEst = estPages;
  const calcIntervalAll = (pagesLeftThisAuthor) => {
    // 综合「本主播剩余页」+「后面主播的估算页」
    const total = pagesLeftEst;
    pagesLeftEst = Math.max(1, pagesLeftEst - 1);
    const remain = deadlineMs - Date.now();
    if (remain <= 0) return 2000;
    return Math.max(2000, Math.min(15000, remain / Math.max(1, total)));
  };

  for (const ch of list) {
    const uid = Number(ch.uid);
    if (!uid) continue;
    try {
      const startedAt = Date.now();
      st.setFanSync.run(uid, 0, 0, startedAt, 0, 'running');
      const r = await fanmedal.fetchAllMembers(uid, {
        log,
        deadline: deadlineMs,
        calcInterval: calcIntervalAll,
        onProgress: (loaded, total) => {
          if (loaded % 500 === 0) log(`[粉丝团] ${ch.uname} ${loaded}/${total}`);
        }
      });

      // 落库：先删后插（保证一致性）
      db.exec('BEGIN');
      try {
        st.delFanMember.run(uid);
        for (const m of r.members) {
          st.insFanMember.run(uid, m.uid, m.name, m.level, m.medal_name, m.guard_level, m.score, Date.now());
        }
        db.exec('COMMIT');
      } catch (e) {
        db.exec('ROLLBACK');
        throw e;
      }

      st.setFanSync.run(uid, r.total, r.fetched, startedAt, Date.now(), 'ok');
      // 原来只在全部跑完后写 fanmedal_last_run，
      // 中途被重启（录制器重启/崩溃）就永远写不上，页面一直显示旧日期。
      // 改成每完成一个主播就更新一次，进度可见。
      try { st.setMeta.run('fanmedal_last_run', String(Date.now())); } catch (e) {}
      log(`[粉丝团] ✅ ${ch.uname} ${r.fetched}/${r.total}（${Math.round((Date.now()-startedAt)/1000)}s）`);
      done++;
    } catch (e) {
      failed++;
      try { st.setFanSync.run(uid, 0, 0, Date.now(), Date.now(), 'fail:' + e.message.slice(0, 40)); } catch (e2) {}
      log(`[粉丝团] ❌ ${ch.uname || uid}: ${e.message}`);
    }
    await new Promise(r => setTimeout(r, FANMEDAL_GAP_MS));
  }

  try { st.setMeta.run('fanmedal_last_run', String(Date.now())); } catch (e) {}
  log(`[粉丝团] 完成：成功 ${done} / 失败 ${failed}，耗时 ${Math.round((Date.now()-t0)/60000)} 分钟`);

  // ===== 抓完后立即预计算所有主播的两两重合度 =====
  // 好处：用户查询时零计算、零外部请求，直接读缓存
  if (done > 0) {
    try {
      const uids = channels.map(c => Number(c.uid)).filter(Boolean);
      const r = await overlapLocal.computeAllOverlaps(db, st, uids, log);
      try {
        st.setMeta.run('overlap_computed_at', String(Date.now()));
        st.setMeta.run('overlap_computed_pairs', String(r.pairs));
      } catch (e) {}
    } catch (e) {
      log('[重合度计算] ❌ 失败: ' + e.message);
    }
  }

  _fanmedalRunning = false;
  setTimeout(fanmedalLoop, msUntilFanmedal());
}

// 粉丝/舰长采集：每天 06:00 统一跑一次（粉丝数变化慢，没必要每小时抓）
// 好处：请求量从 1.4 次/分 降到 0.03 次/分，大幅降低 IP 风控风险
const FANS_HOUR = 0;      // 00 点
const FANS_MIN = 40;      // 00:40 —— 错开 00:30 的舰长分级采集
                          // 舰长约 5 分钟跑完（00:30~00:35），粉丝 00:40 接上

// 每日全量粉丝采集：不管开不开播，每天固定时间把所有主播的粉丝数/舰队跑一遍
// 解决「凌晨粉丝日报今天没数据」的问题 —— 之前只在开播时才采集
async function dailyFansSweep() {
  const t0 = Date.now();
  log('[每日粉丝] 开始全量采集 ' + channels.length + ' 个主播');
  let ok = 0, fail = 0;
  for (const ch of channels) {
    try {
      await snapshotExtras(ch);
      ok++;
    } catch (e) {
      fail++;
    }
    await new Promise(r => setTimeout(r, 1200));   // 每个间隔 1.2 秒，79 个约 1.6 分钟
  }
  log(`[每日粉丝] 完成：成功 ${ok} / 失败 ${fail}，耗时 ${Math.round((Date.now()-t0)/60000)} 分钟`);
}

function msUntilDailyFans() {
  const now = new Date();
  const next = new Date(now);
  next.setHours(FANS_HOUR, FANS_MIN, 0, 0);   // 00:40
  if (next.getTime() <= now.getTime()) next.setDate(next.getDate() + 1);
  return next.getTime() - now.getTime();
}   // 每天 00:40（错开 00:30 的舰长采集）

function msUntilNextFansRun() {
  const now = new Date();
  const next = new Date(now);
  next.setHours(FANS_HOUR, FANS_MIN, 0, 0);
  if (next.getTime() <= now.getTime()) next.setDate(next.getDate() + 1);
  return next.getTime() - now.getTime();
}

async function extrasLoop() {
  if (!channels.length) { setTimeout(extrasLoop, msUntilNextFansRun()); return; }
  const t0 = Date.now();
  await mapLimit(channels, EXTRAS_CONCURRENCY, ch => snapshotExtras(ch));
  const secs = Math.round((Date.now() - t0) / 1000);
  log(`[粉丝] 采集完成 ${channels.length} 个，耗时 ${secs}s（下次 ${String(FANS_HOUR).padStart(2,"0")}:${String(FANS_MIN).padStart(2,"0")}）`);
  // 记录本次采集完成时间，供前端显示
  try {
    st.setMeta.run('fans_collected_at', String(Date.now()));
    st.setMeta.run('fans_collected_count', String(channels.length));
    st.setMeta.run('fans_collected_secs', String(secs));
  } catch (e) {}
  setTimeout(extrasLoop, msUntilNextFansRun());
}

// ===== 弹幕日级聚合（每天 00:20，聚合前一天）=====
// 供「主播总览 / 月度直播」用，避免每次扫全量弹幕
const DM_AGG_HOUR = 0, DM_AGG_MIN = 20;

function msUntilDmAgg() {
  const now = new Date();
  const next = new Date(now);
  next.setHours(DM_AGG_HOUR, DM_AGG_MIN, 0, 0);
  if (next.getTime() <= now.getTime()) next.setDate(next.getDate() + 1);
  return next.getTime() - now.getTime();
}

async function dmAggLoop() {
  try {
    // 一次补算最近 3 天（兜底：防止某天异常退出/跨午夜场次导致漏算）
    // 聚合本身是 INSERT OR REPLACE，重复算不会让主数据翻倍
    for (let back = 1; back <= 3; back++) {
      await dmAggOneDay(back);
    }
  } catch (e) { log('[弹幕聚合] 异常: ' + e.message); }
  setTimeout(dmAggLoop, msUntilDmAgg());   // 只在这里调度一次
}

async function dmAggOneDay(back) {
  try {
    const y = new Date(Date.now() - back * 86400000);
    const d = y.getFullYear() + '-' + String(y.getMonth()+1).padStart(2,'0') + '-' + String(y.getDate()).padStart(2,'0');
    log('[弹幕聚合] 开始聚合 ' + d + '（回溯第 ' + back + ' 天）');
    // v2：从 live_session + dm_blob 算（danmaku 表是空的）
    const { aggregateDay } = require('./lib/agg');
    const res = aggregateDay(db, st, d);
    log('[弹幕聚合] ✅ ' + d + '：' + res.sessions + ' 场 → ' + res.anchors + ' 个主播');

    // Top20 发言人（v2：从 dm_blob / dm_hot 解码）
    try {
      const { loadEvents } = require('./lib/sessiondetail');
      const from = new Date(d + 'T00:00:00').getTime();
      const to = from + 86400000;
      const sessions = db.prepare("SELECT session_id, uid FROM live_session WHERE start_ms>=? AND start_ms<? AND session_id NOT LIKE 'off-%'").all(from, to);
      db.prepare('DELETE FROM dm_top_daily WHERE day=?').run(d);
      let cnt = 0;
      for (const s of sessions) {
        let evs;
        try { evs = loadEvents(db, s.session_id, 0, 1); } catch (e) { continue; }
        const m = new Map();
        for (const e of evs) { if (Number(e.uid) > 0) m.set(e.uid, (m.get(e.uid) || 0) + 1); }
        const arr = Array.from(m.entries()).sort((a, b) => b[1] - a[1]).slice(0, 20);
        for (const [u, n] of arr) { st.insDmTop.run(d, s.uid, u, n); cnt++; }
      }
      log('[弹幕聚合] Top20 发言人：' + cnt + ' 条');
    } catch (e) { log('[弹幕聚合] Top20 失败: ' + e.message); }

    // 付费数据（复用 tools/数据修复/pay-agg.js 的 v2 聚合）
    try {
      const payAgg = require('../tools/数据修复/pay-agg.js');
      const payRows = payAgg.aggOneDay(d);
      for (const r of payRows) {
        st.upsertPayDaily.run(d, r.uid, r.gift_users||0, r.gift_cnt||0, r.guard_users||0,
          r.guard_lv1||0, r.guard_lv2||0, r.guard_lv3||0,
          r.sc_users||0, r.sc_cnt||0, r.gang_users||0, r.gang_cnt||0, r.pay_users||0);
      }
      log('[弹幕聚合] 付费数据：' + payRows.length + ' 行');
    } catch (e) { log('[弹幕聚合] 付费失败: ' + e.message); }
  } catch (e) {
    log('[弹幕聚合] ❌ ' + e.message);
  }
}

// ===== 粉丝监控循环（每 30 分钟）=====
// 只查粉丝数（1 个请求/主播，便宜），不查舰队分级
// 用途：「粉丝监控」页看日内涨粉
const FANS_MONITOR_MS = 30 * 60 * 1000;
let fansMonitorRunning = false;

async function fansMonitorLoop() {
  if (fansMonitorRunning) { setTimeout(fansMonitorLoop, FANS_MONITOR_MS); return; }
  fansMonitorRunning = true;
  const t0 = Date.now();
  let ok = 0;
  try {
    for (const ch of channels) {
      try {
        const rel = await bili.relationStat(ch.uid);
        if (rel && rel.follower > 0) {
          ch.lastFans = rel.follower;
          st.insFansSnap.run(ch.uid, Date.now(), rel.follower, ch.lastGuard || 0);
          ok++;
        }
      } catch (e) {}
      await new Promise(r => setTimeout(r, 1200));   // 1.2 秒/个，79 个约 1.6 分钟
    }
    const secs = Math.round((Date.now() - t0) / 1000);
    log(`[粉丝监控] 采集完成 ${ok}/${channels.length}，耗时 ${secs}s`);
    try { st.setMeta.run('fans_monitor_at', String(Date.now())); } catch (e) {}
  } catch (e) {
    log('[粉丝监控] 异常: ' + e.message);
  }
  fansMonitorRunning = false;
  setTimeout(fansMonitorLoop, FANS_MONITOR_MS);
}

// ---------- 主流程 ----------
const recorders = new Map();   // uid -> RoomRecorder
const channelMap = new Map();  // uid -> channel obj
// 纯权威存活分类：只有新近成功读取的批量状态才可作为在线/离线依据。
function rollbackRoomLiveness(uid) {
  try { return require('./lib/room-liveness.cjs').classifyRoomLiveness(uid, { lastSnap, wsStatusHint, now: Date.now() }); }
  catch (e) { return { state: 'unknown', reason: 'LIVENESS_CLASSIFY_FAILED' }; }
}

// 热加载：监视 config.json 变化，动态增删房间
function reloadChannels() {
  let cfgNew;
  try {
    cfgNew = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
  } catch (e) {
    log('配置文件解析失败，保持原状:', e.message);
    return;
  }
  const want = new Set((cfgNew.channels || []).filter(c => !c.recordingPaused).map(c => Number(c.uid)));   // recordingPaused=停录：当作不在名单（从监控/快照里移除）
  const _pausedUids = new Set((cfgNew.channels || []).filter(c => c.recordingPaused).map(c => Number(c.uid)));
  const have = new Set(channelMap.keys());

  // 新增（串行加入，避免一次加多个时同时打 getDanmuInfo）
  const added = [];
  for (const c of (cfgNew.channels || [])) {
    const uid = Number(c.uid);
    if (_pausedUids.has(uid)) continue;
    if (!have.has(uid)) {
      const ch = { ...c, uid };
      have.add(uid);
      channelMap.set(uid, ch);
      channels.push(ch);
      added.push(ch);
      if (RAW_CONSUMER) { const _u = Number(uid); recorders.set(_u, { uid: _u, roomId: Number(ch.room_id), channel: ch, virtual: true, stopped: false, healthCheck() {}, isOpen() { return false; }, isAuthenticated() { return false; }, stop() {} }); }
      log(`[热加载] ➕ 新增 ${ch.uname || uid} (room ${ch.room_id})`);
      // 让热加载与正常启动一样，把确认结果交给事件处理和开播缓冲。
      const initialSnap = lastSnap.get(uid);
      const initialRev = liveSignalRev.get(uid) || 0;
      const roomId = ch.room_id;
      bili.roomInfo(roomId).then(info => {
        if (shuttingDown || channelMap.get(uid) !== ch || ch.room_id !== roomId ||
            lastSnap.get(uid) !== initialSnap || (liveSignalRev.get(uid) || 0) !== initialRev) return;
        if (!info || info.live_status == null || !["0", "1", "2"].includes(String(info.live_status))) return;
        const living = Number(info.live_status) === 1;
        const now = Date.now();
        const value = info.live_time;
        const numeric = Number(value);
        const parsed = numeric > 0 ? (numeric < 1e12 ? numeric * 1000 : numeric) : Date.parse(String(value || "").replace(" ", "T") + (typeof value === "string" && /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}$/.test(value) ? "+08:00" : ""));
        lastSnap.set(uid, { ...initialSnap, ts: initialSnap?.ts || 0, living,
          title: info.title || initialSnap?.title || "", liveTimeMs: living && parsed > 0 ? parsed : 0, batchCheckedAt: now });
        _liveFlag.set(uid, { t: now, v: living });
        try {
          st.upsertChannel.run(uid, ch.uname || String(uid), roomId, ch.face || "",
            info.area_name || "", ch.lastFans || 0, info.attention || 0, ch.lastGuard || 0, living ? 1 : 0, ch.group || '');
        } catch (e) { log(`[热加载] uid=${uid} 频道状态写入失败: ${e.message}`); }
        if (living) _flushOpenBuffer(uid);
      }).catch(e => log(`[热加载] uid=${uid} 房间状态初始化失败: ${e.message}`));
    }
  }
  // 串行启动新增的 WS：每个间隔 4 秒，避免瞬时并发
  if (added.length) {
    log(`[热加载] 串行启动 ${added.length} 个新连接（间隔 4 秒）`);
    added.forEach((ch, i) => {
      setTimeout(() => {
        if (channelMap.get(ch.uid) === ch && !recorders.has(ch.uid)) {
          if (RAW_CONSUMER) { const _u = Number(ch.uid); recorders.set(_u, { uid: _u, roomId: Number(ch.room_id), channel: ch, virtual: true, stopped: false, healthCheck() {}, isOpen() { return false; }, isAuthenticated() { return false; }, stop() {} }); return; }
          const rec = new RoomRecorder(ch, {
            onEvent, onRedPacket, log, onOnline, onLiveSignal,
            roomLiveness: (r) => rollbackRoomLiveness(Number(r.uid)),
            initDelay: Math.floor(Math.random() * 2000),
          });
          recorders.set(ch.uid, rec);
          rec.start();
        }
      }, i * 4000);
    });
  }

  // 删除
  for (const uid of have) {
    if (!want.has(uid)) {
      const rec = recorders.get(uid);
      if (rec) rec.stop();
      flush(uid);
      recorders.delete(uid);
      channelMap.delete(uid);
      lastSnap.delete(uid);
      _liveFlag.delete(uid);
      wsStatusHint.delete(uid);
      wsConfirmQueue.delete(uid);
      openBuffer.delete(uid);
      grace.delete(uid);
      sessions.delete(uid);
      const i = channels.findIndex(c => Number(c.uid) === uid);
      if (i >= 0) channels.splice(i, 1);
      log(`[热加载] ➖ 移除 ${uid}`);
    }
  }

  // 更新已有房间的其它字段（不改 uid）
  for (const c of (cfgNew.channels || [])) {
    const uid = Number(c.uid);
    const old = channelMap.get(uid);
    if (old) {
      Object.assign(old, c, { uid });
      if (recorders.has(uid)) {
        const rec = recorders.get(uid);
        rec.channel = old;
      }
    }
  }

  log(`[热加载] ✅ 完成：当前监控 ${recorders.size} 个频道`);
}

function watchConfig() {
  let timer = null;
  let lastSig = '';

  // 用「文件内容哈希」判断变化，比 mtime 可靠
  // （编辑器、复制、vscode 保存等场景 mtime 可能不变或精度不够）
  function configSignature() {
    try {
      const raw = fs.readFileSync(CONFIG_PATH, 'utf8');
      return raw.length + ':' + require('crypto').createHash('md5').update(raw).digest('hex');
    } catch (e) { return ''; }
  }

  function onChange(reason) {
    const sig = configSignature();
    if (!sig) return;
    if (sig === lastSig) return;   // 内容没变，忽略
    lastSig = sig;
    clearTimeout(timer);
    timer = setTimeout(() => {
      log(`[热加载] 检测到配置变更（${reason}）`);
      reloadChannels();
    }, 600);
  }

  // 初始化基线
  lastSig = configSignature();

  // ① fs.watch（Windows 上更灵敏）
  try {
    fs.watch(CONFIG_PATH, { persistent: false }, (evt) => {
      if (evt === 'change' || evt === 'rename') onChange('fs.watch');
    });
  } catch (e) { log('fs.watch 失败:', e.message); }

  // ② 定时轮询兜底（每 5 秒）——防止 fs.watch 丢事件
  setInterval(() => onChange('poll'), 15000);   // 5s→15s：只是防 watch 丢事件，不用这么勤

  log('[热加载] 已启用（fs.watch + 5秒轮询兜底）');
}

// 初始化单个频道（并发调用）
async function initChannel(ch, opts) {
  // 启动时默认只读数据库缓存，不发请求（粉丝/舰队每天 06:00 统一采）
  // 这样 50 个频道启动只花几秒，不会引发请求突发
  const fresh = opts && opts.fresh;
  try {
    if (fresh) {
      const mi = await bili.masterInfo(ch.uid);
      if (mi) { ch.uname = mi.info.uname || ch.uname; ch.face = mi.info.face || ''; }
      const rel = await bili.relationStat(ch.uid);
      if (rel) ch.lastFans = rel.follower;
      // 采完整分级（levels:true 会翻页拿总/提/舰）
      const g = await bili.guardInfo(ch.room_id, ch.uid, { levels: true, maxPages: 60 });
      if (g) {
        ch.lastGuard = g.total;
        // 落库分级，避免「只显示总数」
        try {
          st.insertGuardSnap.run(ch.uid, Date.now(), g.g1, g.g2, g.g3, g.total);
          log(`  舰队分级 ${ch.uname}: 总督${g.g1} 提督${g.g2} 舰长${g.g3} 总${g.total}`);
        } catch (e) {}
      }
    } else {
      // 从数据库读上次的值
      try {
        const row = st.getChannel ? st.getChannel.get(ch.uid) : null;
        if (row) {
          ch.uname = ch.uname || row.uname;
          ch.face = row.face_url || '';
          ch.lastFans = row.fans_count || 0;
          ch.lastGuard = row.guard_total || 0;
        }
      } catch (e) {}
    }
    st.upsertChannel.run(ch.uid, ch.uname || String(ch.uid), ch.room_id, ch.face || '',
      '', ch.lastFans || 0, 0, ch.lastGuard || 0, 0, ch.group || '');
    if (fresh) log(`  初始化 ${ch.uname} (${ch.uid}) 粉丝 ${ch.lastFans || '?'} 舰长 ${ch.lastGuard || '?'}`);
  } catch (e) {
    log(`  初始化失败 ${ch.uid}: ${e.message}`);
  }
}

// ===== 无缝重启（交接模式）=====
// 原理：新进程只连在播的房间，连好后通知旧进程退出
// 峰值连接数 = 在播数 + 旧进程连接数，远低于「两边全连」
const HANDOFF_FILE = path.join(APPDATA, 'handoff.json');
const PID_FILE = path.join(APPDATA, 'recorder.pid');

function readPidFile() {
  try {
    const j = JSON.parse(fs.readFileSync(PID_FILE, 'utf8'));
    if (j && j.pid) {
      try { process.kill(j.pid, 0); return j; } catch (e) { return null; }   // 进程不存在
    }
  } catch (e) {}
  return null;
}

function writePidFile(mode) {
  try {
    fs.writeFileSync(PID_FILE, JSON.stringify({ pid: process.pid, mode, at: Date.now() }));
  } catch (e) {}
}

function requestHandoff(oldPid) {
  try {
    fs.writeFileSync(HANDOFF_FILE, JSON.stringify({ from: process.pid, to: oldPid, at: Date.now() }));
    process.kill(oldPid, 'SIGUSR2');   // 通知旧进程优雅退出
    return true;
  } catch (e) {
    log('[交接] 通知旧进程失败: ' + e.message);
    return false;
  }
}

async function main() {
  log(`启动，监控 ${channels.length} 个频道 | PARSER=${PARSER_VERSION}`);

  // 验证登录态：失效则永久降级为匿名，避免用无效 SESSDATA 反复触发 -352
  if (bili.hasLogin()) {
    const v = await bili.verifyLogin();
    if (v.loggedIn) {
      log(`[登录] ✅ SESSDATA 有效（来源: ${bili.SESSDATA_FROM}）| 账号: ${v.uname} (uid ${v.uid})${v.vip ? ' [大会员]' : ''}`);
      log(`[登录] 认证包将携带 uid=${v.uid}`);
    } else {
      log(`[登录] ❌ SESSDATA 无效（来源: ${bili.SESSDATA_FROM}）| ${v.reason}`);
      log(`[登录] ⚠️  已自动降级为匿名模式（不再使用该 SESSDATA，避免触发 -352）`);
      log(`[登录] 如需恢复：双击「填写账号.bat」重新填写`);
      bili.disableLogin();
    }
  } else {
    log(`[登录] 未设置 SESSDATA，使用匿名模式`);
  }

  // 熔断器日志钩子
  if (bili._circuit) {
    bili._circuit.onTrip = (remainMs, fails) => {
      log(`[熔断] ⛔ 连续 ${fails} 次 -352，全局暂停 ${Math.ceil(remainMs/1000)} 秒`);
    };
    bili._circuit.onRecover = () => {
      log(`[熔断] ✅ 已恢复，重置退避`);
    };
  }

  // 阶段 1：并发拉基础信息（限制 4 并发）
  if (channels.length <= 5) {
    for (const ch of channels) await initChannel(ch, { fresh: false });
  } else {
    const t0 = Date.now();
    await mapLimit(channels, 4, ch => initChannel(ch, { fresh: false }));
    log(`初始化完成 ${channels.length} 个，耗时 ${Math.round((Date.now()-t0)/1000)}s`);
  }

  // 阶段 2a：先用 1 个房间探测 getDanmuInfo 是否可用
  // 关键：如果 IP 已被限流，19 个房间同时建连会形成雪崩（曾 4.5 分钟内失败 199 次）
  if (!RAW_CONSUMER && channels.length > 0) {
    const probe = channels[0];
    let ok = false;
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        await bili.getDanmuToken(probe.room_id);
        ok = true;
        log(`[启动探测] ✅ getDanmuInfo 可用（第 ${attempt} 次）`);
        break;
      } catch (e) {
        log(`[启动探测] 第 ${attempt} 次失败: ${e.message}`);
        if (e.message && /-352/.test(e.message)) {
          // 熔断中：读取剩余等待时间，直接睡到恢复窗口
          const st = bili.circuitState ? bili.circuitState() : { remainMs: 60000 };
          const wait = Math.max(5000, st.remainMs + 2000);
          log(`[启动探测] ⛔ IP 限流中，等待 ${Math.ceil(wait / 1000)} 秒后重试`);
          await new Promise(r => setTimeout(r, wait));
        } else {
          await new Promise(r => setTimeout(r, 5000));
        }
      }
    }
    if (!ok) {
      log('[启动探测] ❌ 连续失败，放弃批量建连（避免触发限流）');
      log('[启动探测] 服务将保持运行但不录制，请稍后重试或等待自动恢复');
      return;   // 不建 WS、不启动 extras
    }
  }

  // 阶段 2b：先查在播状态，在播的优先连（关键优化）
  // 所有频道全连要 ~60 秒，但在播的可能只有一小部分
  // 先连在播的（10 秒内完成），离线的延后慢速连，避免启动漏弹幕

  // ===== 交接模式判定 =====
  // 若已有旧进程在跑，本次启动只连在播的房间（压低峰值连接数）
  const oldProc = RAW_CONSUMER ? null : readPidFile();
  const handoffMode = !!oldProc && oldProc.pid !== process.pid;
  if (handoffMode) {
    log(`[交接] 检测到旧进程 pid=${oldProc.pid}，启用交接模式（只连在播房间）`);
    HANDOFF_GATE = true;   // 旧进程还在写；新进程先缓冲，等旧进程停了再回放
  }
  if (!handoffMode) {
    recoverBeforeIntake();
  }
  writePidFile(handoffMode ? 'handoff' : 'normal');

  let liveSet = new Set();   // 存 uid
  let _batchOk = false;                 // 批量查成功才敢用结果初始化 lastSnap
  try {
    const uids = channels.map(c => Number(c.uid)).filter(x => x > 0);
    const st = await bili.batchStatus(uids);
    for (const [uid, v] of Object.entries(st || {})) {
      if (v && Number(v.live_status) === 1) liveSet.add(Number(uid));
    }
    const _expectedUids = new Set(uids);
    const _returnedUids = new Set(Object.keys(st || {}).map(Number));
    _batchOk = _returnedUids.size === _expectedUids.size &&
      [..._expectedUids].every(uid => _returnedUids.has(uid));
    if (!_batchOk) {
      log(`[启动] 批量查在播结果不完整（${_returnedUids.size}/${_expectedUids.size}），拒绝用结果做交接`);
    } else {
      log(`[启动] 在播 ${liveSet.size} / ${channels.length} 个 → 优先连接`);
    }
  } catch (e) {
    log(`[启动] 批量查在播失败(${e.message})，按全部连接处理`);
  }

  // 把批量在播结果写进 lastSnap。原来只用它排连接顺序，
  //   新进程 lastSnap 空 + channel.is_living=0 → onEvent 以为「开播未知」→ 全进 openBuffer，
  //   要等 snapshotLoop（79 连接都建完才调，~44s）才回填，30 秒窗口早把前面挤掉。
  //   曾经在交接后丢过一段（约 40 秒、上百条）。
  if (_batchOk) {
    const _seedAt = Date.now();
    for (const c of channels) {
      const u = Number(c.uid);
      if (!u) continue;
      const lv = liveSet.has(u);
      lastSnap.set(u, { ...(lastSnap.get(u) || {}), ts: _seedAt, living: lv, liveTimeMs: 0, title: '', batchCheckedAt: _seedAt });
      if (lv) _liveFlag.set(u, { t: _seedAt, v: true });
    }
  }

  const liveCh = liveSet.size ? channels.filter(c => liveSet.has(Number(c.uid))) : [];
  const offCh = liveSet.size ? channels.filter(c => !liveSet.has(Number(c.uid))) : channels;

  // ===== 令牌桶限速 =====
  // 目的：避免重启/开机时瞬时建连过多触发 B站 风控
  // 规则：每秒最多 2 个新连接，每建 10 个额外停 1 秒
  // 在播房间优先，排队的是离线房间（离线本来没弹幕，只影响离线礼物的捕获窗口）
  const TOKEN_RATE = 2;          // 个/秒
  const BURST_PAUSE_EVERY = 10;  // 每 N 个
  const BURST_PAUSE_MS = 1000;   // 停多久
  let _lastSpawn = 0;
  let _spawnedSincePause = 0;

  async function tokenWait() {
    const now = Date.now();
    const minGap = 1000 / TOKEN_RATE;
    const wait = Math.max(0, minGap - (now - _lastSpawn));
    if (wait > 0) await new Promise(r => setTimeout(r, wait));
    _spawnedSincePause++;
    if (_spawnedSincePause >= BURST_PAUSE_EVERY) {
      _spawnedSincePause = 0;
      await new Promise(r => setTimeout(r, BURST_PAUSE_MS));
    }
    _lastSpawn = Date.now();
  }

  const estSec = Math.ceil(channels.length / TOKEN_RATE) + Math.floor(channels.length / BURST_PAUSE_EVERY);
  log(`启动 ${channels.length} 个 WS：在播 ${liveCh.length} 优先 + 离线 ${offCh.length}（令牌桶 ${TOKEN_RATE}/秒，预计 ${estSec} 秒）`);

  let started = 0;
  const _t0 = Date.now();
  // 交接模式下先只连在播的
  const ordered = handoffMode ? liveCh : liveCh.concat(offCh);
  if (RAW_CONSUMER) {
    for (const ch of channels) {
      const _u = Number(ch.uid);
      recorders.set(_u, { uid: _u, roomId: Number(ch.room_id), channel: ch, virtual: true, stopped: false, healthCheck() {}, isOpen() { return false; }, isAuthenticated() { return false; }, stop() {} });
      channelMap.set(_u, ch);
    }
    log('[raw-consumer] 虚拟 rec x ' + recorders.size + '（不建 WS、不拿 token）');
  }
  for (const ch of (RAW_CONSUMER ? [] : ordered)) {
    await tokenWait();   // 令牌桶限速
    const rec = new RoomRecorder(ch, {
      onEvent, onRedPacket, log, onOnline, onLiveSignal,
      roomLiveness: (r) => rollbackRoomLiveness(Number(r.uid)),
      // 每个连接额外抖动，避免重连时同步
      initDelay: Math.floor(Math.random() * 3000)
    });
    recorders.set(Number(ch.uid), rec);
    channelMap.set(Number(ch.uid), ch);
    rec.start();
    started++;
    if (started % 20 === 0) log(`  已启动 ${started}/${ordered.length}（${Math.round((Date.now()-_t0)/1000)}s）`);
  }

  // 交接模式：等 WS 真的连好，再通知旧进程退出
  if (handoffMode && oldProc) {
    // 原来 rec.start() 是异步的，循环结束不代表连上 → 旧进程退时新进程还没连上
    const _waitT0 = Date.now();
    while (Date.now() - _waitT0 < 30000) {
      let _opened = 0;
      for (const ch of liveCh) { if (recorders.get(Number(ch.uid))?.isAuthenticated()) _opened++; }
      if (_opened >= liveCh.length) break;
      await new Promise(r => setTimeout(r, 200));
    }
    let _openedNow = 0;
    for (const ch of liveCh) { const r = recorders.get(Number(ch.uid)); if (r && r.isOpen && r.isOpen()) _openedNow++; }
    log(`[交接] 在播 ${_openedNow}/${liveCh.length} 个已连上，通知旧进程 pid=${oldProc.pid} 退出`);
    const _sendAt = Date.now();   // 旧进程没 ack 时用这个时刻当分界（比等它退出早 ~0.8s）
    const ok = requestHandoff(oldProc.pid);
    let _stopAt = 0;
    if (ok) {
      // 等旧进程 ack（它 flush+stop 之后写入）→ 用它的时间点过滤缓冲
      for (let i = 0; i < 400; i++) {
        try {
          const ack = JSON.parse(fs.readFileSync(path.join(APPDATA, 'handoff-ack.json'), 'utf8'));
          if (ack && Number(ack.pid) === oldProc.pid) { _stopAt = Number(ack.at) || 0; break; }
        } catch (e) {}
        try { process.kill(oldProc.pid, 0); } catch (e) { log('[交接] 旧进程已退出'); break; }
        await new Promise(r => setTimeout(r, 50));
      }
    }
    openHandoffGate(_stopAt || _sendAt);
    // 再补连离线房间（慢慢来，避免连接数陡增）
    log(`[交接] 开始补连离线 ${offCh.length} 个房间`);
    for (const ch of offCh) {
      const rec = new RoomRecorder(ch, {
        onEvent, onRedPacket, log, onOnline, onLiveSignal,
        initDelay: Math.floor(Math.random() * 3000)
      });
      recorders.set(Number(ch.uid), rec);
      channelMap.set(Number(ch.uid), ch);
      rec.start();
      started++;
      if (started % 20 === 0) log(`  已启动 ${started}/${channels.length}`);
      await tokenWait();   // 与原版笔误 gapOff 修正：离线房间也走令牌桶
    }
  }

  watchConfig();
  if (RAW_CONSUMER) { try { reloadChannels(); } catch (e) { log('[热加载] 初始同步失败: ' + e.message); } }
  setInterval(() => { for (const r of recorders.values()) r.healthCheck(); }, 60000);
  // 入库停滞监控：在播>0但超过阈值没有任何入站业务事件 → 日志+告警（每次停滞一次）。
  const INGEST_STALL_MS = Math.max(60000, Number(process.env.INGEST_STALL_MS) || 3 * 60 * 1000);
  let _ingestStallAlerted = false;
  setInterval(() => {
    try {
      const now = Date.now();
      const last = _lastIngestActivityAt || 0;
      const live = [...lastSnap.values()].filter(x => x.living === true).length;
      if (live > 0 && last > 0 && now - last > INGEST_STALL_MS) {
        if (!_ingestStallAlerted) {
          _ingestStallAlerted = true;
          const mins = Math.round((now - last) / 60000);
          log('[入库停滞] 在播 ' + live + ' 间，但已 ' + mins + ' 分钟没有任何入库事件（最后 ' + new Date(last).toLocaleString('zh-CN') + '）；检查 WS/HTTP/代理');
          try { pushAlert('入库停滞', '在播 ' + live + ' 间，但已 ' + mins + ' 分钟无任何入库事件\n最后入库: ' + new Date(last).toLocaleString('zh-CN')); } catch (_) {}
        }
      } else if (_ingestStallAlerted && (live === 0 || now - last <= INGEST_STALL_MS)) {
        _ingestStallAlerted = false;
        log('[入库停滞] 已恢复：在播 ' + live + ' 间，入库事件恢复');
      }
    } catch (_) {}
  }, 60000).unref?.();
  scheduleDailyGuardLevels();   // 每天 00:30 采舰队分级（之前被误删，已补回）
  snapshotLoop();
  if (RAW_CONSUMER) startRawConsumerLiteRehearsal();
  // 倒排 pending 本地合并（同一个连接、同一个写者，不抢锁）：pos-scheduler.js 以前写好了没人调用 → pending 只靠每小时 cron 抢锁合，抢不到就 database is locked 堆起来
  try { require('./lib/pos-scheduler').startPosScheduler(db, log); } catch (e) { log('[倒排] 调度启动失败: ' + (e && e.message || e)); }

  // 心跳日志：每 10 分钟一条，便于判断进程是否健康
  // （弹幕不写日志，安静时日志会「看起来」停了）
  setInterval(() => {
    try {
      const live = [...lastSnap.values()].filter(x => x.living).length;
      const mem = Math.round(process.memoryUsage().rss / 1024 / 1024);
      log(`[心跳] 连接 ${recorders.size} · 在播 ${live} · 场次 ${sessions.size} · 内存 ${mem}MB`);
    } catch (e) {}
  }, 600000);

  // 每周 WAL checkpoint：防止 -wal 无限增长（正常情况下自动 checkpoint 已够用）
  // 选周日 05:00，避开深夜舰长续费和白天高峰
  const msUntilWeekly = () => {
    const now = new Date();
    const next = new Date(now);
    next.setDate(now.getDate() + ((7 - now.getDay()) % 7 || 7));   // 下一个周日
    next.setHours(5, 0, 0, 0);
    return Math.max(60000, next.getTime() - now.getTime());
  };
  const weeklyWalCheckpoint = () => {
    try {
      const r = db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get();
      log(`[WAL] 每周 checkpoint 完成（busy=${r.busy} log=${r.log} checkpointed=${r.checkpointed}）`);
    } catch (e) { log('[WAL] checkpoint 失败: ' + e.message); }
    setTimeout(weeklyWalCheckpoint, msUntilWeekly());
  };   // ← weeklyWalCheckpoint 函数结束（之前漏了这个闭合）

  // 启动补齐：对「从没有过分级数据」的主播补采一次（避免一直显示 -1）
  setTimeout(async () => {
    try {
      const need = db.prepare(`
        SELECT c.uid, c.uname, c.room_id FROM channel c
        WHERE COALESCE(c.hidden,0)=0
          AND NOT EXISTS (
            SELECT 1 FROM guard_snapshot g WHERE g.uid=c.uid AND g.g1>=0
          )`).all();
      if (need.length) {
        log(`[舰队] 补齐 ${need.length} 个主播的分级数据`);
        for (const ch of need) {
          try {
            const g = await bili.guardInfo(ch.room_id, ch.uid, { levels: true, maxPages: 60 });
            if (g) {
              st.insertGuardSnap.run(ch.uid, Date.now(), g.g1, g.g2, g.g3, g.total);
              log(`[舰队] ${ch.uname} 总督${g.g1} 提督${g.g2} 舰长${g.g3} 总${g.total}`);
            }
          } catch (e) { log(`[舰队] ${ch.uname} 补齐失败: ${e.message}`); }
          await new Promise(r => setTimeout(r, 3000));   // 间隔 3 秒，避免突发
        }
        log('[舰队] 补齐完成');
      }
    } catch (e) { log('[舰队] 补齐任务异常: ' + e.message); }
  }, 120000);   // 启动 2 分钟后执行，避开建连高峰

  // 弹幕日级聚合：每天 00:20
  setTimeout(dmAggLoop, msUntilDmAgg());
  log(`[弹幕聚合] 下次 ${Math.round(msUntilDmAgg()/3600000)} 小时后（每天 00:20）`);

  // 粉丝监控：每 30 分钟
  setTimeout(fansMonitorLoop, 90 * 1000);   // 启动 90 秒后先跑一次
  log('[粉丝监控] 已启动（每 30 分钟）');

  // 每日全量粉丝采集：每天 06:10（不依赖开播）
  setTimeout(function loopDailyFans(){
    dailyFansSweep().catch(e => log('[每日粉丝] 异常: ' + e.message))
      .finally(() => setTimeout(loopDailyFans, msUntilDailyFans()));
  }, msUntilDailyFans());
  log(`[每日粉丝] 下次采集 ${Math.round(msUntilDailyFans()/3600000)} 小时后（每天 ${String(FANS_HOUR).padStart(2,"0")}:${FANS_MIN}）`);

  // 粉丝团抓取：每天 02:00（每页约 1 秒，全量约 36 分钟，基本不会失败）
  setTimeout(fanmedalLoop, msUntilFanmedal());
  log(`[粉丝团] 下次抓取 ${Math.round(msUntilFanmedal()/3600000)} 小时后（每天 ${FANMEDAL_HOUR}:00）`);
  setTimeout(weeklyWalCheckpoint, msUntilWeekly());
  // 粉丝采集延后 30 秒启动，避免和 WS 建连挤在一起
  // 首次启动：若从未采集过，30 秒后先跑一次；否则等到下一个 6:00
  let fansDone = false;
  try { fansDone = !!st.getMeta.get('fans_collected_at'); } catch (e) {}
  if (fansDone) {
    log(`[粉丝] 下次采集 ${Math.round(msUntilNextFansRun()/3600000)} 小时后（每天 ${FANS_HOUR}:00）`);
    setTimeout(extrasLoop, msUntilNextFansRun());
  } else {
    log('[粉丝] 首次启动，30 秒后采集一次');
    setTimeout(extrasLoop, 30000);
  }

  log('全部启动完成');

  // ===== 启动时主动对账：不再被动等事件 ===== 
  // 进程重启后内存里的 sessions/recorders 都空了，但 DB 里可能还有 status='live' 的场次。
  // 这里按 B站 live_status 一次性对齐：该沿用的沿用、该新建的新建、该收尾的收尾。
  setTimeout(async () => {
    try {
      const rows = db.prepare("SELECT session_id, uid, start_ms FROM live_session WHERE status='live'").all();
      const uids = channels.map(c => Number(c.uid));
      let batch = {};
      try { batch = await bili.batchStatus(uids); } catch (e) { log('[对账] 批量状态失败，跳过: ' + e.message); return; }
      let kept = 0, ended = 0, created = 0;
      for (const ch of channels) {
        const info = batch[String(ch.uid)];
        if (!info || info.live_status == null) continue;   // 接口没给这个房间，不动
        const isLive = Number(info.live_status) === 1;
        const dbRow = rows.find(r => Number(r.uid) === Number(ch.uid));
        if (isLive && dbRow) { kept++; continue; }
        if (isLive && !dbRow) {
          // 在播但库里没有场次 → 交给正常路径（事件来了会新建），这里只记日志
          created++;
          continue;
        }
        if (!isLive && dbRow) {
          // 不在播但库里还挂着 live → 收尾归档
          try {
            const endAt = Math.max(Date.now(), dbRow.start_ms + 60000);
            const _d2 = Math.max(1, Math.round((endAt - dbRow.start_ms) / 60000));
            st.endSession.run(endAt, _d2, dbRow.session_id);
            const ar = dbMod.archiveOnEnd(dbRow.session_id);
            ended++;
            log('[对账] 收尾 ' + ch.uname + ' 场次 ' + dbRow.session_id + (ar && ar.blocks ? (' 归档 ' + ar.blocks + ' 块') : ''));
          } catch (e) { log('[对账] 收尾失败 ' + dbRow.session_id + ': ' + e.message); }
        }
      }
      log('[对账] 完成：沿用 ' + kept + '，收尾 ' + ended + '，待建 ' + created);
    } catch (e) { log('[对账] 异常: ' + e.message); }
  }, 15000);
  // 清理上次异常退出留下的孤儿热区（已下播但未归档的场次）
  try {
    const swept = dbMod.sweepOrphans();
    const arc = swept.filter(function(x){ return x.blocks; });
    const drop = swept.filter(function(x){ return x.dropped; });
    if (arc.length) log('[归档] 补归档 ' + arc.length + ' 个孤儿场次: ' + arc.map(function(x){ return x.session + '(' + x.rows + '条)'; }).join(', '));
    if (drop.length) log('[归档] 清理空热区 ' + drop.length + ' 个');
  } catch (e) { log('[归档] 孤儿清理失败: ' + e.message); }
  if (!shuttingDown) {
    try { stopMaintenance = require('./lib/sqlite-maintenance').startMaintenance(dbMod, buffers, log); }
    catch (e) { log('[SQLite] 维护启动失败: ' + e.message); }
  }
}

function gracefulExit(reason) {
  if (shuttingDown) return;
  shuttingDown = true;
  try { stopMaintenance?.(); } catch (e) { log('[SQLite] 停止维护失败: ' + e.message); }
  log(`收到 ${reason}，刷盘并退出...`);
  const stoppedAt = Date.now();
  let ok = !HANDOFF_GATE;
  drainOffline();
  if (offlineRetry.length) ok = false;
  for (const rec of recorders.values()) { try { rec.stop(); } catch { ok = false; } }
  for (const uid of buffers.keys()) {
    try { flush(uid); } catch { ok = false; }
    if (buffers.get(uid)?.length) ok = false;
  }
  try {
    const flushed = dbMod.flushHot({ force: true });
    const status = dbMod.sqliteSnapshot(buffers);
    if (flushed.failed || flushed.reentrant || status.pending || status.buffered) ok = false;
  } catch (e) { ok = false; log('[退出] 热区刷盘失败: ' + e.message); }
  if (!ok) log('[退出] 写入尚未确认，交接标为失败');
  // 告诉新进程：旧进程已 flush + 停止接收（它据此决定缓冲里哪些要回放）
  try { fs.writeFileSync(ACK_FILE, JSON.stringify({ pid: process.pid, at: stoppedAt, ok })); } catch (e) {}
  // 清理 pidfile：只删自己的（交接场景下新进程可能已接管，不能删错）
  try {
    const j = JSON.parse(fs.readFileSync(PID_FILE, 'utf8'));
    if (j.pid === process.pid) fs.unlinkSync(PID_FILE);
    else log(`[交接] pidfile 已被新进程接管（${j.pid}），保留`);
  } catch (e) {}
  setTimeout(() => process.exit(0), 800);
}

process.on('SIGINT', () => gracefulExit('SIGINT'));
process.on('SIGTERM', () => gracefulExit('SIGTERM'));
// 交接信号：新进程连好在播房间后通知旧进程退出
process.on('SIGUSR2', () => gracefulExit('SIGUSR2(交接)'));

// ===== 采集/消费分离：消费者入口（RAW_CONSUMER=1）=====
let _rawLiteConsumer = null;
function startRawConsumerLiteRehearsal() {
  try {
    const mod = require('./lib/raw-consumer-lite.cjs');
    const parserMod = require('./lib/parser');
    _rawLiteConsumer = mod.createRawConsumerLite({
      db: db,
      consumerName: process.env.RAW_CONSUMER_NAME || 'index-main',
      pollMs: Number(process.env.RAW_CONSUMER_POLL_MS) || 200,
      leaseTtlMs: Number(process.env.RAW_CONSUMER_LEASE_TTL_MS) || 10000,
      parseMessage: parserMod.parseMessage,
      onEvent: onEvent,
      onRedPacket: onRedPacket,
      onOnline: onOnline,
      onLiveSignal: onLiveSignal,
      recFor: (uid) => recorders.get(Number(uid)),
      channelOf: (uid) => !!channelMap.get(Number(uid)),
      log: log
    });
    _rawLiteConsumer.start();
    log('[raw-consumer] 精简版 raw 消费者已启动 consumer=' + (process.env.RAW_CONSUMER_NAME || 'index-main'));
  } catch (e) { log('[raw-consumer] 启动失败: ' + (e && e.message || e)); }
}

main().catch(e => { log('FATAL', e.stack || e.message); process.exit(1); });