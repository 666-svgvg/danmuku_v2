// lib/db.js — SQLite 读写（使用 Node 内置 node:sqlite，无需编译）
const { DatabaseSync } = require('node:sqlite');
const path = require('path');

const DB_PATH = process.env.DB_PATH || path.join(__dirname, '..', '..', 'data', 'v2.db');
// 首次运行自动创建数据目录
try { require('fs').mkdirSync(path.dirname(DB_PATH), { recursive: true }); } catch (e) {}
const db = new DatabaseSync(DB_PATH);

// 【2026-12-12】WAL 文件大小上限 256MB。
// SQLite 默认会自动 checkpoint（把 WAL 写回主库），但**不会收缩 WAL 文件**——
// 曾经某次大量写入把 WAL 撑到 660MB，之后一直占着不释放。
// 设了 journal_size_limit 后，每次 checkpoint 完成会把 WAL 截断到这个上限以内。
// 256MB 的取值依据：正常运行时 WAL 只有 10~50MB，79 频道同时录的峰值约 50~100MB/分钟，
// 256MB 有充足余量，不会频繁截断。
try { db.exec('PRAGMA journal_size_limit = 268435456'); } catch (e) {}
db.exec('PRAGMA journal_mode = WAL');
db.exec('PRAGMA synchronous = NORMAL');
db.exec('PRAGMA busy_timeout = 20000');   // 并发时等锁 20 秒，别直接报 locked
db.exec('PRAGMA cache_size = -32000');    // 32MB 页缓存（默认 2MB），大幅减少磁盘 IO
db.exec('PRAGMA temp_store = MEMORY');    // 临时表走内存（DISTINCT/GROUP BY 提速）

// 可选/辅助表（空库也要存在，否则查询会报 no such table）
try {
  db.exec(`
  CREATE TABLE IF NOT EXISTS bwatch_daily (day TEXT, uid INTEGER, total REAL DEFAULT 0, gift REAL DEFAULT 0, guard REAL DEFAULT 0, sc REAL DEFAULT 0, unassigned REAL DEFAULT 0, payer_count INTEGER DEFAULT 0, duration_ms INTEGER DEFAULT 0, effective_ms INTEGER DEFAULT 0, blind_count INTEGER DEFAULT 0, blind_profit REAL DEFAULT 0);
  CREATE TABLE IF NOT EXISTS month_fix (month TEXT, uid INTEGER, delta REAL, computed_at INTEGER);
  CREATE TABLE IF NOT EXISTS stats_cache (k TEXT, v REAL, updated_ms INTEGER);
  CREATE TABLE IF NOT EXISTS pay_daily_user (day TEXT, uid INTEGER, flags INTEGER DEFAULT 0);
  CREATE TABLE IF NOT EXISTS dm_gap (id INTEGER, day TEXT, skey INTEGER, session_id TEXT, uid INTEGER, ts_ms INTEGER, official_price REAL, kind TEXT, applied INTEGER DEFAULT 0, note TEXT, created_at INTEGER);
  CREATE TABLE IF NOT EXISTS dm_missed (id INTEGER, session_id TEXT, uid INTEGER, uname TEXT, day TEXT, danmaku_count INTEGER DEFAULT 0, found_ms INTEGER, resolved INTEGER DEFAULT 0, note TEXT);
  CREATE TABLE IF NOT EXISTS sc_index (skey INTEGER, session_id TEXT, anchor_uid INTEGER, ts_ms INTEGER, uid INTEGER, uname TEXT, price REAL, message TEXT);
  `);
} catch (e) { console.error('[schema-extra]', e.message); }

// 首次运行自动建表（全部 CREATE TABLE IF NOT EXISTS，老库无影响）
try {
  const { SCHEMA_MAIN } = require('../../lib/schema-main');
  if (SCHEMA_MAIN) db.exec(SCHEMA_MAIN);
  const { SCHEMA } = require('../../lib/schema');
  if (SCHEMA) db.exec(SCHEMA);
} catch (e) { console.error('[schema] 建表失败:', e.message); }

// 【2026-12-12】红包 START 待补表：
// B站的 START 消息（带 awards 礼物清单）可能比 NEW（建红包记录）先到。
// 那时 dm_redpacket 还没有这一行，awards 写不进去就永久丢了。
// 这里先把 START 暂存，等 NEW 到达建好记录后立刻补回去（见 index.js）。
// 红包主表 / 中奖名单（schema.js 里没有，放到这里建）
db.exec(`
CREATE TABLE IF NOT EXISTS dm_redpacket (
  lot_id INTEGER PRIMARY KEY, skey INTEGER, uid INTEGER, uname TEXT, room INTEGER,
  kind TEXT, gift_name TEXT, price REAL, price_gold REAL,
  total_num INTEGER, award_num INTEGER, awards TEXT,
  winners TEXT, join_req INTEGER, danmu TEXT,
  ts_send INTEGER, ts_draw INTEGER, guard_deal TEXT,
  anchor_uid INTEGER, anchor_name TEXT, group_name TEXT
) WITHOUT ROWID`);
db.exec(`
CREATE TABLE IF NOT EXISTS dm_rp_winner (
  lot_id INTEGER NOT NULL, uid INTEGER NOT NULL,
  uname TEXT, gift_id INTEGER, gift_name TEXT,
  win_ts INTEGER, amount INTEGER DEFAULT 0, gift_coin INTEGER DEFAULT 0,
  PRIMARY KEY (lot_id, uid)
) WITHOUT ROWID`);
db.exec(`
CREATE TABLE IF NOT EXISTS rp_pending (
  lot_id  INTEGER PRIMARY KEY,
  ts_draw INTEGER,
  awards  TEXT,
  got_ms  INTEGER
) WITHOUT ROWID`);

