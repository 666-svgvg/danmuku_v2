'use strict';
const fs = require('node:fs');
const counters = { batches: 0, written: 0, failedBatches: 0, failedRows: 0, busy: 0, archiveErrors: 0, flushErrors: 0, beginMaxMs: 0, writeMaxMs: 0, pendingPeak: 0 };
function observeBegin(start) { counters.beginMaxMs = Math.max(counters.beginMaxMs, performance.now() - start); }
function snapshot(db, buffers, pending) {
  const size = map => { let n = 0; for (const rows of map.values()) n += rows.length; return n; };
  let walBytes = null;
  try {
    const main = db.prepare('PRAGMA database_list').all().find(x => x.name === 'main');
    if (main && main.file) walBytes = fs.statSync(main.file + '-wal').size;
  } catch (e) { if (e.code === 'ENOENT') walBytes = 0; }
  return { ...counters, buffered: size(buffers), pending: size(pending), walBytes };
}
module.exports = { counters, observeBegin, snapshot };
