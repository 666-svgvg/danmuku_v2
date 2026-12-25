// lib/db.js — SQLite 读写（使用 Node 内置 node:sqlite，无需编译）
const { DatabaseSync } = require('node:sqlite');
const path = require('path');

const DB_PATH = process.env.DB_PATH || path.join(__dirname, '..', '..', 'data', 'v2.db');
// 首次运行自动创建数据目录
try { require('fs').mkdirSync(path.dirname(DB_PATH), { recursive: true }); } catch (e) {}
const db = new DatabaseSync(DB_PATH);

// WAL 文件大小上限 256MB。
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
// 新建的库直接开 auto_vacuum=INCREMENTAL（必须在建任何表之前设）：
//   删除/清理后空闲页可被 tools/运维/incremental-vacuum.js 小步回收。
//   老库保持原样（切换要整库 VACUUM 一次，见 tools/运维/auto-vacuum-convert.py）。
try {
  const _nTab = db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type='table'").get().n;
  if (!_nTab) { db.exec('PRAGMA auto_vacuum = INCREMENTAL'); db.exec('VACUUM'); }
} catch (e) {}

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

// 红包 START 待补表：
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

/* 舰长名单按天存快照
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
// dm_session_stat 的 7 个归档统计列统一由公共 schema 初始化（空库/旧库幂等）。
require('../../lib/schema').ensureSessionStatSchema(db);

try { db.exec("UPDATE live_session SET duration_valid=1 WHERE duration_valid IS NULL"); } catch (e) {}

// 给 danmaku 加身份快照字段（用户当时的等级，不是最新状态）
// 只加两列，牌子名从 user 表 join（省空间：2 字节/条 vs 12 字节/条）
require('../../lib/schema').ensureHotMessageIndex(db);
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

// 付费日级预聚合：解决「付费日报每次切换时间范围都要扫全量弹幕」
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

// 流水集中度：按 (主播, 月份) 存 Top1/5/10/1% 的付费占比
//   为什么要单独存表：算这个必须解码整月所有场的 dm_blob，单主播整月约 400ms，
//   全站 全部主播就是几十秒 —— 绝不能放在接口里实时算。由定时任务每天算一次。
//   ⚠️ 只统计「真实直播场次」，off- 下播场次不纳入
//      （多数 off- 场次里没有几个付费事件，数据太缺，硬算会让占比虚高）。
try {
  db.exec('CREATE TABLE IF NOT EXISTS pay_concentration (uid INTEGER NOT NULL, month TEXT NOT NULL, total_income REAL DEFAULT 0, payers INTEGER DEFAULT 0, top1_amt REAL DEFAULT 0, top5_amt REAL DEFAULT 0, top10_amt REAL DEFAULT 0, top1pct_amt REAL DEFAULT 0, top1pct_n INTEGER DEFAULT 0, top1_pct REAL DEFAULT 0, top5_pct REAL DEFAULT 0, top10_pct REAL DEFAULT 0, top1pct_pct REAL DEFAULT 0, sessions INTEGER DEFAULT 0, partial INTEGER DEFAULT 0, computed_ms INTEGER, PRIMARY KEY (uid, month))');
} catch (e) {}

// 弹幕发言集中度日聚合：每天每主播存「发言最多的前 20 名」
// 用途：算 Top1/Top5/Top10 占比（原始数据几万行，这张表只有几百行）
try {
  db.exec(`CREATE TABLE IF NOT EXISTS dm_top_daily (
    day TEXT NOT NULL,
    auid INTEGER NOT NULL,
    u INTEGER NOT NULL,
    n INTEGER NOT NULL,
    PRIMARY KEY (day, auid, u)
  )`);
} catch (e) {}

// 弹幕日级预聚合：解决「主播总览/月度页每次扫全量弹幕」的性能问题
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

// 数据质量标记：full=完整采集，partial=早期不完整（头几天部分主播未采到）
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

// 开播时刻的快照时间戳（配套 start_fans / start_guard_total）
try { db.exec('ALTER TABLE live_session ADD COLUMN start_snapshot_ms INTEGER'); } catch (e) {}

// 覆盖前快照表：每次用 dm_session_stat 覆盖 live_session 前先存旧值，方便回溯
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
  // 这里原来 prepare 'INSERT INTO danmaku ...' —— 但**这条语句从来不会被真正使用**：
  // 本文件第 468 行会把它整个替换成写 dm_hot 的 hotRun（v2 用紧凑存储，不写 danmaku 大表）。
  // 而 db.prepare() 在加载时就会执行，一旦 danmaku 表不存在（v2 库里根本没有这张表），
  // 就会抛 no such table 导致进程直接起不来 —— 重启录制器时就是这样挂掉的。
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

  // 下播后用 dm_session_stat 覆盖 live_session 前的快照表（可回溯）
  // 用：INSERT OR REPLACE INTO live_session_guard_bak
  bakGuard: db.prepare(`INSERT OR REPLACE INTO live_session_guard_bak
    (session_id, old_guard, new_guard, old_total, new_total, old_gift, new_gift, old_sc, new_sc, src, replaced_ms)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`),

  setGuard: db.prepare(`UPDATE live_session SET guard_income=?, total_income=?, gift_income=?, sc_income=? WHERE session_id=?`),

  getBakGuard: db.prepare(`SELECT old_guard, new_guard FROM live_session_guard_bak WHERE session_id=?`),


  // 红包入库：NEW/START/WINNER_LIST 三种事件各自更新同一行（按 lot_id）
  // 用 UPSERT：先到的那条插入，后来的那条只更新自己负责的字段，不覆盖已有值
  rpNew: db.prepare(`INSERT INTO dm_redpacket
    (lot_id, skey, uid, uname, room, kind, gift_name, price, total_num, ts_send, anchor_uid, anchor_name, awards, group_name)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(lot_id) DO UPDATE SET
      skey=excluded.skey, uid=excluded.uid, uname=excluded.uname, room=excluded.room,
      -- kind / gift_name 只在有明确值时覆盖，避免 V1/V2 两条消息互相冲掉
      kind=CASE WHEN excluded.kind<>'' THEN excluded.kind ELSE dm_redpacket.kind END,
      gift_name=CASE WHEN excluded.gift_name<>'' THEN excluded.gift_name ELSE dm_redpacket.gift_name END,
      price=excluded.price,
      total_num=excluded.total_num, ts_send=excluded.ts_send, anchor_uid=excluded.anchor_uid,
      -- 主播名和礼物清单：之前完全没写，导致页面「主播」列显示 -、「内容」列显示 —
      anchor_name=COALESCE(NULLIF(excluded.anchor_name,''), dm_redpacket.anchor_name),
      awards=COALESCE(excluded.awards, dm_redpacket.awards),
      group_name=COALESCE(NULLIF(excluded.group_name,''), dm_redpacket.group_name)`),

  // START（带 awards 礼物清单）比 NEW（建记录）先到时，
  // 纯 UPDATE 会更新 0 行 → 礼物清单永久丢失。
  // 缺 awards 的红包里，大多数中奖名单其实都在，证明 START 到了但没写进去。
  // 现在 START 同时写「待补表」rp_pending，NEW 到达时从待补表捞回来。
  rpStart: db.prepare(`UPDATE dm_redpacket SET ts_draw=? WHERE lot_id=?`),
  rpStartPending: db.prepare(`INSERT INTO rp_pending(lot_id, ts_draw, awards, got_ms)
    VALUES (?, ?, ?, ?)
    ON CONFLICT(lot_id) DO UPDATE SET
      ts_draw=COALESCE(excluded.ts_draw, rp_pending.ts_draw),
      awards=COALESCE(excluded.awards, rp_pending.awards)`),
  rpPendingGet: db.prepare(`SELECT ts_draw, awards FROM rp_pending WHERE lot_id=?`),
  rpPendingDel: db.prepare(`DELETE FROM rp_pending WHERE lot_id=?`),

  // 用 MAX 取大值：WINNER_LIST 有 V1/V2 两条，若后到的那条是残缺的，
  // 原来的直接赋值会把完整名单的份数覆盖成小值（比如 44 个名额被覆盖成 30）。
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

  // 开播/下播取快照：粉丝数优先 fans_snapshot，舰长总数优先 guard_snapshot
  latestFans: db.prepare('SELECT fans, guard_total, ts_ms FROM fans_snapshot WHERE uid=? AND ts_ms<=? ORDER BY ts_ms DESC LIMIT 1'),
  latestGuard: db.prepare('SELECT g1, g2, g3, total, ts_ms FROM guard_snapshot WHERE uid=? AND ts_ms<=? ORDER BY ts_ms DESC LIMIT 1'),

  setEndSnapshot: db.prepare(`UPDATE live_session SET
    end_guard_1=?, end_guard_2=?, end_guard_3=?, end_guard_total=?,
    end_fans=?, end_followers=?, end_snapshot_ms=?
    WHERE session_id=?`),

  getOpenSession: db.prepare(`SELECT * FROM live_session WHERE uid=? AND status='live' ORDER BY start_ms DESC LIMIT 1`),

  insertSnapshotFull: db.prepare(`INSERT OR REPLACE INTO snapshot (uid, ts_ms, online, is_living, online_count, watched, popularity) VALUES (?, ?, ?, ?, ?, ?, ?)`),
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
const { ensureSkey, appendHot, commitHotOutboxBatch, fillUserInfo } = require("../../lib/store");
const { archiveSession, computeStats } = require("../../lib/archive");
const hotOutbox = require("./hot-outbox");
hotOutbox.ensureSchema(db);

const _skeyCache = new Map();      // session_id -> skey
let _pending = new Map();          // skey -> [{ batchId?, rows, sessionId? }]（按工作项顺序 flush）
let _flushTimer = null;
let _flushTimerDue = 0;
let _flushingHot = false;
const HOT_FLUSH_MS = 2000;
// 热区写失败不丢数据：先按 skey 重新排队，再按 250ms → 30s 封顶退避持续重试。
// attempts 只用于退避和可观测，不设置“放弃重试”的阈值（否则恢复后无法补归档）。
const HOT_RETRY_BASE_MS = 250;
const HOT_RETRY_MAX_MS = 30000;
let _retryState = new Map();     // skey -> { attempts, nextAt, lastError }
const _queuedMsgIds = new Map(); // 按场次及 ID 计数。
const msgKey = (skey, mid) => JSON.stringify([skey, String(mid)]);
function holdMsgId(id) { _queuedMsgIds.set(id, (_queuedMsgIds.get(id) || 0) + 1); }
function releaseMsgId(id) {
  const n = _queuedMsgIds.get(id) || 0;
  if (n <= 1) _queuedMsgIds.delete(id); else _queuedMsgIds.set(id, n - 1);
}
let _deferredArchives = new Map(); // session_id -> { skey, attempts, nextAt, lastError }
let _outboxQueued = new Map();     // batch_id -> { skey, sessionId, rowCount }，防显式恢复重复入队
const sqliteMetrics = require('../../lib/sqlite-metrics');
const metrics = sqliteMetrics.counters;
for (const k of ['hotRetryRecoveredBatches', 'hotRetryRecoveredRows', 'hotRetryDuplicateRows',
                 'archiveDeferred', 'archiveDeferredCompleted', 'outboxQueueErrors']) {
  if (typeof metrics[k] !== 'number') metrics[k] = 0;
}
function retryDelay(attempt) {
  const a = Math.max(1, Number(attempt) || 1);
  return Math.min(HOT_RETRY_MAX_MS, HOT_RETRY_BASE_MS * (2 ** Math.min(30, a - 1)));
}
function clearFlushTimer() {
  if (_flushTimer) clearTimeout(_flushTimer);
  _flushTimer = null;
  _flushTimerDue = 0;
}
function armFlushTimer(delay) {
  const ms = Math.max(1, Math.ceil(Number(delay) || 0));
  const due = Date.now() + ms;
  if (_flushTimer) {
    if (_flushTimerDue <= due) return;
    clearTimeout(_flushTimer);
  }
  _flushTimerDue = due;
  _flushTimer = setTimeout(() => {
    _flushTimer = null;
    _flushTimerDue = 0;
    flushHot();
  }, ms);
  // 不在无人等待的进程（尤其是工具/回归脚本）里把事件循环钉死。
  if (_flushTimer.unref) _flushTimer.unref();
}
function nextWakeAt() {
  const now = Date.now();
  let due = Infinity;
  for (const [skey, rows] of _pending) {
    if (!rows.length) continue;
    const s = _retryState.get(skey);
    due = Math.min(due, s ? s.nextAt : now + HOT_FLUSH_MS);
  }
  for (const d of _deferredArchives.values()) {
    if (_pending.has(d.skey)) continue;
    due = Math.min(due, d.nextAt || now);
  }
  return due;
}
function scheduleNext() {
  const due = nextWakeAt();
  if (Number.isFinite(due)) armFlushTimer(due - Date.now());
}
function ensureDeferredArchive(sessionId, skey) {
  let d = _deferredArchives.get(sessionId);
  if (!d) {
    d = { skey, attempts: 0, nextAt: 0, lastError: null };
    _deferredArchives.set(sessionId, d);
    metrics.archiveDeferred++;
  }
  return d;
}
function deferArchiveFailure(sessionId, skey, e) {
  const d = ensureDeferredArchive(sessionId, skey);
  d.attempts = (d.attempts || 0) + 1;
  d.nextAt = Date.now() + retryDelay(d.attempts);
  d.lastError = String(e && e.message || e);
  return d;
}
function sqliteSnapshot(buffers) {
  const pendingView = new Map();
  for (const [skey, list] of _pending) {
    pendingView.set(skey, { length: list.reduce((n, item) => n + item.rows.length, 0) });
  }
  const out = sqliteMetrics.snapshot(db, buffers, pendingView);
  // SQL 含已入队和仅持久化的行，内存仅另加旧入口的记录。
  let legacy = 0;
  for (const list of _pending.values()) for (const item of list) if (!item.batchId) legacy += item.rows.length;
  const durable = db.prepare('SELECT COUNT(*) AS n FROM dm_hot_outbox_rows').get().n;
  out.pending = legacy + Number(durable);
  out.pendingPeak = metrics.pendingPeak = Math.max(metrics.pendingPeak, out.pending);
  let retryBatches = 0, retryRows = 0, maxAttempts = 0, nextRetryAt = null;
  for (const [skey, s] of _retryState) {
    const rows = _pending.get(skey);
    if (!rows || !rows.length) continue;
    retryBatches++;
    for (const item of rows) retryRows += item.rows.length;
    maxAttempts = Math.max(maxAttempts, s.attempts || 0);
    if (nextRetryAt === null || s.nextAt < nextRetryAt) nextRetryAt = s.nextAt;
  }
  let nextArchiveAt = null;
  for (const d of _deferredArchives.values()) {
    if (_pending.has(d.skey)) continue;
    const t = d.nextAt || 0;
    if (nextArchiveAt === null || t < nextArchiveAt) nextArchiveAt = t;
  }
  out.hotRetry = {
    queuedBatches: retryBatches,
    queuedRows: retryRows,
    maxAttempts,
    nextRetryAt,
    deferredArchives: _deferredArchives.size,
    nextArchiveAt,
    baseDelayMs: HOT_RETRY_BASE_MS,
    maxDelayMs: HOT_RETRY_MAX_MS,
    recoveredBatches: metrics.hotRetryRecoveredBatches,
    recoveredRows: metrics.hotRetryRecoveredRows,
    duplicateRows: metrics.hotRetryDuplicateRows,
    outboxQueuedBatches: _outboxQueued.size
  };
  return out;
}
function measuredArchive(key) {
  try { return archiveSession(db, key, { finalize: true }); }
  catch (e) { metrics.archiveErrors++; throw e; }
}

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
  const mid = (msgId === null || msgId === undefined || msgId === '') ? null : String(msgId);
  // 失败批次留在内存等待重试时不在 dm_hot 里；这里补住“已排队未落盘”的去重窗口。
  const skey = skeyOf(sessionId);
  if (mid && _queuedMsgIds.has(msgKey(skey, mid))) { metrics.hotRetryDuplicateRows++; return; }
  let arr = _pending.get(skey);
  if (!arr) { arr = []; _pending.set(skey, arr); }
  const legacyRow = {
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
    msg_id: mid,                     // 弹幕唯一 ID（dm_v2 id_str），用于去重
  };
  const tail = arr[arr.length - 1];
  if (tail && !tail.batchId) tail.rows.push(legacyRow);
  else arr.push({ rows: [legacyRow] });
  if (mid) holdMsgId(msgKey(skey, mid));
  armFlushTimer(HOT_FLUSH_MS);
}



// 为新持久批次建一个独立的内存工作项；旧 hotRun 行仍是无 batchId 的工作项。
// 它只接纳未确认 UUID；若恢复途中已有同 UUID 在队列里，不重复拷贝。
function enqueueOutboxBatch(meta) {
  const batchId = meta.batchId || meta.batch_id;
  if (!batchId) throw new Error("hot outbox batch_id missing");
  if (_outboxQueued.has(batchId)) return null;
  const done = db.prepare("SELECT 1 FROM dm_hot_outbox_done WHERE batch_id=?").get(batchId);
  if (done) return null;
  const rows = new Array(meta.rows.length);
  for (let i = 0; i < rows.length; i++) rows[i] = { ...meta.rows[i] };
  const skey = skeyOf(meta.sessionId);
  const work = { batchId, rows, rowCount: rows.length };
  _outboxQueued.set(batchId, { skey, sessionId: meta.sessionId, rowCount: rows.length, rows });
  for (const r of rows) if (r.msg_id) holdMsgId(msgKey(skey, r.msg_id));
  let queue = _pending.get(skey);
  if (!queue) { queue = []; _pending.set(skey, queue); }
  queue.push(work);
  return work.batchId;
}

// 按入队先后逐项交付；旧行与 UUID 批次都不越过同一 skey 的失败项。
function nextWorkItem(skey, force, now) {
  const list = _pending.get(skey);
  if (!list || !list.length) return null;
  const state = _retryState.get(skey);
  if (!force && state && state.nextAt > now) return null;
  const item = list[0];
  return { ...item, rows: item.rows.slice() };
}

function retireAcknowledged(id) {
  const info = _outboxQueued.get(id);
  if (!info) return;
  _outboxQueued.delete(id);
  for (const row of info.rows) if (row.msg_id) releaseMsgId(msgKey(info.skey, row.msg_id));
}
/**
 * 同步持久化原始 insDanmakuTx 行并按场次入队。此函数单独 COMMIT；成功后
 * 即使热区尚未落盘、进程马上崩溃，也能由显式恢复找回。持久化抛错时队列完全未变，
 * 调用者可保留原始行重试。持久化成功后不抛异常（入队异常记录在返回对象）。
 * 空数组 no-op；off-* 场次保持旧行为、不入 outbox。
 */