db.exec(`
CREATE TABLE IF NOT EXISTS guard_snapshot (
  uid INTEGER NOT NULL,
  ts_ms INTEGER NOT NULL,
  g1 INTEGER DEFAULT 0,
  g2 INTEGER DEFAULT 0,
  g3 INTEGER DEFAULT 0,
  total INTEGER DEFAULT 0,
  PRIMARY KEY (uid, ts_ms)
)`);
db.exec('CREATE INDEX IF NOT EXISTS idx_guard_uid ON guard_snapshot(uid, ts_ms)');

/* 【2026-12-10】舰长名单按天存快照
   为什么带 day：回放历史场次要用「那一天的名册」，
   否则今天掉舰的人，昨天的弹幕会被错误显示成普通观众。
   查询：SELECT level FROM guard_member WHERE anchor_uid=? AND uid=? AND day<=? ORDER BY day DESC LIMIT 1 */
db.exec(`CREATE TABLE IF NOT EXISTS guard_member (
  anchor_uid INTEGER NOT NULL,
  uid        INTEGER NOT NULL,
  uname      TEXT,
  level      INTEGER NOT NULL,
  day        TEXT    NOT NULL,
  PRIMARY KEY (anchor_uid, uid, day)
) WITHOUT ROWID`);
db.exec('CREATE INDEX IF NOT EXISTS ix_gm_uid ON guard_member(uid, day)');

// 下播快照字段（必须在 prepare 前 ALTER，兼容已有库）
for (const col of ['end_guard_1', 'end_guard_2', 'end_guard_3', 'end_guard_total',
                   'end_fans', 'end_followers', 'end_snapshot_ms',
                   'duration_valid', 'duration_ledger',
                   'conc_area_ms', 'conc_covered_ms', 'conc_observed_ms',
                   'duration_invalid_ms', 'duration_seg_start_ms', 'duration_paused_since_ms',
                   'start_fans', 'start_guard_total', 'start_snapshot_ms']) {
  try { db.exec('ALTER TABLE live_session ADD COLUMN ' + col + ' INTEGER'); } catch (e) {}
}
try { db.exec("ALTER TABLE live_session ADD COLUMN start_fans_src TEXT"); } catch (e) {}
// dm_session_stat 缺失的旧列（新库 schema 里没有，按需补）
for (const col of ['gift_cnt', 'guard_cnt', 'sc_cnt']) {
  try { db.exec('ALTER TABLE dm_session_stat ADD COLUMN ' + col + ' INTEGER DEFAULT 0'); } catch (e) {}
}
for (const col of ['user_struct', 'top_gift', 'guard_list', 'rev_min']) {
  try { db.exec('ALTER TABLE dm_session_stat ADD COLUMN ' + col + ' TEXT'); } catch (e) {}
}

try { db.exec("UPDATE live_session SET duration_valid=1 WHERE duration_valid IS NULL"); } catch (e) {}

// 给 danmaku 加身份快照字段（用户当时的等级，不是最新状态）
// 只加两列，牌子名从 user 表 join（省空间：2 字节/条 vs 12 字节/条）
try { db.exec("ALTER TABLE dm_hot ADD COLUMN msg_id TEXT"); } catch (e) {}
try { db.exec("CREATE INDEX IF NOT EXISTS i_hot_msgid ON dm_hot(msg_id) WHERE msg_id IS NOT NULL"); } catch (e) {}
try { db.exec("ALTER TABLE danmaku ADD COLUMN guard_level INTEGER DEFAULT 0"); } catch (e) {}
try { db.exec("ALTER TABLE danmaku ADD COLUMN medal_level INTEGER DEFAULT 0"); } catch (e) {}
try { db.exec("ALTER TABLE danmaku ADD COLUMN medal_uid INTEGER DEFAULT 0"); } catch (e) {}
// medal_local: 1=本间牌子, 0=外站牌子（用于区分「本间粉丝」和「外来观众」）
try { db.exec("ALTER TABLE danmaku ADD COLUMN medal_local INTEGER DEFAULT 0"); } catch (e) {}

// 舰长去重视图：V1(GUARD_BUY) 与 V2(USER_TOAST_MSG) 是同一次上舰的两条消息
// 只保留 V2（有真实支付金额）；V1 仅在无对应 V2 时保留
try {
  db.exec(`DROP VIEW IF EXISTS v_guard_dedup`);
  db.exec(`CREATE VIEW v_guard_dedup AS
    SELECT d.* FROM danmaku d
    WHERE d.type = 3
      AND NOT EXISTS (
        SELECT 1 FROM danmaku v2
        WHERE v2.session_id = d.session_id
          AND v2.type = 3
          AND v2.uid = d.uid
          AND ABS(v2.ts_ms - d.ts_ms) <= 2000
          AND v2.extra LIKE '%"kind":"guard"%'
          AND d.extra NOT LIKE '%"kind":"guard"%'
      )`);
} catch (e) {}

