// tools/数据修复/recalc-stats.js
// 从 dm_blob 重算所有场次的 dm_session_stat（用于修正历史统计）
// 用法: node tools/数据修复/recalc-stats.js [--dry]
const path = require('path');
const ROOT = path.join(__dirname, '../..');
const { DatabaseSync } = require('node:sqlite');
const db = new DatabaseSync(path.join(ROOT, 'data/v2.db'));
db.exec('PRAGMA busy_timeout=60000');
const arch = require(path.join(ROOT, 'lib/archive'));

const DRY = process.argv.includes('--dry');
const rows = db.prepare(
  "SELECT sm.session_id, sm.skey FROM session_map sm " +
  "WHERE EXISTS(SELECT 1 FROM dm_blob b WHERE b.skey=sm.skey) ORDER BY sm.session_id"
).all();

console.log('待重算 ' + rows.length + ' 个场次' + (DRY ? '（演练，不写库）' : ''));
if (DRY) { console.log('演练模式暂未实现，请直接跑正式模式'); db.close(); process.exit(0); }

const t0 = Date.now();
let ok = 0, fail = 0;
const changes = [];
const topPayChanges = [];   // TOP付费的变化，用于验证去重修复

for (let i = 0; i < rows.length; i++) {
  const r = rows[i];
  try {
    const before = db.prepare('SELECT guard_income, total_income, top_payers FROM dm_session_stat WHERE skey=?').get(r.skey);
    arch.computeStats(db, r.skey);
    const after = db.prepare('SELECT guard_income, total_income, top_payers FROM dm_session_stat WHERE skey=?').get(r.skey);
    if (before && after && Math.abs((before.guard_income || 0) - (after.guard_income || 0)) > 0.5) {
      changes.push({ sid: r.session_id, b: before.guard_income || 0, a: after.guard_income || 0, bt: before.total_income || 0, at: after.total_income || 0 });
    }
    // TOP付费变化（只看前 3 名的 uid+金额串）
    try {
      const pb = JSON.parse((before && before.top_payers) || '[]').slice(0,3).map(function(x){return x.uid+':'+(Math.round(x.amount*100)/100)}).join(',');
      const pa = JSON.parse((after && after.top_payers) || '[]').slice(0,3).map(function(x){return x.uid+':'+(Math.round(x.amount*100)/100)}).join(',');
      if (pb !== pa) topPayChanges.push({ sid: r.session_id, before: pb, after: pa });
    } catch (e) {}
    ok++;
  } catch (e) {
    fail++;
    if (fail <= 3) console.log('  ' + r.session_id + ' 失败: ' + e.message);
  }
  if ((i + 1) % 50 === 0) console.log('  ' + (i + 1) + '/' + rows.length + '  ' + Math.round((Date.now() - t0) / 1000) + 's');
}

console.log('');
console.log('完成: 成功 ' + ok + ' 失败 ' + fail + '  耗时 ' + Math.round((Date.now() - t0) / 1000) + 's');
console.log('');
console.log('舰长金额有变化的场次: ' + changes.length);

// 补 top_payers 差异统计。
// 起因：修了「付费 TOP 舰长重复计算」的 bug，但本脚本只比对 guard_income，
// 输出「舰长金额有变化的场次: 0」，差点误判修复没生效。
// 这里只做统计输出，不改变写入逻辑 —— 全量重算照常执行。
if (topPayChanges.length) {
  console.log('TOP付费有变化的场次: ' + topPayChanges.length);
  topPayChanges.slice(0, 5).forEach(function (c) {
    console.log('  ' + c.sid + '  ' + JSON.stringify(c.before) + ' → ' + JSON.stringify(c.after));
  });
} else {
  console.log('TOP付费有变化的场次: 0');
}
changes.sort((x, y) => Math.abs(y.b - y.a) - Math.abs(x.b - x.a));
changes.slice(0, 12).forEach(c => console.log('  ' + c.sid + '  舰长 ￥' + c.b + ' → ￥' + c.a + '   总 ￥' + c.bt + ' → ￥' + c.at));
let sumB = 0, sumA = 0;
changes.forEach(c => { sumB += c.b; sumA += c.a; });
console.log('  受影响场次舰长合计: ￥' + sumB.toFixed(1) + ' → ￥' + sumA.toFixed(1) + '  （减少 ￥' + (sumB - sumA).toFixed(1) + '）');
db.close();
