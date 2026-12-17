// 【2026-12-12】金额计算唯一入口。
// 起因：盲盒事件在 archive.js 被当成普通礼物算成 price×count（虚高 2.98 倍），
//       但盲盒页面走 revealedPrice 是对的 —— 同一个概念两段代码各算一遍，必然对不上。
// 现在统一到这里，所有页面都调这个函数。

// 礼物金额（元）
// 盲盒事件：revealedPrice 已经是「这批开出礼物的合计标价」，不能再乘 count
// 普通礼物：price（单价）× count（连击数）
function giftAmount(e) {
  if (!e) return 0;
  const rv = e.revealedPrice;
  if (e.boxName && rv !== undefined && rv !== null && Number(rv) >= 0) {
    return Number(rv) || 0;
  }
  const price = Number(e.price) || 0;
  const cnt = Math.max(1, Number(e.count) || 1);
  return price * cnt;
}

// 舰长金额（元）—— 单条是否够格计入的判断，跨条去重仍由调用方处理：
// 1. 「开通了X长」官方标价那条：若附近没有真实价才计入（见 saneRealNear）
// 2. 真实价 >= 100 元：直接用
// 3. 舰长 0.1 折上舰（1.9 元）按官方原价 198 元计（只涉及舰长，不提督/总督）
function guardAmount(e) {
  if (!e) return 0;
  const p = Number(e.price) || 0;
  if (p >= 100) return p;
  // 0.1 折上舰（舰长红包券，1.9 元）：主播收益按官方原价 198 元计（只涉及舰长）
  if (p > 0 && Number(e.guardLevel || e.guard_level) === 3) return 198;
  return 0;
}

// 是否是「官方标价」那条（开通了舰长 / 开通了提督 / 开通了总督）
function isOfficialGuardText(t) {
  return /^开通了(舰长|提督|总督)$/.test(String(t || ''));
}

module.exports = { giftAmount, guardAmount, isOfficialGuardText };