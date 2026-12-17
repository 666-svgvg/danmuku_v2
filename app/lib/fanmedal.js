// 粉丝团成员抓取
// 接口：getFansMembersRank，每页最多 30 条，无服务端限流（实测 14 页/秒）
// 策略：凌晨 2-5 点分批，每秒 5 页（保守），抓完落库

const https = require('https');

const API = 'https://api.live.bilibili.com/xlive/general-interface/v1/rank/getFansMembersRank';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36';
const PAGE_SIZE = 30;
const MAX_PAGES = 600;

// ===== 限速策略（2026-12-07 最终版）=====
// 教训：65 个主播连续快抓，第 5 个就 -412。风控看的是「时间窗口内的总请求量」。
// 方案：按截止时间倒推每页间隔，把 2000+ 次请求平均摊到 01:00-05:00 的 4 小时里。
//   实测：2079 页 / 4 小时 = 每页 6.9 秒 = 每分钟 8.7 次请求（很安全）
//   留 30% 余量 → 每页约 4.8 秒 = 每分钟 12.4 次
// 优点：单位时间请求密度低 6 倍，且永远不会超时（间隔随剩余时间自动调整）
// 下限从 2000 → 1000（2026-12-07 实测校准）
// 依据：46 个主播 / 970 页 / 零失败，平均每页实测 1.99s（请求本身约 0.3s）
// 已知危险值：200ms 间隔（5 页/秒）会封；1000ms = 1 页/秒，仅为其 1/5
const MIN_INTERVAL_MS = 1000;   // 每页最短间隔：1 页/秒，再快不安全
const MAX_INTERVAL_MS = 15000;  // 每页最长间隔（进度超前也别拖太久）

// 根据「截止时间 + 剩余页数」算当前每页该等多久
function calcInterval(deadlineMs, pagesLeft) {
  if (pagesLeft <= 0) return MIN_INTERVAL_MS;
  const remain = deadlineMs - Date.now();
  if (remain <= 0) return MIN_INTERVAL_MS;   // 超时了就用最快速度
  const gap = remain / pagesLeft;
  return Math.max(MIN_INTERVAL_MS, Math.min(MAX_INTERVAL_MS, gap));
}

function httpGetJson(url, referer) {
  return new Promise((resolve, reject) => {
    const req = https.get(url, {
      headers: { 'User-Agent': UA, 'Referer': referer || 'https://live.bilibili.com/', 'Accept': 'application/json' }
    }, res => {
      const chunks = [];
      res.on('data', d => chunks.push(d));
      res.on('end', () => {
        try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
        catch (e) { reject(new Error('bad json')); }
      });
    });
    req.on('error', reject);
    req.setTimeout(15000, () => req.destroy(new Error('timeout')));
  });
}

/**
 * 抓取单个主播的完整粉丝团成员
 * @param {number} targetUid 主播 uid
 * @param {object} opts { onProgress(loaded,total), log }
 * @returns {Promise<{total:number, fetched:number, members:Array}>}
 */
async function fetchAllMembers(targetUid, opts) {
  const log = (opts && opts.log) || (() => {});
  const onProgress = (opts && opts.onProgress) || (() => {});
  const referer = 'https://live.bilibili.com/';

  // 第一页拿总数
  const first = await httpGetJson(`${API}?ruid=${targetUid}&page_size=${PAGE_SIZE}&page=1`, referer);
  if (first.code !== 0 || !first.data) {
    throw new Error('code ' + first.code + ' ' + (first.message || ''));
  }
  const total = Number(first.data.num) || 0;
  if (!total) return { total: 0, fetched: 0, members: [] };

  const totalPages = Math.min(MAX_PAGES, Math.ceil(total / PAGE_SIZE));
  const members = [];
  const seen = new Set();

  function pushItems(items) {
    for (const it of items || []) {
      const uid = Number(it.uid);
      if (!uid || seen.has(uid)) continue;
      seen.add(uid);
      members.push({
        uid,
        name: it.name || '',
        level: Number(it.level) || 0,
        medal_name: it.medal_name || '',
        guard_level: Number(it.guard_level) || 0,
        score: Number(it.score) || 0
      });
    }
  }

  pushItems(first.data.item);

  // 串行翻页，按截止时间动态调速
  // deadline：本次抓取任务的总截止时间（调用方传入），默认 4 小时
  const deadline = (opts && opts.deadline) || (Date.now() + 4 * 3600 * 1000);
  let banCode = 0;

  for (let page = 2; page <= totalPages; page++) {
    let items = null;
    try {
      const j = await httpGetJson(`${API}?ruid=${targetUid}&page_size=${PAGE_SIZE}&page=${page}`, referer);
      if (j.code === 0 && j.data) items = j.data.item || [];
      else if (j.code === -412 || j.code === -352) {
        // 被封：立刻停，不留恋。重试只会加重封禁
        banCode = j.code;
        throw new Error('BANNED:' + j.code);
      }
    } catch (e) {
      if (e.message.startsWith('BANNED')) throw e;
      // 网络错误：短暂等待后跳过这一页（不重试，避免放大请求）
      await new Promise(r => setTimeout(r, 5000));
    }

    if (items) pushItems(items);
    onProgress(members.length, total);

    // 按「剩余时间 / 剩余页数」动态等待
    const pagesLeft = totalPages - page + 1;
    const gap = (opts && opts.calcInterval ? opts.calcInterval(pagesLeft) : calcInterval(deadline, pagesLeft));
    await new Promise(r => setTimeout(r, gap));
  }

  return { total, fetched: members.length, members };
}

module.exports = { fetchAllMembers, PAGE_SIZE };