// 牌子名映射：主播 uid → 牌子名（几百个，不随弹幕量增长）
// 本地计算的重合度缓存（抓完粉丝团后预计算，查询直接读）
try {
  db.exec(`CREATE TABLE IF NOT EXISTS overlap_cache_local (
    a_uid INTEGER NOT NULL,
    b_uid INTEGER NOT NULL,
    a_total INTEGER, b_total INTEGER,
    intersection INTEGER, shared_guard INTEGER,
    a_in_b REAL, b_in_a REAL,
    a_levels TEXT, b_levels TEXT,
    a_guard TEXT, b_guard TEXT,
    computed_at INTEGER,
    PRIMARY KEY (a_uid, b_uid)
  )`);
} catch (e) {}

// 粉丝团重合度全量快照（每天抓一次外部数据源，供本地查询）
try {
  db.exec(`CREATE TABLE IF NOT EXISTS fans_overlap_daily (
    a_room INTEGER NOT NULL,
    b_room INTEGER NOT NULL,
    a_total INTEGER, b_total INTEGER,
    intersection INTEGER, shared_guard INTEGER,
    a_in_b REAL, b_in_a REAL,
    a_levels TEXT, b_levels TEXT,
    a_guard TEXT, b_guard TEXT,
    snapshot_date TEXT,
    fetched_at INTEGER,
    PRIMARY KEY (a_room, b_room, snapshot_date)
  )`);
  db.exec("CREATE INDEX IF NOT EXISTS idx_fod_pair ON fans_overlap_daily(a_room, b_room, snapshot_date)");
} catch (e) {}

// 牌子名映射：一个主播可能改过牌子名，所以用 (anchor_uid, medal_name) 联合主键
// 保留历史名字，弹幕里只存 uid + 该条的时间戳，展示时按时间就近取名
try {
  db.exec(`CREATE TABLE IF NOT EXISTS medal_dict (
    anchor_uid INTEGER NOT NULL,
    medal_name TEXT NOT NULL,
    anchor_name TEXT,
    room_id INTEGER,
    first_seen INTEGER,
    last_seen INTEGER,
    PRIMARY KEY (anchor_uid, medal_name)
  )`);
} catch (e) {}
// 兼容旧表：补齐缺失字段（表已存在时 CREATE IF NOT EXISTS 不会加列）
try { db.exec("ALTER TABLE medal_dict ADD COLUMN anchor_name TEXT"); } catch (e) {}
try { db.exec("ALTER TABLE medal_dict ADD COLUMN room_id INTEGER"); } catch (e) {}
// 兼容旧表：补 medal_only 列（有牌子但没舰队）
try { db.exec("ALTER TABLE dm_daily_stat ADD COLUMN medal_only INTEGER DEFAULT 0"); } catch (e) {}
// owner_day：归属日 = 该场次的开播日期（跨日直播归到开播那天）
// 用于「场次口径」统计；day 仍是「事件实际发生日」，用于时间轴
try { db.exec("ALTER TABLE dm_daily_stat ADD COLUMN owner_day TEXT"); } catch (e) {}
try { db.exec("CREATE INDEX IF NOT EXISTS idx_ddstat_owner ON dm_daily_stat(owner_day, uid)"); } catch (e) {}

// 付费日级预聚合：解决「付费日报每次切换时间范围都要扫 200 万行弹幕」
// 按 (day, uid) 存，day = 场次开播日
try {
  db.exec(`CREATE TABLE IF NOT EXISTS pay_daily_stat (
    day TEXT NOT NULL,
    uid INTEGER NOT NULL,
    gift_users INTEGER DEFAULT 0,
    gift_cnt INTEGER DEFAULT 0,
    guard_users INTEGER DEFAULT 0,
    guard_lv1 INTEGER DEFAULT 0,
    guard_lv2 INTEGER DEFAULT 0,
    guard_lv3 INTEGER DEFAULT 0,
    sc_users INTEGER DEFAULT 0,
    sc_cnt INTEGER DEFAULT 0,
    gang_users INTEGER DEFAULT 0,
    gang_cnt INTEGER DEFAULT 0,
    pay_users INTEGER DEFAULT 0,
    PRIMARY KEY (day, uid)
  )`);
} catch (e) {}

// 【2026-12-13 新增】流水集中度：按 (主播, 月份) 存 Top1/5/10/1% 的付费占比
//   为什么要单独存表：算这个必须解码整月所有场的 dm_blob，单主播整月约 400ms，
//   全站 79 个主播就是几十秒 —— 绝不能放在接口里实时算。由定时任务每天算一次。
//   ⚠️ 只统计「真实直播场次」，off- 下播场次不纳入
//      （实测 461 个 off- 里只有 58 个有付费事件，数据太缺，硬算会让占比虚高）。
try {
  db.exec('CREATE TABLE IF NOT EXISTS pay_concentration (uid INTEGER NOT NULL, month TEXT NOT NULL, total_income REAL DEFAULT 0, payers INTEGER DEFAULT 0, top1_amt REAL DEFAULT 0, top5_amt REAL DEFAULT 0, top10_amt REAL DEFAULT 0, top1pct_amt REAL DEFAULT 0, top1pct_n INTEGER DEFAULT 0, top1_pct REAL DEFAULT 0, top5_pct REAL DEFAULT 0, top10_pct REAL DEFAULT 0, top1pct_pct REAL DEFAULT 0, sessions INTEGER DEFAULT 0, partial INTEGER DEFAULT 0, computed_ms INTEGER, PRIMARY KEY (uid, month))');
} catch (e) {}

