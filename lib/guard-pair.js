'use strict';
/**
 * 上舰（总督/提督/舰长）事件归并与等级判定 —— 全站单一口径
 *
 * 为什么需要它：
 *   1) B站一次上舰会发两条 type=3 消息：
 *        V1 GUARD_BUY          文案「开通了总督」    extra.src='v1'       价格=官方标价
 *        V2 USER_TOAST_MSG_V2  文案「开通总督 1月」  extra.src='toast_v2' 价格=真实实付总价
 *      两条是同一笔。逐条计数会让笔数/等级翻倍，必须合成一笔。
 *   2) 旧归档块把 guard_level 存在「用户表」里（每个 uid 一个值），
 *      解码后该用户在这一块里的所有事件都继承同一个等级 —— 哪怕他是先用弹幕后才上舰。
 *      所以等级不能只信 guardLevel，要优先看事件自带的文案。
 *
 * 等级判定优先级（取第一个非 0）：
 *   1. 事件文案里的「总督/提督/舰长」（每条事件独立存，最可靠）
 *   2. 事件自带 guardLevel（新归档块 payload[3] / dm_hot 列）
 *   3. 月单价（总价 ÷ 月数）：>=8000 总督 / >=800 提督 / >=50 舰长
 *      用月单价而不是总价，才能把「12 个月的提督（约 1.96 万元）」判成提督。
 */

const MERGE_MS = 10000;          // 与 app/lib/sessiondetail.js、lib/archive.js 的去重窗口一致
const NAMES = { 1: '总督', 2: '提督', 3: '舰长' };

function levelFromText(text) {
  const s = String(text || '');
  if (!s) return 0;
  if (s.indexOf('总督') >= 0) return 1;
  if (s.indexOf('提督') >= 0) return 2;
  if (s.indexOf('舰长') >= 0) return 3;
  return 0;
}

function levelFromUnitPrice(price, months) {
  const p = Number(price) || 0;
  if (p <= 0) return 0;
  const n = Math.max(1, Number(months) || 1);
  const unit = p / n;
  if (unit >= 8000) return 1;
  if (unit >= 800) return 2;
  if (unit >= 50) return 3;
  return 0;
}

/** 单条事件能确定的等级（可能为 0） */
function resolveGuardLevel(e) {
  if (!e) return 0;
  const lv = levelFromText(e.text);
  if (lv) return lv;
  const gl = Number(e.guardLevel);
  if (gl >= 1 && gl <= 3) return gl;
  return levelFromUnitPrice(e.price, e.months != null ? e.months : e.count);
}

// 官方标价文案：只有等级，没有月数
function isOfficial(text) { return /^开通了(总督|提督|舰长)$/.test(String(text || '')); }
// 真实实付文案：带月数
function isReal(text) { return /^开通(总督|提督|舰长)\s*\d+/.test(String(text || '')); }

/**
 * 把一批 type=3 事件合并成「笔」
 * @param {Array} list [{uid, ts, text, guardLevel, price, months}]
 * @returns {Array} [{uid, ts, lv, price, months, hasOfficial, hasReal}]
 */
function pairGuards(list) {
  const src = (list || []).filter(e => e && Number(e.uid) > 0);
  src.sort((a, b) => (a.ts || 0) - (b.ts || 0));
  const used = new Array(src.length).fill(false);
  const out = [];
  for (let i = 0; i < src.length; i++) {
    if (used[i]) continue;
    const a = src[i];
    used[i] = true;
    let mate = -1;
    for (let k = i + 1; k < src.length; k++) {
      if (used[k]) continue;
      const b2 = src[k];
      if (b2.uid !== a.uid) continue;
      const dt = Math.abs((b2.ts || 0) - (a.ts || 0));
      if (dt > MERGE_MS) break;          // 已按时间排序，后面的只会更远
      // 只合并「标价 + 实付」互补的两条；两条实付说明是两次购买，不能并
      const pairOk = (isOfficial(a.text) && isReal(b2.text)) || (isReal(a.text) && isOfficial(b2.text));
      if (pairOk) { mate = k; break; }
    }
    let best = a;
    if (mate >= 0) {
      used[mate] = true;
      const b2 = src[mate];
      // 金额/文案以实付那条为准
      best = isReal(a.text) ? a : b2;
      const official = isReal(a.text) ? b2 : a;
      let lv = levelFromText(best.text) || levelFromText(official.text) || resolveGuardLevel(best) || resolveGuardLevel(official);
      out.push({ uid: best.uid, ts: best.ts, lv, price: Number(best.price) || 0,
        months: Number(best.months != null ? best.months : best.count) || 1,
        hasOfficial: true, hasReal: true });
      continue;
    }
    out.push({ uid: a.uid, ts: a.ts, lv: resolveGuardLevel(a), price: Number(a.price) || 0,
      months: Number(a.months != null ? a.months : a.count) || 1,
      hasOfficial: isOfficial(a.text), hasReal: isReal(a.text) });
  }
  return out;
}

/** 汇总：笔数 / 各等级笔数 / 去重人数 */
function summarizeGuard(list) {
  const purchases = pairGuards(list);
  const users = new Set();
  let lv1 = 0, lv2 = 0, lv3 = 0;
  for (const p of purchases) {
    if (p.uid) users.add(p.uid);
    if (p.lv === 1) lv1++;
    else if (p.lv === 2) lv2++;
    else if (p.lv === 3) lv3++;
  }
  return { cnt: purchases.length, lv1, lv2, lv3, users, purchases };
}

module.exports = { MERGE_MS, NAMES, levelFromText, levelFromUnitPrice, resolveGuardLevel, pairGuards, summarizeGuard, isOfficial, isReal };
