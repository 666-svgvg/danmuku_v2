// 数据切点单一来源（2026-12-12 抽出）
// 起因：CUTOVER_MS 曾在 server.js 与 lib/active.js 各写一份，server.js 改成 12-10 后
//   active.js 里还躺着 12-07，导致 12-07~09 的数据被外部+本地算了两次（秋凛子多 ￥101,411）。
// 现在两处都从这里取，改切点只改这一个文件。
//
// 用户已定：12-10 之前 → 一律用外部数据；12-10 当天及之后 → 一律用本地数据。
// 【2026-12-16 改】切点 12-10 → 12-11：12/10 凌晨我们丢过一批下播流水（v1 表），12/10 那天也改用外部
const CUTOVER_DAY = '2026-12-11';
const CUTOVER_MS = new Date(2026, 11, 11, 0, 0, 0).getTime();

// 本地时间戳 → 'YYYY-MM-DD'（绝不能用 toISOString：CST 是 UTC+8，凌晨会算成前一天）
function localDay(ms) {
  const d = new Date(ms);
  return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
}

module.exports = { CUTOVER_MS, CUTOVER_DAY, localDay };