// 弹幕发言集中度日聚合：每天每主播存「发言最多的前 20 名」
// 用途：算 Top1/Top5/Top10 占比（原始数据 5 万行，这张表只有几百行）
try {
  db.exec(`CREATE TABLE IF NOT EXISTS dm_top_daily (
    day TEXT NOT NULL,
    auid INTEGER NOT NULL,
    u INTEGER NOT NULL,
    n INTEGER NOT NULL,
    PRIMARY KEY (day, auid, u)
  )`);
} catch (e) {}

// 弹幕日级预聚合：解决「主播总览/月度页每次扫 200 万行弹幕」的性能问题
// 每天凌晨从上一天的 danmaku 聚合一次，之后查这张小表
try {
  db.exec(`CREATE TABLE IF NOT EXISTS dm_daily_stat (
    day TEXT NOT NULL,
    uid INTEGER NOT NULL,
    total INTEGER DEFAULT 0,
    captain INTEGER DEFAULT 0,
    admiral INTEGER DEFAULT 0,
    governor INTEGER DEFAULT 0,
    normal INTEGER DEFAULT 0,
    speakers INTEGER DEFAULT 0,
    medal_only INTEGER DEFAULT 0,
    PRIMARY KEY (day, uid)
  )`);
} catch (e) {}

// 粉丝数高频快照：每 30 分钟采一次，用于「粉丝监控」页的实时涨粉
// fans_daily 是日级（每天 00:40 一次），看不出日内变化，所以单独存一张
try {
  db.exec(`CREATE TABLE IF NOT EXISTS fans_snapshot (
    uid INTEGER NOT NULL,
    ts_ms INTEGER NOT NULL,
    fans INTEGER,
    guard_total INTEGER,
    PRIMARY KEY (uid, ts_ms)
  )`);
  db.exec("CREATE INDEX IF NOT EXISTS idx_fans_snap_uid_ts ON fans_snapshot(uid, ts_ms)");
} catch (e) {}

// 数据质量标记：full=完整采集，partial=早期不完整（12-02~12-06 部分主播未采到）
try { db.exec("ALTER TABLE live_session ADD COLUMN data_quality TEXT DEFAULT 'full'"); } catch (e) {}

try {
  db.exec("CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT)");
  // 粉丝团成员（每天凌晨抓取）
  db.exec(`CREATE TABLE IF NOT EXISTS fan_medal_member (
    target_uid INTEGER NOT NULL,
    uid INTEGER NOT NULL,
    name TEXT,
    level INTEGER DEFAULT 0,
    medal_name TEXT,
    guard_level INTEGER DEFAULT 0,
    score INTEGER DEFAULT 0,
    fetched_at INTEGER,
    PRIMARY KEY (target_uid, uid)
  )`);
  db.exec("CREATE INDEX IF NOT EXISTS idx_fmm_target ON fan_medal_member(target_uid)");
  // 抓取任务状态（记录每个主播最后一次抓取情况）
  db.exec(`CREATE TABLE IF NOT EXISTS fan_medal_sync (
    target_uid INTEGER PRIMARY KEY,
    total INTEGER DEFAULT 0,
    fetched INTEGER DEFAULT 0,
    started_at INTEGER,
    finished_at INTEGER,
    status TEXT
  )`);
} catch (e) {}

// 【2026-12-12】开播时刻的快照时间戳（配套 start_fans / start_guard_total）
try { db.exec('ALTER TABLE live_session ADD COLUMN start_snapshot_ms INTEGER'); } catch (e) {}

// 【2026-12-12】覆盖前快照表：每次用 dm_session_stat 覆盖 live_session 前先存旧值，方便回溯
try {
  db.exec(`CREATE TABLE IF NOT EXISTS live_session_guard_bak (
    session_id  TEXT PRIMARY KEY,
    old_guard   REAL, new_guard REAL,
    old_gift    REAL, new_gift  REAL,
    old_sc      REAL, new_sc    REAL,
    old_total   REAL, new_total REAL,
    src         TEXT,
    replaced_ms INTEGER
  )`);
} catch (e) {}

