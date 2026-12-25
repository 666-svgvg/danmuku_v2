'use strict';

// 本地倒排消费：复用 lib/pos-merge.mergePending，把生产 cron 的大批工作拆成小批。
// 使用录制器已经打开的同一个 node:sqlite DatabaseSync 连接，不另开连接，也不写文件。
const { mergePending } = require('../../lib/pos-merge');

// 接线 + 改成「按时间预算连续小步」：
//   - 以前这个文件写好了但全仓库没有任何地方调用 startPosScheduler（死代码）→ pending 只靠每小时 cron 在另一个进程抢同一条 SQLite 写锁撞；
//     抢不到就 database is locked、堆到几十万。
//   - 现在 consumer 启动时调用它：同一个连接、同一个写者 → 不抢锁；每 10 秒一次、每次最多花 BUDGET_MS 毫秒连续合并（每批 BATCH_USERS 个用户一个事务）。
const INTERVAL_MS = 10 * 1000;
const BUDGET_MS = 300;           // 每次 tick 最多花 300ms（没活/超预算就停，不卡 pump）
const BATCH_USERS = 200;         // 每次 mergePending 的用户数（一个事务）
const LOCK_WAIT_MS = 100;        // 让出事件循环前，最多等待外部写锁 100ms
const BUSY_LOG_MS = 5 * 60 * 1000;
const LOG_GAP_MS = 60 * 1000;    // 合并日志最多每分钟一条（每 10 秒一条太吵）
// 同一个 db 只保留一个活动定时器；重复调用 startPosScheduler 返回同一句柄。
const activeByDb = new WeakMap();

function isBusy(err) {
  const code = Number(err && err.errcode);
  if (Number.isFinite(code) && ((code & 0xff) === 5 || (code & 0xff) === 6)) return true;
  return /database (?:table )?is locked|SQLITE_(?:BUSY|LOCKED)/i.test(String((err && err.message) || err || ''));
}

/**
 * 启动本地倒排合并器（同步 tick，60 秒一次，timer 不阻止进程退出）。
 * @param {import('node:sqlite').DatabaseSync} db 录制器共享的数据库连接
 * @param {Function} [log] 日志函数（接收一条字符串；日志抛错不会中断调度）
 * @returns {{stop: Function, tick: Function, stopped: boolean, running: boolean, intervalMs: number, batchUsers: number, lockWaitMs: number}}
 */
function startPosScheduler(db, log) {
  if (!db || typeof db.prepare !== 'function' || typeof db.exec !== 'function')
    throw new TypeError('startPosScheduler(db, log) 需要 node:sqlite DatabaseSync 连接');

  const existing = activeByDb.get(db);
  if (existing && !existing.stopped) return existing;

  const say = typeof log === 'function' ? log : function () {};
  const state = { stopped: false, running: false };
  let timer = null;
  let lastBusyLogAt = 0;
  let lastLogAt = 0;

  function writeLog(message) {
    try { say(message); } catch (_) {}
  }

  function tick() {
    if (state.stopped) return { ok: false, skipped: 'stopped' };
    if (state.running) return { ok: false, skipped: 'reentrant' };
    // 调用方可能把同一个连接用在跨 await 的事务中；此时不碰它的边界。
    if (db.isTransaction === true) return { ok: false, skipped: 'transaction' };

    state.running = true;
    const t0 = Date.now();
    let priorTimeout = 0;
    try {
      const row = db.prepare('PRAGMA busy_timeout').get();
      const n = Number(row && row.timeout);
      priorTimeout = Number.isFinite(n) && n >= 0 ? Math.floor(n) : 0;
      db.exec('PRAGMA busy_timeout = ' + LOCK_WAIT_MS);

      let users = 0, pending = 0, rounds = 0;
      const deadline = t0 + BUDGET_MS;
      try {
        for (;;) {
          const m1 = mergePending(db, BATCH_USERS);
          if (!m1 || !m1.users) break;
          users += m1.users; pending += m1.pending; rounds++;
          if (Date.now() >= deadline) break;
        }
      } catch (err) {
        // mergePending 正常会自行回滚；若回滚失败，清掉本 tick 的事务再上报。
        if (db.isTransaction === true) {
          try { db.exec('ROLLBACK'); } catch (_) {}
        }
        throw err;
      } finally {
        // tick 内全是同步调用，恢复期间没有同线程的其他语句插入。
        try { db.exec('PRAGMA busy_timeout = ' + priorTimeout); }
        catch (err) { writeLog('[倒排] busy_timeout 恢复失败: ' + ((err && err.message) || err)); }
      }

      lastBusyLogAt = 0;
      const result = { ok: true, users: users, pending: pending, rounds: rounds, ms: Date.now() - t0 };
      if (users > 0 && Date.now() - lastLogAt >= LOG_GAP_MS) {
        lastLogAt = Date.now();
        writeLog('[倒排] 本地合并 ' + users + ' 用户 / ' + pending + ' 条，' + result.ms + 'ms（' + rounds + ' 轮）');
      }
      return result;
    } catch (err) {
      if (isBusy(err)) {
        const now = Date.now();
        if (!lastBusyLogAt || now - lastBusyLogAt >= BUSY_LOG_MS) {
          lastBusyLogAt = now;
          writeLog('[倒排] 数据库繁忙，本轮跳过（下轮再试）');
        }
        return { ok: false, skipped: 'busy', busy: true, ms: Date.now() - t0 };
      }
      writeLog('[倒排] 合并失败: ' + ((err && err.message) || err));
      return { ok: false, skipped: 'error', error: err, ms: Date.now() - t0 };
    } finally {
      state.running = false;
    }
  }

  function stop() {
    if (state.stopped) return;
    state.stopped = true;
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
    if (activeByDb.get(db) === handle) activeByDb.delete(db);
  }

  const handle = {
    stop,
    tick,
    get stopped() { return state.stopped; },
    get running() { return state.running; },
    intervalMs: INTERVAL_MS,
    batchUsers: BATCH_USERS,
    lockWaitMs: LOCK_WAIT_MS,
  };

  activeByDb.set(db, handle);
  timer = setInterval(tick, INTERVAL_MS);
  if (timer && typeof timer.unref === 'function') timer.unref();
  return handle;
}

module.exports = { startPosScheduler };
