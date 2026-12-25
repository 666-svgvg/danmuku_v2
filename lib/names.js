/** 从 user 表按 uid 批量补昵称（解码后调用） */

/**
 * @param {object} db node:sqlite DatabaseSync
 * @param {Array} events 解码后的事件数组
 * @returns {Array} 同一数组，已补 uname / face
 */
function fillNames(db, events) {
  if (!events || events.length === 0) return events;
  const uids = new Set();
  for (const e of events) if (e.uid > 0) uids.add(e.uid);
  if (uids.size === 0) return events;

  const arr = [...uids];
  const map = new Map();
  const CHUNK = 500;   // SQLite 变量上限 999，分片查
  for (let i = 0; i < arr.length; i += CHUNK) {
    const part = arr.slice(i, i + CHUNK);
    const ph = part.map(() => "?").join(",");
    const rows = db.prepare("SELECT uid, uname, face FROM user WHERE uid IN (" + ph + ")").all(...part);
    for (const r of rows) map.set(Number(r.uid), r);
  }

  for (const e of events) {
    if (e.uid > 0) {
      const u = map.get(e.uid);
      e.uname = u?.uname || "";
      e.face = u?.face || "";
    }
  }
  return events;
}

module.exports = { fillNames };