function persistHotBatch(rows) { return persistBatch(rows, false); }
function persistOfflineBatch(rows) {
  if (!Array.isArray(rows) || rows.some(r => !r?.session_id?.startsWith("off-"))) throw new TypeError("expected offline rows");
  return persistBatch(rows, true);
}
function persistBatch(rows, offline) {
  const result = { batchIds: [], batches: [], persistedRows: 0, queuedRows: 0, offRows: 0,
    failed: 0, errors: [], remaining: 0 };
  if (!Array.isArray(rows)) throw new TypeError("persistHotBatch rows must be an Array");
  if (!rows.length) { result.remaining = Number(hotOutbox.pendingBatchCount(db)); return result; }
  // 先做所有行的规范化/会话分组；这里抛错尚未写盘，由调用者保留。
  const bySession = new Map();
  for (const raw of rows) {
    if (!raw || typeof raw !== "object") throw new TypeError("hot row must be an object");
    if (typeof raw.session_id !== "string" || !raw.session_id) throw new TypeError("hot row session_id required");
    const norm = hotOutbox.normalizeHotRow(raw);
    if (!offline && raw.session_id.indexOf("off-") === 0) { result.offRows++; continue; }
    let g = bySession.get(raw.session_id);
    if (!g) {
      let uid = 0, startMs = 0;
      const session = db.prepare("SELECT uid, start_ms FROM live_session WHERE session_id=?").get(raw.session_id);
      if (session) { uid = Number(session.uid) || 0; startMs = Number(session.start_ms) || 0; }
      if (!uid || !startMs) {
        const p = raw.session_id.split("-");
        if (!uid && /^\d+$/.test(p[0])) uid = Number(p[0]);
        if (!startMs && /^\d+$/.test(p[1])) startMs = Number(p[1]);
      }
      g = { sessionId: raw.session_id, uid, startMs: startMs || Date.now(), rows: [] };
      bySession.set(raw.session_id, g);
    }
    g.rows.push(norm);
  }
  if (bySession.size) {
    const manifests = hotOutbox.persistHotOutbox(db, Array.from(bySession.values()));
    result.batches = manifests.map(m => ({ ...m }));
    result.batchIds = manifests.map(m => m.batchId);
    result.persistedRows = manifests.reduce((n, m) => n + m.rowCount, 0);
  }
  // 从这一行开始：持久化已确认。入队、内存登记/定时器异常绝不可向外抛出。
  try {
    for (const m of result.batches) {
      try {
        const g = bySession.get(m.sessionId);
        const work = { batchId: m.batchId, sessionId: m.sessionId, rows: g.rows.map(r => ({ ...r })) };
        const id = enqueueOutboxBatch(work);
        if (id) {
          result.queuedRows += m.rowCount;
          armFlushTimer(HOT_FLUSH_MS);
        }
      } catch (e) {
        result.failed++;
        result.errors.push({ batchId: m.batchId, error: String(e && e.message || e) });
        metrics.outboxQueueErrors++;
        console.error("[热区] 持久批次已落盘但入队失败 batch=" + m.batchId + ", 可显式恢复: " + e.message);
      }
    }
    result.remaining = Number(hotOutbox.pendingBatchCount(db));
  } catch (e) {
    metrics.outboxQueueErrors++;
    result.failed++;
    result.errors.push({ error: String(e && e.message || e) });
    console.error("[热区] 持久批次入队后检查失败: " + e.message);
    try { result.remaining = Number(hotOutbox.pendingBatchCount(db)); } catch (_) {}
  }
  return result;
}