const st = {
  upsertUser: db.prepare(`INSERT INTO user (uid, uname, medal_name, medal_level, guard_level, last_seen_ms)
    VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(uid) DO UPDATE SET uname=excluded.uname, medal_name=excluded.medal_name,
      medal_level=excluded.medal_level, last_seen_ms=excluded.last_seen_ms`),

  getUserLvl: db.prepare('SELECT guard_level, medal_level FROM user WHERE uid=?'),
  // 【2026-12-12】这里原来 prepare 'INSERT INTO danmaku ...' —— 但**这条语句从来不会被真正使用**：
  // 本文件第 468 行会把它整个替换成写 dm_hot 的 hotRun（v2 用紧凑存储，不写 danmaku 大表）。
  // 而 db.prepare() 在加载时就会执行，一旦 danmaku 表不存在（v2 库里根本没有这张表），
  // 就会抛 no such table 导致进程直接起不来 —— 2026-12-12 重启录制器时就是这样挂掉的。
  // 改成 null 占位，去掉对 danmaku 表的依赖。
  insertDanmaku: null,

  incSession: db.prepare(`UPDATE live_session SET
    danmaku_count = danmaku_count + ?,
    interaction_count = interaction_count + ?,
    gift_income = gift_income + ?,
    guard_income = guard_income + ?,
    sc_income = sc_income + ?,
    total_income = total_income + ?
    WHERE session_id = ?`),

  // 【2026-12-12】下播后用 dm_session_stat 覆盖 live_session 前的快照表（可回溯）
  // 用：INSERT OR REPLACE INTO live_session_guard_bak
  bakGuard: db.prepare(`INSERT OR REPLACE INTO live_session_guard_bak
    (session_id, old_guard, new_guard, old_total, new_total, old_gift, new_gift, old_sc, new_sc, src, replaced_ms)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`),

  setGuard: db.prepare(`UPDATE live_session SET guard_income=?, total_income=?, gift_income=?, sc_income=? WHERE session_id=?`),

  getBakGuard: db.prepare(`SELECT old_guard, new_guard FROM live_session_guard_bak WHERE session_id=?`),


  // 【2026-12-12】红包入库：NEW/START/WINNER_LIST 三种事件各自更新同一行（按 lot_id）
  // 用 UPSERT：先到的那条插入，后来的那条只更新自己负责的字段，不覆盖已有值
  rpNew: db.prepare(`INSERT INTO dm_redpacket
    (lot_id, skey, uid, uname, room, kind, gift_name, price, total_num, ts_send, anchor_uid, anchor_name, awards, group_name)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(lot_id) DO UPDATE SET
      skey=excluded.skey, uid=excluded.uid, uname=excluded.uname, room=excluded.room,
      -- 【2026-12-12】kind / gift_name 只在有明确值时覆盖，避免 V1/V2 两条消息互相冲掉
      kind=CASE WHEN excluded.kind<>'' THEN excluded.kind ELSE dm_redpacket.kind END,
      gift_name=CASE WHEN excluded.gift_name<>'' THEN excluded.gift_name ELSE dm_redpacket.gift_name END,
      price=excluded.price,
      total_num=excluded.total_num, ts_send=excluded.ts_send, anchor_uid=excluded.anchor_uid,
      -- 【2026-12-12】主播名和礼物清单：之前完全没写，导致页面「主播」列显示 -、「内容」列显示 —
      anchor_name=COALESCE(NULLIF(excluded.anchor_name,''), dm_redpacket.anchor_name),
      awards=COALESCE(excluded.awards, dm_redpacket.awards),
      group_name=COALESCE(NULLIF(excluded.group_name,''), dm_redpacket.group_name)`),

  // 【2026-12-12 二次修】START（带 awards 礼物清单）比 NEW（建记录）先到时，
  // 纯 UPDATE 会更新 0 行 → 礼物清单永久丢失。
  // 实测：73 个缺 awards 的红包里 70 个中奖名单都在，证明 START 到了但没写进去。
  // 现在 START 同时写「待补表」rp_pending，NEW 到达时从待补表捞回来。
  rpStart: db.prepare(`UPDATE dm_redpacket SET ts_draw=? WHERE lot_id=?`),
  rpStartPending: db.prepare(`INSERT INTO rp_pending(lot_id, ts_draw, awards, got_ms)
    VALUES (?, ?, ?, ?)
    ON CONFLICT(lot_id) DO UPDATE SET
      ts_draw=COALESCE(excluded.ts_draw, rp_pending.ts_draw),
      awards=COALESCE(excluded.awards, rp_pending.awards)`),
  rpPendingGet: db.prepare(`SELECT ts_draw, awards FROM rp_pending WHERE lot_id=?`),
  rpPendingDel: db.prepare(`DELETE FROM rp_pending WHERE lot_id=?`),

  // 【2026-12-12】用 MAX 取大值：WINNER_LIST 有 V1/V2 两条，若后到的那条是残缺的，
  // 原来的直接赋值会把完整名单的份数覆盖成小值（实测 44 名额变成 30）。
  rpSum: db.prepare(`UPDATE dm_redpacket SET
    total_num=MAX(COALESCE(total_num,0), ?),
    award_num=MAX(COALESCE(award_num,0), ?) WHERE lot_id=?`),

  rpWinner: db.prepare(`INSERT INTO dm_rp_winner
    (lot_id, uid, uname, gift_id, gift_name, win_ts, amount, gift_coin)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(lot_id, uid) DO UPDATE SET
      uname=excluded.uname, win_ts=excluded.win_ts,
      amount=excluded.amount, gift_coin=excluded.gift_coin`),

  // group_name 从 config.json 透传：录制器传空值时保留库中已有分组（COALESCE），不把手工/管理页设的分组冲掉
  upsertChannel: db.prepare(`INSERT INTO channel (uid, uname, room_id, face_url, area, fans_count, attention, guard_total, is_living, group_name)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(uid) DO UPDATE SET uname=excluded.uname, room_id=excluded.room_id, face_url=excluded.face_url,
      area=excluded.area, fans_count=excluded.fans_count, attention=excluded.attention,
      guard_total=excluded.guard_total, is_living=excluded.is_living,
      group_name=COALESCE(NULLIF(excluded.group_name,''), channel.group_name)`),

  createSession: db.prepare(`INSERT OR IGNORE INTO live_session
    (session_id, uid, room_id, title, area, start_ms, status,
     start_fans, start_guard_total, start_snapshot_ms) VALUES (?, ?, ?, ?, ?, ?, 'live', ?, ?, ?)`),

  endSession: db.prepare(`UPDATE live_session SET end_ms=?, duration_min=?, status='ended' WHERE session_id=? AND status='live'`),

  invalidateDuration: db.prepare(`UPDATE live_session SET
    duration_valid=0, duration_ledger=COALESCE(duration_ledger,'') || ? WHERE session_id=?`),

  getChannel: db.prepare('SELECT uname, face_url, fans_count, guard_total FROM channel WHERE uid=?'),
  // 粉丝团成员
  insFanMember: db.prepare(`INSERT INTO fan_medal_member
    (target_uid,uid,name,level,medal_name,guard_level,score,fetched_at)
    VALUES (?,?,?,?,?,?,?,?)
    ON CONFLICT(target_uid,uid) DO UPDATE SET
      name=excluded.name, level=excluded.level, medal_name=excluded.medal_name,
      guard_level=excluded.guard_level, score=excluded.score, fetched_at=excluded.fetched_at`),
  delFanMember: db.prepare('DELETE FROM fan_medal_member WHERE target_uid=?'),
  setFanSync: db.prepare(`INSERT INTO fan_medal_sync
    (target_uid,total,fetched,started_at,finished_at,status) VALUES (?,?,?,?,?,?)
    ON CONFLICT(target_uid) DO UPDATE SET
      total=excluded.total, fetched=excluded.fetched,
      started_at=excluded.started_at, finished_at=excluded.finished_at, status=excluded.status`),
  getFanSync: db.prepare('SELECT * FROM fan_medal_sync WHERE target_uid=?'),

  setMedalDict: db.prepare(`INSERT INTO medal_dict (anchor_uid,medal_name,anchor_name,room_id,first_seen,last_seen)
    VALUES (?,?,?,?,?,?)
    ON CONFLICT(anchor_uid,medal_name) DO UPDATE SET
      last_seen=excluded.last_seen,
      anchor_name=COALESCE(excluded.anchor_name, medal_dict.anchor_name),
      room_id=COALESCE(excluded.room_id, medal_dict.room_id)`),

  insOverlapDaily: db.prepare(`INSERT INTO fans_overlap_daily
    (a_room,b_room,a_total,b_total,intersection,shared_guard,a_in_b,b_in_a,a_levels,b_levels,a_guard,b_guard,snapshot_date,fetched_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)
    ON CONFLICT(a_room,b_room,snapshot_date) DO UPDATE SET
      a_total=excluded.a_total, b_total=excluded.b_total,
      intersection=excluded.intersection, shared_guard=excluded.shared_guard,
      a_in_b=excluded.a_in_b, b_in_a=excluded.b_in_a,
      a_levels=excluded.a_levels, b_levels=excluded.b_levels,
      a_guard=excluded.a_guard, b_guard=excluded.b_guard,
      fetched_at=excluded.fetched_at`),

  insOverlapLocal: db.prepare(`INSERT INTO overlap_cache_local
    (a_uid,b_uid,a_total,b_total,intersection,shared_guard,a_in_b,b_in_a,a_levels,b_levels,a_guard,b_guard,computed_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)
    ON CONFLICT(a_uid,b_uid) DO UPDATE SET
      a_total=excluded.a_total, b_total=excluded.b_total,
      intersection=excluded.intersection, shared_guard=excluded.shared_guard,
      a_in_b=excluded.a_in_b, b_in_a=excluded.b_in_a,
      a_levels=excluded.a_levels, b_levels=excluded.b_levels,
      a_guard=excluded.a_guard, b_guard=excluded.b_guard,
      computed_at=excluded.computed_at`),

  insFansSnap: db.prepare('INSERT OR REPLACE INTO fans_snapshot (uid,ts_ms,fans,guard_total) VALUES (?,?,?,?)'),

  upsertDmDaily: db.prepare(`INSERT OR REPLACE INTO dm_daily_stat
    (day,uid,total,captain,admiral,governor,normal,speakers,medal_only,owner_day) VALUES (?,?,?,?,?,?,?,?,?,?)`),

  insDmTop: db.prepare('INSERT OR REPLACE INTO dm_top_daily (day,auid,u,n) VALUES (?,?,?,?)'),
  delDmTop: db.prepare('DELETE FROM dm_top_daily WHERE day=? AND auid=?'),

  upsertPayDaily: db.prepare(`INSERT OR REPLACE INTO pay_daily_stat
    (day,uid,gift_users,gift_cnt,guard_users,guard_lv1,guard_lv2,guard_lv3,sc_users,sc_cnt,gang_users,gang_cnt,pay_users)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`),

  setMeta: db.prepare('INSERT INTO meta (k,v) VALUES (?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v'),
  getMeta: db.prepare('SELECT v FROM meta WHERE k=?'),

  // 【2026-12-12】开播/下播取快照：粉丝数优先 fans_snapshot，舰长总数优先 guard_snapshot
  latestFans: db.prepare('SELECT fans, guard_total, ts_ms FROM fans_snapshot WHERE uid=? AND ts_ms<=? ORDER BY ts_ms DESC LIMIT 1'),
  latestGuard: db.prepare('SELECT g1, g2, g3, total, ts_ms FROM guard_snapshot WHERE uid=? AND ts_ms<=? ORDER BY ts_ms DESC LIMIT 1'),

  setEndSnapshot: db.prepare(`UPDATE live_session SET
    end_guard_1=?, end_guard_2=?, end_guard_3=?, end_guard_total=?,
    end_fans=?, end_followers=?, end_snapshot_ms=?
    WHERE session_id=?`),

  getOpenSession: db.prepare(`SELECT * FROM live_session WHERE uid=? AND status='live' ORDER BY start_ms DESC LIMIT 1`),

  insertSnapshot: db.prepare(`INSERT OR REPLACE INTO snapshot (uid, ts_ms, online, is_living, title) VALUES (?, ?, ?, ?, ?)`),
  insertSnapshotFull: db.prepare(`INSERT OR REPLACE INTO snapshot (uid, ts_ms, online, is_living, title, online_count, watched, popularity) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`),
  updateSessionTitle: db.prepare(`UPDATE live_session SET title=? WHERE session_id=?`),

  insertBlindBox: db.prepare(`INSERT INTO blind_box
    (session_id, uid, uname, ts_ms, box_gift_id, box_name, box_price, cost_yuan,
     revealed_gift, revealed_coin, revealed_yuan, profit_yuan, raw_extra, box_num)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`),

  upsertFans: db.prepare(`INSERT OR REPLACE INTO fans_daily
    (uid, date, fans_count, guard_1, guard_2, guard_3, pay_user_today, new_guard_today)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`),

  insertGuardSnap: db.prepare(`INSERT OR REPLACE INTO guard_snapshot (uid, ts_ms, g1, g2, g3, total)
    VALUES (?, ?, ?, ?, ?, ?)`),

  addPayUser: db.prepare(`INSERT OR IGNORE INTO event (session_id, ts_ms, kind, uid, payload) VALUES (?, ?, 'payer', ?, NULL)`),
  countPayer: db.prepare(`SELECT COUNT(DISTINCT uid) n FROM event WHERE session_id=? AND kind='payer'`),
  updatePayerCount: db.prepare(`UPDATE live_session SET pay_user_count=? WHERE session_id=?`)
};


