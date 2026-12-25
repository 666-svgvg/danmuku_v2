/** v2 专有表（共用表用 schema-main.js 里主站的真实 DDL） */

// 归档时预计算的 7 列：建表与旧库补列共用同一份定义。
const SESSION_STAT_EXTRA_COLUMNS = [
  { name: 'gift_cnt', decl: 'INTEGER DEFAULT 0' },
  { name: 'guard_cnt', decl: 'INTEGER DEFAULT 0' },
  { name: 'sc_cnt', decl: 'INTEGER DEFAULT 0' },
  { name: 'user_struct', decl: 'TEXT' },
  { name: 'top_gift', decl: 'TEXT' },
  { name: 'guard_list', decl: 'TEXT' },
  { name: 'rev_min', decl: 'TEXT' },
  { name: 'online_curve', decl: 'TEXT' },
  // session-full 快路径（归档时算好，读表即得；见 lib/archive.js）
  { name: 'sf_extra', decl: 'TEXT' },
  { name: 'sf_per_min', decl: 'TEXT' },
  { name: 'sf_speakers', decl: 'TEXT' },
  { name: 'sf_texts', decl: 'TEXT' },
  { name: 'sf_rev_min', decl: 'TEXT' },
];
const SESSION_STAT_EXTRA_DDL = SESSION_STAT_EXTRA_COLUMNS
  .map(c => `  ${c.name.padEnd(13)} ${c.decl}`).join(',\n');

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
-- 合并/按 uid 查 pending：联合索引（覆盖 + 天然按 skey,seq 排序）—— 只有单列 i_pending_uid 时优化器会 SCAN 全表
CREATE INDEX IF NOT EXISTS i_pending_uid_skey ON dm_user_pos_pending(uid, skey, seq);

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
  word_cloud    TEXT,
${SESSION_STAT_EXTRA_DDL}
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
  user_hash   TEXT,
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

// 只补 dm_session_stat 缺少的列，不改已有列、约束或行数据。
// 空库（上方 SCHEMA 已含全部列）与旧库重复调用均为无写入的空操作。
function ensureSessionStatSchema(db) {
  const columns = () => new Set(db.prepare('PRAGMA table_info(dm_session_stat)').all().map(c => c.name));
  const existing = columns();
  if (!existing.size) throw new Error('dm_session_stat 未创建');
  for (const c of SESSION_STAT_EXTRA_COLUMNS) {
    if (existing.has(c.name)) continue;
    try {
      db.exec(`ALTER TABLE dm_session_stat ADD COLUMN ${c.name} ${c.decl}`);
    } catch (err) {
      // 网站与录制器可能同时初始化；仅当另一连接已补上该列时忽略重复列错误。
      if (!columns().has(c.name)) throw err;
    }
  }
}

function ensureHotMessageIndex(db) {
  // 同场归档后仍需拦截重复投递，只保留标识。
  db.exec('CREATE TABLE IF NOT EXISTS dm_archived_msg_id (skey INTEGER NOT NULL, msg_id TEXT NOT NULL, PRIMARY KEY(skey,msg_id)) WITHOUT ROWID');
  const cols = () => db.prepare("PRAGMA table_info(dm_hot)").all();
  const hasId = () => cols().some(c => c.name === "msg_id");
  if (!hasId()) {
    try { db.exec("ALTER TABLE dm_hot ADD COLUMN msg_id TEXT"); }
    catch (err) { if (!hasId()) throw err; }
  }
  // 匿名弹幕（uid=0）的兜底身份：B站匿名连接时 uid 给 0，但 user_hash 仍带（同一个人跨条不变）
  const hasUh = () => cols().some(c => c.name === "user_hash");
  if (!hasUh()) {
    try { db.exec("ALTER TABLE dm_hot ADD COLUMN user_hash TEXT"); }
    catch (err) { if (!hasUh()) throw err; }
  }
  db.exec("CREATE INDEX IF NOT EXISTS i_hot_msgid ON dm_hot(msg_id) WHERE msg_id IS NOT NULL");
  db.exec("CREATE INDEX IF NOT EXISTS i_hot_skey_msgid ON dm_hot(skey,msg_id) WHERE msg_id IS NOT NULL");
  const legacy = db.prepare("EXPLAIN QUERY PLAN SELECT 1 FROM dm_hot WHERE msg_id=? LIMIT 1").all("fixture");
  if (!legacy.some(row => /SEARCH .*INDEX /i.test(row.detail))) throw new Error("dm_hot.msg_id 缺少可用查重索引");
  const columns = db.prepare("PRAGMA index_info(i_hot_skey_msgid)").all().map(row => row.name);
  if (columns.join(",") !== "skey,msg_id") throw new Error("dm_hot 同名查重索引定义错误");
  db.prepare("SELECT 1 FROM dm_hot INDEXED BY i_hot_skey_msgid WHERE skey=? AND msg_id=? AND msg_id IS NOT NULL LIMIT 1");
}

module.exports = { SCHEMA, ensureSessionStatSchema, ensureHotMessageIndex };
