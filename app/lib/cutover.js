// 数据切点（单一来源）：'YYYY-MM-DD'。
//   · 这一天之前的数据 = 「外部历史数据」（不在本仓库录制范围内）
//   · 这一天及之后 = 本地录制数据
// 开源版默认 1970-01-01 = 没有切点：所有数据都用本地录制（本仓库不带任何外部历史数据）。
// 如果按 docs/拓展-外部数据.md 自己接了外部历史数据，把这里改成你的切点日期即可（改这一处就行）。
const CUTOVER_DAY = '1970-01-01';
const CUTOVER_MS = 0;

// 本地时间戳 → 'YYYY-MM-DD'（绝不能用 toISOString：CST 是 UTC+8，凌晨会算成前一天）
function localDay(ms) {
  const d = new Date(ms);
  return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
}

module.exports = { CUTOVER_MS, CUTOVER_DAY, localDay };
