/** 倒排合并：暂存区 -> 压缩表 */
const { encodePositions, decodePositions } = require('./poscodec');

/**
 * 把 dm_user_pos_pending 合并进 dm_user_pos，然后清空暂存区
 * @returns {object} { users, pending, ms }
 */
function mergePending(db, limit) {
  const t0 = Date.now();
  const uids = db.prepare("SELECT DISTINCT uid FROM dm_user_pos_pending" +
    (limit ? " LIMIT " + Number(limit) : "")).all().map(r => r.uid);
  if (!uids.length) return { users: 0, pending: 0, ms: 0 };

  const getOld = db.prepare("SELECT pos, gz FROM dm_user_pos WHERE uid=?");
  const upsert = db.prepare(`INSERT INTO dm_user_pos(uid,pos,n,gz) VALUES(?,?,?,?)
    ON CONFLICT(uid) DO UPDATE SET pos=excluded.pos, n=excluded.n, gz=excluded.gz`);
  const getPend = db.prepare("SELECT skey, seq, type FROM dm_user_pos_pending WHERE uid=? ORDER BY skey, seq");
  const delPend = db.prepare("DELETE FROM dm_user_pos_pending WHERE uid=?");

  let totalPending = 0;
  db.exec("BEGIN");
  try {
    for (const uid of uids) {
      const pend = getPend.all(uid).map(r => [r.skey, r.seq, r.type]);
      totalPending += pend.length;
      const old = getOld.get(uid);
      let merged;
      if (old) {
        const prev = decodePositions(old.pos, old.gz);
        merged = prev.concat(pend);
        merged.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
      } else {
        merged = pend;
      }
      const e = encodePositions(merged);
      upsert.run(uid, e.pos, e.n, e.gz);
      delPend.run(uid);
    }
    db.exec("COMMIT");
  } catch (err) { db.exec("ROLLBACK"); throw err; }

  return { users: uids.length, pending: totalPending, ms: Date.now() - t0 };
}

/**
 * 查询某用户全部位置（已压缩的 + 暂存区未合并的）
 * @returns [[skey, seq, type], ...]
 */
function getUserPositions(db, uid) {
  const out = [];
  const old = db.prepare("SELECT pos, gz FROM dm_user_pos WHERE uid=?").get(uid);
  if (old) {
    const list = decodePositions(old.pos, old.gz);
    for (const x of list) out.push(x);
  }
  const pend = db.prepare("SELECT skey, seq, type FROM dm_user_pos_pending WHERE uid=?").all(uid);
  for (const r of pend) out.push([r.skey, r.seq, r.type]);
  if (pend.length) out.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  return out;
}

module.exports = { mergePending, getUserPositions };