// ===================================================================
// 紧凑存储接管弹幕落库
// ===================================================================
// 主站原本每条弹幕 INSERT 进 danmaku 表（318MB/天，6 个索引）。
// 这里把 st.insertDanmaku 换成一个「先缓冲、每 2 秒批量写 dm_hot」的对象，
// 调用方 index.js 完全不用改（它只调 .run(...)）。
// 下播时由 index.js 调 archiveOnEnd() 把热区压缩归档进 dm_blob。
const { ensureSkey, appendHot } = require("../../lib/store");
const { archiveSession, computeStats } = require("../../lib/archive");

const _skeyCache = new Map();      // session_id -> skey
let _pending = new Map();          // skey -> rows[]（flush 时会整体换新）
let _flushTimer = null;
const HOT_FLUSH_MS = 2000;

function skeyOf(sessionId) {
  const hit = _skeyCache.get(sessionId);
  if (hit) return hit;
  const row = db.prepare("SELECT uid, start_ms FROM live_session WHERE session_id=?").get(sessionId);
  let uid = row ? Number(row.uid) || 0 : 0;
  let startMs = row ? Number(row.start_ms) || 0 : 0;
  if (!uid || !startMs) {
    const p = String(sessionId).split("-");
    if (!uid && /^\d+$/.test(p[0])) uid = Number(p[0]);
    if (!startMs && /^\d+$/.test(p[1])) startMs = Number(p[1]);
  }
  const skey = ensureSkey(db, sessionId, uid, startMs || Date.now());
  _skeyCache.set(sessionId, skey);
  return skey;
}

