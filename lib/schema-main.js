/** 主站真实表结构（自动生成，勿手改）*/
const SCHEMA_MAIN = `
-- table blind_box
CREATE TABLE IF NOT EXISTS blind_box (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id TEXT, uid INTEGER, uname TEXT, ts_ms INTEGER,
  box_gift_id INTEGER, box_name TEXT,
  box_price INTEGER, cost_yuan REAL,
  revealed_gift TEXT, revealed_coin INTEGER, revealed_yuan REAL,
  profit_yuan REAL,
  raw_extra TEXT
, box_num INTEGER DEFAULT 1);
-- table channel
CREATE TABLE IF NOT EXISTS channel (
  uid INTEGER PRIMARY KEY, uname TEXT, room_id INTEGER, face_url TEXT,
  area TEXT, group_name TEXT, fans_count INTEGER, attention INTEGER,
  guard_total INTEGER, guard_1 INTEGER, guard_2 INTEGER, guard_3 INTEGER,
  is_living INTEGER DEFAULT 0, created_at TEXT DEFAULT CURRENT_TIMESTAMP
, hidden INTEGER DEFAULT 0);
-- table danmaku
CREATE TABLE IF NOT EXISTS danmaku (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id TEXT NOT NULL, uid INTEGER, ts_ms INTEGER NOT NULL, rel_sec REAL,
  type INTEGER NOT NULL DEFAULT 1, text TEXT,
  color TEXT DEFAULT '#ffffff', size INTEGER DEFAULT 25, mode INTEGER DEFAULT 1,
  extra TEXT
, user_hash TEXT, msg_id TEXT, guard_level INTEGER DEFAULT 0, medal_level INTEGER DEFAULT 0, medal_name TEXT, medal_uid INTEGER DEFAULT 0, medal_local INTEGER DEFAULT 0);
-- table dm_daily_stat
CREATE TABLE IF NOT EXISTS dm_daily_stat (
    day TEXT NOT NULL,
    uid INTEGER NOT NULL,
    total INTEGER DEFAULT 0,
    captain INTEGER DEFAULT 0,
    admiral INTEGER DEFAULT 0,
    governor INTEGER DEFAULT 0,
    normal INTEGER DEFAULT 0,
    speakers INTEGER DEFAULT 0, medal_only INTEGER DEFAULT 0, owner_day TEXT,
    PRIMARY KEY (day, uid)
  );
-- table dm_top_daily
CREATE TABLE IF NOT EXISTS dm_top_daily (
    day TEXT NOT NULL,
    auid INTEGER NOT NULL,
    u INTEGER NOT NULL,
    n INTEGER NOT NULL,
    PRIMARY KEY (day, auid, u)
  );
-- table event
CREATE TABLE IF NOT EXISTS event (
  id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT, ts_ms INTEGER,
  kind TEXT, uid INTEGER, payload TEXT
);
-- table ext_sc
CREATE TABLE IF NOT EXISTS ext_sc (
  room_id   INTEGER NOT NULL,
  send_ts_ms INTEGER NOT NULL,
  uid       INTEGER,
  uname     TEXT,
  price     REAL,
  message   TEXT,
  month     TEXT,
  fetched_ms INTEGER,
  PRIMARY KEY (room_id, send_ts_ms, uid)
);
-- table ext_session
CREATE TABLE IF NOT EXISTS ext_session (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  source TEXT DEFAULT '',
  room_id INTEGER NOT NULL,
  anchor_name TEXT,
  start_time TEXT NOT NULL,
  end_time TEXT,
  title TEXT,
  duration_min INTEGER,
  avg_concurrency REAL, max_concurrency INTEGER,
  danmaku_count INTEGER, danmaku_user_count INTEGER,
  super_chat REAL, gift REAL, guard REAL, total_revenue REAL,
  payer_count INTEGER,
  blind_box_count INTEGER, blind_box_profit REAL,
  start_guard_1 INTEGER, start_guard_2 INTEGER, start_guard_3 INTEGER,
  end_guard_1 INTEGER, end_guard_2 INTEGER, end_guard_3 INTEGER,
  delta_guard_1 INTEGER, delta_guard_2 INTEGER, delta_guard_3 INTEGER,
  start_fans_count INTEGER, end_fans_count INTEGER, delta_fans_count INTEGER,
  start_attention INTEGER, end_attention INTEGER, delta_attention INTEGER,
  normal_danmaku_count INTEGER, emoticon_danmaku_count INTEGER,
  captain_danmaku_count INTEGER, admiral_danmaku_count INTEGER, governor_danmaku_count INTEGER,
  raw_json TEXT,
  UNIQUE(room_id, start_time)
);
-- table external_stats
CREATE TABLE IF NOT EXISTS external_stats (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  source TEXT NOT NULL,          -- 外部数据来源标记（可留空）
  month TEXT NOT NULL,           -- '202611'
  anchor_name TEXT NOT NULL,
  union_name TEXT,               -- 示例分组 / 示例分组
  room_id INTEGER,
  danmaku_total INTEGER,
  revenue REAL,                  -- total_revenue
  gift REAL, guard REAL, super_chat REAL,
  live_duration TEXT,
  effective_days INTEGER,
  attention INTEGER,
  guard_3 INTEGER,               -- 舰长
  danmaku_captain INTEGER, danmaku_admiral INTEGER, danmaku_governor INTEGER, danmaku_normal INTEGER,
  danmaku_user_count INTEGER,
  top1 REAL, top5 REAL, top10 REAL, top1_percent REAL,
  raw_json TEXT, payer_count INTEGER DEFAULT 0,
  UNIQUE(source, month, anchor_name)
);
-- table fan_medal_member
CREATE TABLE IF NOT EXISTS fan_medal_member (
    target_uid INTEGER NOT NULL,
    uid INTEGER NOT NULL,
    name TEXT,
    level INTEGER DEFAULT 0,
    medal_name TEXT,
    guard_level INTEGER DEFAULT 0,
    score INTEGER DEFAULT 0,
    fetched_at INTEGER,
    PRIMARY KEY (target_uid, uid)
  );
-- table fan_medal_sync
CREATE TABLE IF NOT EXISTS fan_medal_sync (
    target_uid INTEGER PRIMARY KEY,
    total INTEGER DEFAULT 0,
    fetched INTEGER DEFAULT 0,
    started_at INTEGER,
    finished_at INTEGER,
    status TEXT
  );
-- table fans_daily
CREATE TABLE IF NOT EXISTS fans_daily (
  uid INTEGER NOT NULL, date TEXT NOT NULL, fans_count INTEGER,
  guard_1 INTEGER, guard_2 INTEGER, guard_3 INTEGER,
  pay_user_today INTEGER, new_guard_today INTEGER,
  PRIMARY KEY (uid, date)
);
-- table fans_overlap
CREATE TABLE IF NOT EXISTS fans_overlap (
  a_room INTEGER NOT NULL,
  b_room INTEGER NOT NULL,
  a_total INTEGER, b_total INTEGER,
  intersection INTEGER, shared_guard INTEGER,
  a_in_b REAL, b_in_a REAL,
  raw TEXT, fetched_ms INTEGER,
  PRIMARY KEY (a_room, b_room)
);
-- table fans_overlap_daily
CREATE TABLE IF NOT EXISTS fans_overlap_daily (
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
  );
-- table fans_snapshot
CREATE TABLE IF NOT EXISTS fans_snapshot (
    uid INTEGER NOT NULL,
    ts_ms INTEGER NOT NULL,
    fans INTEGER,
    guard_total INTEGER,
    PRIMARY KEY (uid, ts_ms)
  );
-- table guard_snapshot
CREATE TABLE IF NOT EXISTS guard_snapshot (
  uid INTEGER NOT NULL,
  ts_ms INTEGER NOT NULL,
  g1 INTEGER DEFAULT 0,
  g2 INTEGER DEFAULT 0,
  g3 INTEGER DEFAULT 0,
  total INTEGER DEFAULT 0,
  PRIMARY KEY (uid, ts_ms)
);
-- table live_session
CREATE TABLE IF NOT EXISTS live_session (
  session_id TEXT PRIMARY KEY, uid INTEGER NOT NULL, room_id INTEGER,
  title TEXT, area TEXT,
  start_ms INTEGER NOT NULL, end_ms INTEGER,
  duration_min REAL, danmaku_count INTEGER DEFAULT 0,
  avg_online INTEGER, max_online INTEGER,
  pay_user_count INTEGER DEFAULT 0,
  gift_income REAL DEFAULT 0, guard_income REAL DEFAULT 0, sc_income REAL DEFAULT 0,
  total_income REAL DEFAULT 0,
  interaction_count INTEGER DEFAULT 0, like_count INTEGER DEFAULT 0,
  status TEXT DEFAULT 'live'
, end_guard_1 INTEGER, end_guard_2 INTEGER, end_guard_3 INTEGER, end_guard_total INTEGER, end_fans INTEGER, end_followers INTEGER, end_snapshot_ms INTEGER, duration_valid INTEGER, duration_ledger INTEGER, data_quality TEXT DEFAULT 'full');
-- table live_session_archived
CREATE TABLE IF NOT EXISTS live_session_archived(
  session_id TEXT,
  uid INT,
  room_id INT,
  title TEXT,
  area TEXT,
  start_ms INT,
  end_ms INT,
  duration_min REAL,
  danmaku_count INT,
  avg_online INT,
  max_online INT,
  pay_user_count INT,
  gift_income REAL,
  guard_income REAL,
  sc_income REAL,
  total_income REAL,
  interaction_count INT,
  like_count INT,
  status TEXT,
  end_guard_1 INT,
  end_guard_2 INT,
  end_guard_3 INT,
  end_guard_total INT,
  end_fans INT,
  end_followers INT,
  end_snapshot_ms INT,
  duration_valid INT,
  duration_ledger INT,
  data_quality TEXT
);
-- table medal_dict
CREATE TABLE IF NOT EXISTS medal_dict (
  anchor_uid INTEGER NOT NULL,
  medal_name TEXT NOT NULL,
  first_seen INTEGER,
  last_seen INTEGER, anchor_name TEXT, room_id INTEGER,
  PRIMARY KEY (anchor_uid, medal_name)
);
-- table meta
CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT);
-- table overlap_cache_local
CREATE TABLE IF NOT EXISTS overlap_cache_local (
    a_uid INTEGER NOT NULL,
    b_uid INTEGER NOT NULL,
    a_total INTEGER, b_total INTEGER,
    intersection INTEGER, shared_guard INTEGER,
    a_in_b REAL, b_in_a REAL,
    a_levels TEXT, b_levels TEXT,
    a_guard TEXT, b_guard TEXT,
    computed_at INTEGER,
    PRIMARY KEY (a_uid, b_uid)
  );
-- table pay_daily_stat
CREATE TABLE IF NOT EXISTS pay_daily_stat (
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
    pay_users INTEGER DEFAULT 0, guard_cnt INTEGER DEFAULT 0,
    PRIMARY KEY (day, uid)
  );
-- table session_bucket
CREATE TABLE IF NOT EXISTS session_bucket (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id TEXT NOT NULL,
  bucket_index INTEGER NOT NULL,
  start_ms INTEGER NOT NULL,
  end_ms INTEGER,
  danmaku_count INTEGER DEFAULT 0,
  interaction_count INTEGER DEFAULT 0,
  gift_income REAL DEFAULT 0,
  guard_income REAL DEFAULT 0,
  sc_income REAL DEFAULT 0,
  total_income REAL DEFAULT 0,
  payer_count INTEGER DEFAULT 0,
  UNIQUE(session_id, bucket_index)
);
-- table snapshot
CREATE TABLE IF NOT EXISTS snapshot (
  uid INTEGER NOT NULL, ts_ms INTEGER NOT NULL, online INTEGER, is_living INTEGER, title TEXT, online_count INTEGER, watched INTEGER, popularity INTEGER,
  PRIMARY KEY (uid, ts_ms)
);
-- table user
CREATE TABLE IF NOT EXISTS user (
  uid INTEGER PRIMARY KEY, uname TEXT, face TEXT,
  medal_name TEXT, medal_level INTEGER, guard_level INTEGER DEFAULT 0,
  last_seen_ms INTEGER
);
-- index idx_bb_sess
CREATE INDEX IF NOT EXISTS idx_bb_sess ON blind_box(session_id, ts_ms);
-- index idx_bb_uid
CREATE INDEX IF NOT EXISTS idx_bb_uid ON blind_box(uid, ts_ms);
-- index idx_ddstat_owner
CREATE INDEX IF NOT EXISTS idx_ddstat_owner ON dm_daily_stat(owner_day, uid);
-- index idx_dm_hash
CREATE INDEX IF NOT EXISTS idx_dm_hash ON danmaku(user_hash, ts_ms);
-- index idx_dm_sess_ts
CREATE INDEX IF NOT EXISTS idx_dm_sess_ts ON danmaku(session_id, ts_ms);
-- index idx_dm_sess_type
CREATE INDEX IF NOT EXISTS idx_dm_sess_type ON danmaku(session_id, type);
-- index idx_dm_ts
CREATE INDEX IF NOT EXISTS idx_dm_ts ON danmaku(ts_ms);
-- index idx_dm_type_ts
CREATE INDEX IF NOT EXISTS idx_dm_type_ts ON danmaku(type, ts_ms);
-- index idx_dm_uid_ts
CREATE INDEX IF NOT EXISTS idx_dm_uid_ts ON danmaku(uid, ts_ms);
-- index idx_es_room
CREATE INDEX IF NOT EXISTS idx_es_room ON ext_session(room_id);
-- index idx_es_start
CREATE INDEX IF NOT EXISTS idx_es_start ON ext_session(start_time);
-- index idx_ev_sess
CREATE INDEX IF NOT EXISTS idx_ev_sess ON event(session_id, ts_ms);
-- index idx_ext_anchor
CREATE INDEX IF NOT EXISTS idx_ext_anchor ON external_stats(anchor_name);
-- index idx_ext_month
CREATE INDEX IF NOT EXISTS idx_ext_month ON external_stats(month);
-- index idx_ext_sc_room
CREATE INDEX IF NOT EXISTS idx_ext_sc_room ON ext_sc(room_id, send_ts_ms);
-- index idx_fans_snap_uid_ts
CREATE INDEX IF NOT EXISTS idx_fans_snap_uid_ts ON fans_snapshot(uid, ts_ms);
-- index idx_fmm_target
CREATE INDEX IF NOT EXISTS idx_fmm_target ON fan_medal_member(target_uid);
-- index idx_fod_pair
CREATE INDEX IF NOT EXISTS idx_fod_pair ON fans_overlap_daily(a_room, b_room, snapshot_date);
-- index idx_guard_uid
CREATE INDEX IF NOT EXISTS idx_guard_uid ON guard_snapshot(uid, ts_ms);
-- index idx_ls_start
CREATE INDEX IF NOT EXISTS idx_ls_start ON live_session(start_ms DESC);
-- index idx_ls_status
CREATE INDEX IF NOT EXISTS idx_ls_status ON live_session(status);
-- index idx_ls_uid
CREATE INDEX IF NOT EXISTS idx_ls_uid ON live_session(uid, start_ms DESC);
-- index idx_ls_uid_start
CREATE INDEX IF NOT EXISTS idx_ls_uid_start ON live_session(uid, start_ms);
-- index idx_sb_sess
CREATE INDEX IF NOT EXISTS idx_sb_sess ON session_bucket(session_id, bucket_index);
-- index idx_snap_uid
CREATE INDEX IF NOT EXISTS idx_snap_uid ON snapshot(uid, ts_ms DESC);
`;

module.exports = { SCHEMA_MAIN };