/**
 * 仅由入口显式调用。恢复所有尚未确认的 UUID 批次、保留其原顺序；
 * 同 UUID 已在内存队列则不重复加入。不调用 flushHot（由调用方/重试调度决定）。
 */
function recoverHotBatches() {
  const result = { recoveredBatches: 0, recoveredRows: 0, alreadyQueued: 0, failed: 0, errors: [], remaining: 0 };
  let batches = [];
  try { batches = hotOutbox.loadPendingOutbox(db); }
  catch (e) {
    result.failed++; result.errors.push(String(e && e.message || e));
    return Object.assign(result, { remaining: 0 });
  }
  for (const meta of batches) {
    try {
      const b = { batchId: meta.batch_id, sessionId: meta.session_id, rows: meta.rows };
      if (_outboxQueued.has(b.batchId)) { result.alreadyQueued++; continue; }
      if (enqueueOutboxBatch(b)) { result.recoveredBatches++; result.recoveredRows += meta.rows.length; }
    } catch (e) {
      result.failed++; result.errors.push(String(e && e.message || e));
      metrics.outboxQueueErrors++;
    }
  }
  try { result.remaining = Number(hotOutbox.pendingBatchCount(db)); } catch (_) {}
  return result;
}

// 遗留非持久行的 msg_id 去重；持久 UUID 批次在 SQLite 提交事务中逐行检查。
function dropCommittedDuplicates(skey, rows) {
  const ids = [];
  const seen = new Set();
  for (const r of rows) {
    if (!r.msg_id) continue;
    const mid = String(r.msg_id);
    if (!seen.has(mid)) { seen.add(mid); ids.push(mid); }
  }
  if (!ids.length) return rows;
  const existing = new Set();
  for (let i = 0; i < ids.length; i += 400) {
    const part = ids.slice(i, i + 400);
    const ph = part.map(() => "?").join(",");
    for (const x of db.prepare("SELECT msg_id FROM dm_hot WHERE skey=? AND msg_id IN (" + ph + ") UNION SELECT msg_id FROM dm_archived_msg_id WHERE skey=? AND msg_id IN (" + ph + ")").all(skey, ...part, skey, ...part)) {
      existing.add(String(x.msg_id));
    }
  }
  if (!existing.size) return rows;
  const out = [];
  for (const r of rows) {
    if (r.msg_id && existing.has(String(r.msg_id))) {
      metrics.hotRetryDuplicateRows++;
    } else out.push(r);
  }
  return out;
}

