// tools/数据修复/pos-merge-cron.js
// 倒排索引合并工具 + 定时任务入口
//
// 背景：lib/archive.js 每次归档都往 dm_user_pos_pending 写位置，
// 但 mergePending 从来没人定时调用 —— 导致 pending 积压了几百万行、
// dm_user_pos 里只有 v1 导入时的老用户，新场次搜不到人。
// 现在由 cron 每小时合并一次。
//
// 小批多轮 + 批间让锁 + 高峰跳过：原来一次 mergePending(db, 20000) 一个事务（几十秒），
//   把写锁占太久 → consumer 等锁 + 租约到期会 RAW_CONSUMER_LEASE_LOST；高峰时小批抢锁也会把 consumer 饿死。
//   → 每批 200 个用户（≈0.35s 写锁）、批间歇 300ms；在播 > LIVE_MAX 时整轮跳过，低峰再跑。
const path = require('path');
const ROOT = path.join(__dirname, '../..');
const { DatabaseSync } = require('node:sqlite');
const { mergePending } = require(path.join(ROOT, 'lib/pos-merge'));

const BATCH_USERS = Number(process.env.PM_BATCH) || 200;   // 每批用户数
const PAUSE_MS = Number(process.env.PM_PAUSE) || 300;      // 批间让出写锁的停顿
const MAX_ROUNDS = 400;
const LIVE_MAX = process.env.PM_LIVE_MAX !== undefined ? Number(process.env.PM_LIVE_MAX) : 10;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function run() {
  const db = new DatabaseSync(path.join(ROOT, 'data/v2.db'));
  db.exec('PRAGMA busy_timeout=180000');
  const before = db.prepare('SELECT COUNT(*) n FROM dm_user_pos_pending').get().n;
  if (!before) { console.log('[' + new Date().toLocaleString('zh-CN', { hour12: false }) + '] pending 为空，跳过'); db.close(); return; }
  const liveN = Number((db.prepare("SELECT COUNT(*) n FROM live_session WHERE status='live' AND session_id NOT LIKE 'off-%'").get() || {}).n) || 0;
  if (liveN > LIVE_MAX) { console.log('[' + new Date().toLocaleString('zh-CN', { hour12: false }) + '] 在播 ' + liveN + ' 个（>' + LIVE_MAX + '）→ 跳过本轮，低峰再跑（pending ' + before + ' 不动）'); db.close(); return; }
  const t0 = Date.now();
  let users = 0, pos = 0, round = 0, maxRoundMs = 0;
  while (true) {
    const rt0 = Date.now();
    const r = mergePending(db, BATCH_USERS);
    if (!r.users) break;
    const rms = Date.now() - rt0;
    if (rms > maxRoundMs) maxRoundMs = rms;
    users += r.users; pos += r.pending; round++;
    if (round >= MAX_ROUNDS) break;
    await sleep(PAUSE_MS);
  }
  const after = db.prepare('SELECT COUNT(*) n FROM dm_user_pos_pending').get().n;
  console.log('[' + new Date().toLocaleString('zh-CN', { hour12: false }) + '] 合并完成  用户 +' + users +
    '  位置 +' + pos + '  pending ' + before + ' → ' + after + '  轮次 ' + round + '  最长一轮 ' + maxRoundMs + 'ms  耗时 ' + Math.round((Date.now() - t0) / 1000) + 's');
  db.close();
}
run().catch((e) => { console.error(e); process.exit(1); });