// 缓冲一条弹幕；参数顺序与主站 insertDanmaku 完全一致
function hotRun(sessionId, uid, tsMs, relSec, type, text, color, size, mode, extra, userHash, msgId, guardLevel, medalLevel, medalUid, medalLocal) {
  // 离线场次（off-通道-日期）不进紧凑管线：
  // 这是「未开播时收到礼物」的兜底，每场通常只有 1~2 条，
  // 进 dd_blob 只会制造一堆空场次污染统计。
  // 礼物收入本身已由 index.js 的 incSession 记进 live_session，不会丢。
  if (String(sessionId).indexOf('off-') === 0) return;
  const skey = skeyOf(sessionId);
  let arr = _pending.get(skey);
  if (!arr) { arr = []; _pending.set(skey, arr); }
  arr.push({
    ts_ms: Number(tsMs) || Date.now(),
    uid: Number(uid) || 0,
    type: Number(type) || 1,
    text: text || "",
    extra: extra || null,
    color: color || "#ffffff",
    size: Number(size) || 25,
    mode: Number(mode) || 1,
    guard_level: Number(guardLevel) || 0,
    medal_level: Number(medalLevel) || 0,
    msg_id: msgId || null,          // [2026-12-16] 弹幕唯一 ID（dm_v2 id_str），用于去重
  });
  if (!_flushTimer) _flushTimer = setTimeout(flushHot, HOT_FLUSH_MS);
}