// 批量落热区：旧行仍可合批；每个持久 UUID 批次各自在事务中提交并写确认。
function flushHot(opts) {
  const force = !!(opts && opts.force);
  if (_flushingHot) return { attempted: 0, written: 0, failed: 0, reentrant: true };
  clearFlushTimer();
  if (!_pending.size && !_deferredArchives.size) return { attempted: 0, written: 0, failed: 0 };
  _flushingHot = true;
  const now = Date.now();
  let attempted = 0, written = 0, failed = 0;
  try {
    let pendingRows = 0;
    for (const list of _pending.values()) {
      for (const item of list) pendingRows += item.rows.length;
    }
    metrics.pendingPeak = Math.max(metrics.pendingPeak, pendingRows);
    for (const skey of Array.from(_pending.keys())) {
      while (true) {
        const item = nextWorkItem(skey, force, now);
        if (!item) break;
        const list = _pending.get(skey);
        if (!list || !list.length) { _pending.delete(skey); break; }
        const isOutbox = !!item.batchId;
        // 工作项交付给提交函数前先从内存计划中取出。成功后不再回填；失败只回填未确认项。
        list.splice(0, 1);
        if (!list.length) _pending.delete(skey);
        attempted++;
        let rowsToWrite = item.rows;
        let count = 0, skipped = 0;
        let settled = false; // 事务 COMMIT / 旧 appendHot 已成功，后续异常绝不可回填
        try {
          if (isOutbox) {
            const started = performance.now();
            let receipt;
            try { receipt = commitHotOutboxBatch(db, item.batchId); }
            finally { metrics.writeMaxMs = Math.max(metrics.writeMaxMs, performance.now() - started); }
            settled = true;
            count = receipt.count;
            skipped = receipt.skipped;
            // COMMIT 成功；后续记账/清理 JSDoc 下均不得把该批次或任何替代行重新入队。
            written += count;
            metrics.written += count;
            metrics.hotRetryDuplicateRows += skipped;
            if (count) { metrics.batches++; }
            retireAcknowledged(item.batchId);
            const prev = _retryState.get(skey);
          if (prev) { metrics.hotRetryRecoveredBatches++; metrics.hotRetryRecoveredRows += count; _retryState.delete(skey); }
            continue;
          }
        rowsToWrite = dropCommittedDuplicates(skey, item.rows);
        if (rowsToWrite.length !== item.rows.length) {
          const kept = new Set(rowsToWrite);
          for (const r of item.rows) if (r.msg_id && !kept.has(r)) releaseMsgId(msgKey(skey, r.msg_id));
        }
        if (!rowsToWrite.length) {
          if (_retryState.delete(skey)) metrics.hotRetryRecoveredBatches++;
          continue;
        }
          fillUserInfo(db, rowsToWrite);
          const started = performance.now();
          try { count = appendHot(db, skey, rowsToWrite); }
          finally { metrics.writeMaxMs = Math.max(metrics.writeMaxMs, performance.now() - started); }
          settled = true;
        } catch (e) {
          if (settled) {
            // 已提交成功，只记录记账异常；不能再建临时批次/回填，否则会重复。
            metrics.flushErrors++;
            console.error("[热区] 提交后记账异常（不重试已确认批次）: " + e.message);
            continue;
          }
          failed++;
          metrics.failedBatches++;
          metrics.failedRows += rowsToWrite.length;
          let state = _retryState.get(skey);
          if (!state) { state = { attempts: 0, nextAt: 0, lastError: null }; _retryState.set(skey, state); }
          state.attempts++;
          state.lastError = String(e && e.message || e);
          state.nextAt = Date.now() + retryDelay(state.attempts);
          const newer = _pending.get(skey) || [];
          // 只回填失败的未确认项，置于同 skey 的新项之前；批次边界和内部原始顺序都保持。
          const failedItems = isOutbox
            ? [{ batchId: item.batchId, sessionId: item.sessionId, rows: item.rows.map(r => ({ ...r })) }]
            : [{ rows: rowsToWrite.slice() }];
          _pending.set(skey, failedItems.concat(newer));
          console.error("[热区] 写入失败 skey=" + skey + "（第" + state.attempts + "次）: " + e.message);
          break; // 同 skey 后续项不能越过失败项；其他 skey 仍可推进。
        }
        // 旧 appendHot 已提交才做记账/清 msg_id；此后不得再入队。
        written += count;
        metrics.written += count;
        metrics.batches++;
        for (const r of rowsToWrite) if (r.msg_id) releaseMsgId(msgKey(skey, r.msg_id));
        const prev = _retryState.get(skey);
        if (prev) {
          metrics.hotRetryRecoveredBatches++;
          metrics.hotRetryRecoveredRows += count;
          _retryState.delete(skey);
        }
      }
    }
    drainDeferredArchives(force);
  } finally {
    _flushingHot = false;
    scheduleNext();
  }
  return { attempted, written, failed };
}

