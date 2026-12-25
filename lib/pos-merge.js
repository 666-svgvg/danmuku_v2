/** 倒排合并：暂存区 -> 压缩表（v2：弹幕/进房折叠成每场计数） */
const { encodePositions, encodeMixed, decodePositionsFull } = require('./poscodec');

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
  // BEGIN → BEGIN IMMEDIATE：deferred 事务先读后写，WAL 下若期间别的连接（consumer）提交过 → 升级写锁直接 SQLITE_BUSY_SNAPSHOT（database is locked）
  //   高峰期 pos-merge 会每小时都失败、pending 越堆越多。IMMEDIATE 一开始就拿写锁，busy_timeout 正常排队。
  db.exec("BEGIN IMMEDIATE");
  try {
    for (const uid of uids) {
      const pend = getPend.all(uid);
      totalPending += pend.length;
      const old = getOld.get(uid);
      let seqs = [], counts = new Map();
      if (old) {
        const f = decodePositionsFull(old.pos, old.gz);
        seqs = f.seqs;
        for (const c of f.counts) counts.set(c[0], [c[1], c[2]]);
      }
      for (const r of pend) {
        const t = Number(r.type) || 1;
        if (t === 1 || t === 5) {
          let c = counts.get(r.skey); if (!c) { c = [0, 0]; counts.set(r.skey, c); }
          if (t === 1) c[0]++; else c[1]++;
        } else seqs.push([r.skey, r.seq, t]);
      }
      const e = encodeMixed(seqs, counts);
      upsert.run(uid, e.pos, e.n, e.gz);
      delPend.run(uid);
    }
    db.exec("COMMIT");
  } catch (err) { db.exec("ROLLBACK"); throw err; }

  return { users: uids.length, pending: totalPending, ms: Date.now() - t0 };
}

/** 某用户“带 seq 的位置”（兼容旧调用；v2 下不含已折叠的弹幕/进房） */
function getUserPositions(db, uid) {
  const out = [];
  const old = db.prepare("SELECT pos, gz FROM dm_user_pos WHERE uid=?").get(uid);
  if (old) for (const x of decodePositionsFull(old.pos, old.gz).seqs) out.push(x);
  const pend = db.prepare("SELECT skey, seq, type FROM dm_user_pos_pending WHERE uid=?").all(uid);
  for (const r of pend) { const t = Number(r.type) || 1; if (t === 1 || t === 5) continue; out.push([r.skey, r.seq, t]); }
  if (pend.length) out.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  return out;
}

/** 弹幕搜索用汇总：Map(skey → { n1, n5, seqs: [[seq,type],...] })（含尚未合并的 pending） */
function getUserPosSummary(db, uid) {
  const by = new Map();
  const get = (sk) => { let o = by.get(sk); if (!o) { o = { n1: 0, n5: 0, seqs: [] }; by.set(sk, o); } return o; };
  const old = db.prepare("SELECT pos, gz FROM dm_user_pos WHERE uid=?").get(uid);
  if (old) {
    const f = decodePositionsFull(old.pos, old.gz);
    for (const c of f.counts) { const o = get(c[0]); o.n1 += c[1]; o.n5 += c[2]; }
    for (const s of f.seqs) {
      const t = s[2];
      if (t === 1) get(s[0]).n1++;
      else if (t === 5) get(s[0]).n5++;
      else get(s[0]).seqs.push([s[1], t]);
    }
  }
  for (const r of db.prepare("SELECT skey, seq, type FROM dm_user_pos_pending WHERE uid=?").all(uid)) {
    const t = Number(r.type) || 1, o = get(r.skey);
    if (t === 1) o.n1++; else if (t === 5) o.n5++; else o.seqs.push([r.seq, t]);
  }
  return by;
}

module.exports = { mergePending, getUserPositions, getUserPosSummary };
