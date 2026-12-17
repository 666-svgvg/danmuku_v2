/** v2 专有表（共用表用 schema-main.js 里主站的真实 DDL） */

const SCHEMA = `
-- 场次索引
CREATE TABLE IF NOT EXISTS session_map (
  skey       INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id TEXT UNIQUE NOT NULL,
  uid        INTEGER DEFAULT 0,
  start_ms   INTEGER NOT NULL,
  created    INTEGER DEFAULT 0
);
CREATE INDEX IF NOT EXISTS i_sm_uid ON session_map(uid, start_ms DESC);
CREATE INDEX IF NOT EXISTS i_sm_start ON session_map(start_ms DESC);

-- 弹幕块（gzip 压缩的紧凑 payload）
CREATE TABLE IF NOT EXISTS dm_blob (
  skey     INTEGER NOT NULL,
  seq_from INTEGER NOT NULL,
  seq_to   INTEGER NOT NULL,
  payload  BLOB    NOT NULL,
  n_items  INTEGER NOT NULL,
  PRIMARY KEY (skey, seq_from)
) WITHOUT ROWID;

-- 用户倒排（压缩）
CREATE TABLE IF NOT EXISTS dm_user_pos (
  uid  INTEGER PRIMARY KEY,
  pos  BLOB NOT NULL,
  gz   INTEGER DEFAULT 0,
  n    INTEGER DEFAULT 0
) WITHOUT ROWID;

-- 倒排暂存区
CREATE TABLE IF NOT EXISTS dm_user_pos_pending (
  uid  INTEGER NOT NULL,
  skey INTEGER NOT NULL,
  seq  INTEGER NOT NULL,
  type INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS i_pending_uid ON dm_user_pos_pending(uid);

-- 单场统计
CREATE TABLE IF NOT EXISTS dm_session_stat (
  skey          INTEGER PRIMARY KEY,
  danmaku_count INTEGER DEFAULT 0,
  interact_count INTEGER DEFAULT 0,
  payer_count   INTEGER DEFAULT 0,
  speaker_count INTEGER DEFAULT 0,
  guard_gov     INTEGER DEFAULT 0,
  guard_adm     INTEGER DEFAULT 0,
  guard_cap     INTEGER DEFAULT 0,
  medal_only    INTEGER DEFAULT 0,
  gift_income   REAL    DEFAULT 0,
  guard_income  REAL    DEFAULT 0,
  sc_income     REAL    DEFAULT 0,
  total_income  REAL    DEFAULT 0,
  box_count     INTEGER DEFAULT 0,
  box_cost      REAL    DEFAULT 0,
  box_opened    REAL    DEFAULT 0,
  top_payers    TEXT,
  top_sc        TEXT,
  top_speakers  TEXT,
  top_texts     TEXT,
  word_cloud    TEXT
);

-- 直播热区
CREATE TABLE IF NOT EXISTS dm_hot (
  skey        INTEGER NOT NULL,
  seq         INTEGER NOT NULL,
  ts_ms       INTEGER NOT NULL,
  uid         INTEGER NOT NULL DEFAULT 0,
  type        INTEGER NOT NULL,
  text        TEXT,
  extra       TEXT,
  color       TEXT,
  size        INTEGER DEFAULT 25,
  mode        INTEGER DEFAULT 1,
  medal_name  TEXT,
  medal_level INTEGER DEFAULT 0,
  guard_level INTEGER DEFAULT 0,
  uname       TEXT,
  msg_id      TEXT,
  PRIMARY KEY (skey, seq)
) WITHOUT ROWID;

-- 月度去重用户
CREATE TABLE IF NOT EXISTS dm_month_user (
  month TEXT    NOT NULL,
  uid   INTEGER NOT NULL,
  spoke INTEGER DEFAULT 0,
  paid  INTEGER DEFAULT 0,
  PRIMARY KEY (month, uid)
) WITHOUT ROWID;
`;

module.exports = { SCHEMA };