// 批量落热区；从 user 表补 uname / medal_name（弹幕事件里没有昵称）
function flushHot() {
  _flushTimer = null;
  if (!_pending.size) return;
  const batch = _pending;
  _pending = new Map();

  for (const [skey, rows] of batch) {
    try {
      const uids = [...new Set(rows.map(r => r.uid).filter(u => u > 0))];
      const info = new Map();
      for (let i = 0; i < uids.length; i += 500) {
        const part = uids.slice(i, i + 500);
        const ph = part.map(() => "?").join(",");
        for (const u of db.prepare("SELECT uid,uname,medal_name,medal_level,guard_level FROM user WHERE uid IN (" + ph + ")").all(...part)) {
          info.set(Number(u.uid), u);
        }
      }
      for (const r of rows) {
        const u = info.get(r.uid);
        if (u) {
          r.uname = u.uname || "";
          if (!r.medal_name) r.medal_name = u.medal_name || "";
          if (!r.medal_level) r.medal_level = Number(u.medal_level) || 0;
          if (!r.guard_level) r.guard_level = Number(u.guard_level) || 0;
        }
      }
      appendHot(db, skey, rows);
    } catch (e) {
      console.error("[热区] 写入失败 skey=" + skey + ": " + e.message);
    }
  }
}

/** 下播：先把该场次热区刷完，再压缩归档并算精确统计 */
function archiveOnEnd(sessionId) {
  flushHot();
  const skey = _skeyCache.get(sessionId) || skeyOf(sessionId);
  const r = archiveSession(db, skey, { finalize: true });
  _skeyCache.delete(sessionId);
  return r;
}

// 顶掉原来的 prepared statement，调用方 .run(...) 无需改动
st.insertDanmaku = { run: hotRun };

/**
 * 清理孤儿热区：直播已结束（或场次已不存在）但热区还有数据的场次
 * 场景：录到一半进程重启、手动补数据、测试残留。
 * 不清的话这些数据永远停在 dm_hot，既占地方又不会被统计。
 */
function sweepOrphans() {
  flushHot();
  const rows = db.prepare(
    "SELECT h.skey, s.session_id, s.start_ms" +
    " FROM (SELECT DISTINCT skey FROM dm_hot) h" +
    " LEFT JOIN session_map s ON s.skey=h.skey"
  ).all();
  const done = [];
  for (const r of rows) {
    if (!r.session_id) {   // 场次表里都没有，直接丢弃
      db.prepare("DELETE FROM dm_hot WHERE skey=?").run(r.skey);
      done.push({ skey: r.skey, dropped: true });
      continue;
    }
    const live = db.prepare("SELECT status FROM live_session WHERE session_id=?").get(r.session_id);
    if (live && live.status === 'live') continue;   // 还在播，跳过
    const n = db.prepare("SELECT COUNT(*) n FROM dm_hot WHERE skey=?").get(r.skey).n;
    if (n < 2) { db.prepare("DELETE FROM dm_hot WHERE skey=?").run(r.skey); done.push({ skey: r.skey, dropped: true }); continue; }
    try {
      const ar = archiveSession(db, r.skey, { finalize: true });
      done.push({ skey: r.skey, session: r.session_id, blocks: ar.blocks, rows: ar.rows });
    } catch (e) {
      done.push({ skey: r.skey, error: e.message });
    }
  }
  return done;
}

module.exports = { db, st, archiveOnEnd, flushHot, sweepOrphans };


// 【2026-12-10】写入当天舰长名单（按天快照，历史可回溯）
// members: [{uid, uname, level}]
function saveGuardMembers(db, anchorUid, members, day) {
  if (!members || !members.length) return 0;
  const d0 = day || new Date().toLocaleDateString('sv-SE');   // YYYY-MM-DD
  // 【只存变化，不存全量】每天全量存会无限膨胀（79主播×400人×365天≈690MB/年）
  // 规则：
  //   1) 这个人第一次出现 → 插一条（记录入列日期）
  //   2) 等级变了 → 插一条（记录变更日期），查询取 <= 某天的最后一条
  //   3) 等级没变 → 跳过（不占空间）
  const last = db.prepare(
    'SELECT level FROM guard_member WHERE anchor_uid=? AND uid=? ORDER BY day DESC LIMIT 1'
  );
  const ins = db.prepare(
    'INSERT INTO guard_member(anchor_uid, uid, uname, level, day) VALUES(?,?,?,?,?) ' +
    'ON CONFLICT(anchor_uid, uid, day) DO UPDATE SET level=excluded.level, uname=excluded.uname'
  );
  let n = 0;
  db.exec('BEGIN');
  try {
    for (const m of members) {
      if (!m || !m.uid) continue;
      const lv = Number(m.level) || 3;
      const prev = last.get(Number(anchorUid), Number(m.uid));
      if (prev && Number(prev.level) === lv) continue;   // 没变，跳过
      ins.run(Number(anchorUid), Number(m.uid), String(m.uname || ''), lv, d0);
      n++;
    }
    db.exec('COMMIT');
  } catch (e) {
    try { db.exec('ROLLBACK'); } catch (x) {}
  }
  return n;
}

// 查某人在某天是不是舰长（用于弹幕颜色）
// day 传场次开播那天，取 <= 该天的最近一次快照
function guardLevelAt(db, anchorUid, uid, day) {
  try {
    const r = db.prepare(
      'SELECT level FROM guard_member WHERE anchor_uid=? AND uid=? AND day<=? ' +
      'ORDER BY day DESC LIMIT 1'
    ).get(Number(anchorUid), Number(uid), String(day));
    return r ? Number(r.level) : 0;
  } catch (e) { return 0; }
}

module.exports.saveGuardMembers = saveGuardMembers;
module.exports.guardLevelAt = guardLevelAt;
