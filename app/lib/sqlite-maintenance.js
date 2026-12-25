'use strict';
const fs = require('node:fs');
const { randomUUID } = require('node:crypto');
const { snapshotPath } = require('./sqlite-health');

function publish(file, data) {
  const tmp = file + '.' + randomUUID() + '.tmp';
  const fd = fs.openSync(tmp, 'wx', 0o600);
  try {
    try { fs.writeFileSync(fd, JSON.stringify(data)); } finally { fs.closeSync(fd); }
    fs.renameSync(tmp, file);
  } catch (error) {
    try { fs.unlinkSync(tmp); } catch {}
    throw error;
  }
}

function startMaintenance(dbMod, buffers, log) {
  const { db } = dbMod;
  const main = db.prepare('PRAGMA database_list').all().find(x => x.name === 'main');
  const file = main?.file && snapshotPath(main.file);
  let stopped = false, pos;
  function tick() {
    if (stopped) return;
    try {
      const result = require('../../lib/archive').retryPendingStats(db, 2);
      if (result?.failed || result?.succeeded) log('[统计补算]', JSON.stringify(result));
    } catch (e) { log('[统计补算] ' + e.message); }
    try { require('./archive-settlement').drain(db, log); }
    catch (e) { log('[场次结算] ' + e.message); }
    try {
      const data = { ...dbMod.sqliteSnapshot(buffers), updatedAt: Date.now() };
      log('[SQLite] ' + JSON.stringify(data));
      if (file) publish(file, data);
    } catch (e) { log('[SQLite] 快照失败: ' + e.message); }
  }
  // 生产继续由既有 cron 合并倒排，避免重复调度。
  tick();
  const timer = setInterval(tick, 60000);
  timer.unref();
  return () => {
    if (stopped) return;
    stopped = true;
    clearInterval(timer);
    if (typeof pos === 'function') pos(); else pos?.stop?.();
  };
}
module.exports = { startMaintenance };
