// 粉丝团重合度：每天从斗虫网抓一次全量快照存本地
// 好处：全天只消耗 1 次外站请求（原来每次查询都转发一次）
// 实测：79 主播 = 3,003 组，耗时约 9 秒，响应 2 MB

const https = require('https');

const API = 'https://dc.yioio.top/gift/fans_overlap';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36';
const TIMEOUT = 60000;

function httpGetJson(url) {
  return new Promise((resolve, reject) => {
    const req = https.get(url, {
      headers: { 'User-Agent': UA, 'Referer': 'https://dc.yioio.top/', 'Accept': 'application/json' }
    }, res => {
      const chunks = [];
      res.on('data', d => chunks.push(d));
      res.on('end', () => {
        const body = Buffer.concat(chunks).toString('utf8');
        try { resolve(JSON.parse(body)); }
        catch (e) { reject(new Error('bad json: ' + body.slice(0, 80))); }
      });
    });
    req.on('error', reject);
    req.setTimeout(TIMEOUT, () => req.destroy(new Error('timeout')));
  });
}

/**
 * 抓全部主播的两两重合度
 * @param {number[]} roomIds
 * @param {object} opts { log }
 * @returns {Promise<{pairs:Array, skipped:Array}>}
 */
async function fetchAllOverlap(roomIds, opts) {
  const log = (opts && opts.log) || (() => {});
  const ids = [...new Set(roomIds.map(Number).filter(x => x > 0))];
  if (ids.length < 2) throw new Error('need >= 2 rooms');

  // 分块请求：一次传太多可能被截断（实测 79 个 OK，但留余量）
  const CHUNK = 80;
  const allPairs = [];
  const allSkipped = [];

  for (let i = 0; i < ids.length; i += CHUNK) {
    const chunk = ids.slice(i, i + CHUNK);
    const j = await httpGetJson(API + '?room_ids=' + chunk.join(','));
    if (!j || !j.success) throw new Error('api fail');
    if (j.pairs) allPairs.push(...j.pairs);
    if (j.skipped) allSkipped.push(...j.skipped);
    log(`[重合度] 块 ${Math.floor(i / CHUNK) + 1}：${(j.pairs || []).length} 组`);
  }

  // 去重：同一对房间只留一条（a/b 归一到小 id 在前）
  const seen = new Map();
  for (const p of allPairs) {
    const a = Number(p.a_room_id), b = Number(p.b_room_id);
    if (!a || !b || a === b) continue;
    const key = a < b ? a + '-' + b : b + '-' + a;
    if (seen.has(key)) continue;
    // 统一成 a=小 id，避免同一对两条
    if (a < b) seen.set(key, p);
    else {
      // 交换 a/b 视角
      seen.set(key, {
        a_room_id: b, b_room_id: a,
        a_total: p.b_total, b_total: p.a_total,
        intersection: p.intersection, shared_guard: p.shared_guard,
        a_in_b_percent: p.b_in_a_percent, b_in_a_percent: p.a_in_b_percent,
        a_levels: p.b_levels, b_levels: p.a_levels,
        a_guard: p.b_guard, b_guard: p.a_guard
      });
    }
  }

  return { pairs: [...seen.values()], skipped: allSkipped };
}

module.exports = { fetchAllOverlap };