function hasPendingOutbox(sessionId) {
  try { return !!db.prepare("SELECT 1 FROM dm_hot_outbox WHERE session_id=? LIMIT 1").get(sessionId); }
  catch (e) { return true; } // 检查失败时宁可不归档
}

// 下播时若该 skey 还有失败重试中的数据，先只登记“待补归档”；等热区真正写成功后
// 由 flushHot 尾部自动 finalize，绝不能先把旧行归档成半场统计。
function drainDeferredArchives(force) {
  const now = Date.now();
  for (const [sessionId, d] of Array.from(_deferredArchives)) {
    const rows = _pending.get(d.skey);
    if (rows && rows.length) continue;
    if (hasPendingOutbox(sessionId)) {
      deferArchiveFailure(sessionId, d.skey, new Error("outbox 待恢复"));
      continue;
    }
    if (!force && d.nextAt && d.nextAt > now) continue;
    try {
      measuredArchive(d.skey);
      _deferredArchives.delete(sessionId);
      _skeyCache.delete(sessionId);
      metrics.archiveDeferredCompleted++;
    } catch (e) {
      deferArchiveFailure(sessionId, d.skey, e);
      console.error("[热区] 延后归档失败 session=" + sessionId + ": " + e.message);
    }
  }
}

/** 下播：先把该场次热区刷完，再压缩归档并算精确统计 */
function archiveOnEnd(sessionId) {
  flushHot();
  const skey = _skeyCache.get(sessionId) || skeyOf(sessionId);
  const waiting = _pending.get(skey);
  const durablePending = hasPendingOutbox(sessionId);
  if ((waiting && waiting.length) || durablePending) {
    const d = ensureDeferredArchive(sessionId, skey);
    d.nextAt = 0;
    scheduleNext();
    let waitingRows = waiting ? waiting.filter(x => !x.batchId).reduce((n, item) => n + item.rows.length, 0) : 0;
    if (durablePending) {
      try { waitingRows += Number(db.prepare("SELECT COUNT(*) n FROM dm_hot_outbox_rows WHERE batch_id IN (SELECT batch_id FROM dm_hot_outbox WHERE session_id=?)").get(sessionId).n) || 0; } catch (_) {}
    }
    const err = new Error("热区待重试，延后归档 session=" + sessionId + " skey=" + skey +
      " pending=" + waitingRows);
    err.code = "HOT_PENDING";
    err.skey = skey;
    err.pendingRows = waitingRows;
    throw err;
  }
  try {
    const r = measuredArchive(skey);
    _skeyCache.delete(sessionId);
    if (_deferredArchives.delete(sessionId)) metrics.archiveDeferredCompleted++;
    return r;
  } catch (e) {
    // archiveSession 未提交会保留 dm_hot；同样有限退避，恢复后自动补 finalize。
    deferArchiveFailure(sessionId, skey, e);
    scheduleNext();
    throw e;
  }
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
    if (!r.session_id) {   // 没有映射无法归档：保留原行，交人工/后续映射修复，绝不删除
      done.push({ skey: r.skey, kept: true, reason: 'unmapped' });
      continue;
    }
    const live = db.prepare("SELECT status FROM live_session WHERE session_id=?").get(r.session_id);
    if (live && live.status === 'live') continue;   // 还在播，跳过
    if (_pending.has(r.skey) && _pending.get(r.skey).length) {
      // 该场还有失败待重试行：只跳过并登记待补归档，防止旧行被提前封口成半场。
      ensureDeferredArchive(r.session_id, r.skey).nextAt = 0;
      done.push({ skey: r.skey, session: r.session_id, skipped: true, reason: 'retry-pending' });
      continue;
    }
    try {
      const ar = measuredArchive(r.skey);
      _skeyCache.delete(r.session_id);
      if (_deferredArchives.delete(r.session_id)) metrics.archiveDeferredCompleted++;
      done.push({ skey: r.skey, session: r.session_id, blocks: ar.blocks, rows: ar.rows });
    } catch (e) {
      deferArchiveFailure(r.session_id, r.skey, e);
      done.push({ skey: r.skey, error: e.message });
    }
  }
  scheduleNext();
  return done;
}

module.exports = { db, st, archiveOnEnd, flushHot, sweepOrphans, sqliteSnapshot, persistHotBatch, persistOfflineBatch, recoverHotBatches };


// 写入当天舰长名单（按天快照，历史可回溯）
// members: [{uid, uname, level}]
function saveGuardMembers(db, anchorUid, members, day) {
  if (!members || !members.length) return 0;
  const d0 = day || new Date().toLocaleDateString('sv-SE');   // YYYY-MM-DD
  // 【只存变化，不存全量】每天全量存会无限膨胀（按每天每主播几百人 × 365 天算，一年好几百 MB）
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
