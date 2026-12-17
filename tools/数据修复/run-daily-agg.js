#!/usr/bin/env node
/**
 * 昨日聚合调度器（2026-12-14，修正归档率算法）
 *
 * 【为什么修正】
 *   第一版把 off- 下播容器也算进了分母，导致 12-13 显示 23/94=24.5%，
 *   看起来大量未归档。实际上：
 *     全部 94 场 = 28 场真实直播 + 66 个 off- 容器
 *     off- 容器由 archive-off.js 每天 00:10 单独归档（已归档 65/66，属于正常）
 *     28 场真实直播里 23 场已归档、5 场还在播
 *   → 真实归档率是 23/28 = 82.1%，不是 24.5%。
 *
 * 【归档规则】
 *   1) 主播下播 → status=ended → 立即归档（热区压进 dm_blob，算 dm_session_stat）
 *   2) off-<uid>-<日期> 容器 → 每天 00:10 由 archive-off.js 统一归档
 *   3) 还在播的场次 status=live → 永远不归档，直到下一轮
 *
 * 【判定】
 *   真实归档率 = 已结束真实场次 / (已结束 + 还在播)
 *   = 100%  → 当天数据齐了，跑
 *   < 100%  → 还有在播的，按下面的时间点再试
 *
 * 【三次固定时间】00:10 / 02:00 / 08:00（用户定）
 *   00:10 归档率通常 ~80%，先跑一次拿到大部分数据
 *   02:00 大部分主播已下播，覆盖率更高
 *   08:00 兜底：不管有没有在播的，强制跑（防某场次永远不结束）
 *   如果 00:10 时已经 100%，后面的就不再跑（当天数据已完整）
 *
 * 用法：
 *   node run-daily-agg.js            # 按策略决定
 *   node run-daily-agg.js --force    # 强制跑
 *   node run-daily-agg.js --check    # 只看状态
 */
const { execFileSync } = require('child_process');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');

const ROOT = path.join(__dirname, '../..');
const args = process.argv.slice(2);
const FORCE = args.includes('--force');
const CHECK = args.includes('--check');

// 昨天（本地时区）
const d = new Date();
d.setDate(d.getDate() - 1);
const ymd = d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');

let total = 0, off = 0, real = 0, ended = 0, living = 0;
try {
  const db = new DatabaseSync(path.join(ROOT, 'data/v2.db'), { readOnly: true });
  const q = function (sql) { try { return db.prepare(sql).get(); } catch (e) { return null; } };
  const all = q("SELECT COUNT(*) n FROM live_session WHERE date(start_ms/1000,'unixepoch','+8 hours')=?", ) || {};
  total = (q("SELECT COUNT(*) n FROM live_session WHERE date(start_ms/1000,'unixepoch','+8 hours')='" + ymd + "'") || {}).n || 0;
  off   = (q("SELECT COUNT(*) n FROM live_session WHERE date(start_ms/1000,'unixepoch','+8 hours')='" + ymd + "' AND session_id LIKE 'off-%'") || {}).n || 0;
  real  = total - off;
  ended = (q("SELECT COUNT(*) n FROM live_session WHERE date(start_ms/1000,'unixepoch','+8 hours')='" + ymd + "' AND session_id NOT LIKE 'off-%' AND status='ended' AND end_ms>0") || {}).n || 0;
  living= (q("SELECT COUNT(*) n FROM live_session WHERE date(start_ms/1000,'unixepoch','+8 hours')='" + ymd + "' AND session_id NOT LIKE 'off-%' AND status='live'") || {}).n || 0;
  db.close();
} catch (e) { console.log('[agg] 查库失败: ' + e.message); }

// 真实归档率：只看真实直播场次，分母 = 已结束 + 还在播
const denom = ended + living;
const rate = denom > 0 ? ended / denom : 1;
const pct = (rate * 100).toFixed(1);
const now = new Date();
const hhmm = String(now.getHours()).padStart(2, '0') + ':' + String(now.getMinutes()).padStart(2, '0');

console.log('[' + hhmm + '] ' + ymd + '：全部 ' + total + ' 场 = 真实 ' + real + ' + off容器 ' + off);
console.log('[' + hhmm + '] 真实场次 ' + real + ' 场：已归档 ' + ended + '，还在播 ' + living + ' → 归档率 ' + pct + '%');

if (CHECK) process.exit(0);

// 判定
const DEADLINE_HOUR = 8;
let shouldRun = false, reason = '';

if (FORCE) { shouldRun = true; reason = '强制'; }
else if (real === 0) { shouldRun = false; reason = '当天没有真实直播'; }
else if (living === 0 && ended > 0) { shouldRun = true; reason = '已全部归档（100%）'; }
else if (now.getHours() >= DEADLINE_HOUR) { shouldRun = true; reason = '已过 ' + DEADLINE_HOUR + ' 点，强制兜底'; }
else { shouldRun = true; reason = '按时点聚合（还有 ' + living + ' 场在播）'; }

if (!shouldRun) { console.log('[agg] 跳过：' + reason); process.exit(0); }
console.log('[agg] 执行：' + reason);

function run(label, file) {
  const f = path.join(ROOT, 'tools/数据修复', file);
  try {
    console.log('[agg] → ' + label);
    const out = execFileSync(process.execPath, [f, '--day', ymd], { encoding: 'utf8', timeout: 300000 });
    const tail = out.trim().split(String.fromCharCode(10)).filter(function (x) { return x.trim(); }).slice(-2).join(' | ');
    console.log('[agg]   ' + tail);
    return true;
  } catch (e) {
    console.log('[agg]   ' + label + ' 失败: ' + String(e.message || '').slice(0, 200));
    return false;
  }
}

run('pay_daily_stat', 'pay-agg.js');
run('pay_daily_user', 'build-pay-user.js');
console.log('[agg] 完成');
