// 场次详情：从紧凑块里算出流水 / Top 榜 / 结构分布
// 主站的 /api/session/detail 直接查 danmaku 表，v2 里那张表是空的，
// 所以这里用 dm_blob 解码后的结果重算一遍，返回结构保持一致。

const zlib = require('zlib');
const { giftAmount, guardAmount } = require('../../lib/amount');

// 切点之前：列表页用外部数据，详情页用本地录制，两者口径不同。
// 原来这里又写死了一遍一个固定日期 —— 切点应以
//   lib/cutover.js 为单一来源，否则以后改切点时这里会悄悄不同步。
const { CUTOVER_MS: PRE_CUTOVER_MS } = require('./cutover');
function isPreCutover(db, sessionId) {
  try {
    const r = db.prepare('SELECT start_ms FROM live_session WHERE session_id=?').get(sessionId);
    if (!r || !r.start_ms) return false;
    return Number(r.start_ms) < PRE_CUTOVER_MS;
  } catch (e) { return false; }
}
const { decodeEvents } = require('../../lib/codec-decode');
// 上舰等级统一口径：优先文案，其次 guardLevel，最后月单价
const { resolveGuardLevel } = require('../../lib/guard-pair');

// onlyType: 只要这一种事件类型（解码时立即丢弃其他，避免构造大数组）
function loadEvents(db, sessionId, limitCap, onlyType) {
  const sm = db.prepare('SELECT skey FROM session_map WHERE session_id=?').get(sessionId);
  if (!sm) return [];
  const out = [];

  // 1) 已归档的块
  const rows = db.prepare('SELECT payload FROM dm_blob WHERE skey=? ORDER BY seq_from').all(sm.skey);
  for (const b of rows) {
    let evs;
    try { evs = decodeEvents(JSON.parse(zlib.gunzipSync(b.payload))); } catch (e) { continue; }
    for (const e of evs) {
      if (onlyType != null && e.type !== onlyType) continue;
      out.push(e);
    }
    if (limitCap && out.length > limitCap) break;
  }

  // 2) 热区（正在直播的场次还没归档，数据在 dm_hot 里）
  //    不合并这一块的话，直播中的场次详情流水/Top 全是 0
  try {
    const hot = db.prepare(
      'SELECT ts_ms, uid, type, text, extra, color, size, mode, medal_name, medal_level, guard_level' +
      ' FROM dm_hot WHERE skey=? ORDER BY seq'
    ).all(sm.skey);
    for (const h of hot) {
      if (onlyType != null && Number(h.type) !== onlyType) continue;
      let price;
      try {
        const x = JSON.parse(h.extra || '{}');
        // 舰长（type 3）改用 price：多月舰长的 total_coin 是旧解析器
        //   乘过月数的（12月提督会变 N 元），price 才是真实总价。
        //   礼物（type 2）的 total_coin 是 B站原生连击总价，仍然正确。
        if (h.type === 3) price = (Number(x.price) || 0) / 1000;
        else if (h.type === 2) price = (Number(x.total_coin) || 0) / 1000;
        else if (h.type === 4) price = Number(x.price) || 0;
      } catch (e) {}
      out.push({
        uid: h.uid, type: h.type, ts: h.ts_ms, text: h.text || '',
        medalName: h.medal_name || '', medalLevel: h.medal_level || 0,
        guardLevel: h.guard_level || 0, price,
        color: h.color, size: h.size, mode: h.mode
      });
    }
  } catch (e) {}

  return out;
}

// 舰长去重：同一个人 2 秒内的两条舰长事件算一次（V1 标价 + V2 实付）
function dedupGuard(list) {
  // 原来保留「价格更高」的那条 —— 但官方标价永远 ≥ 真实价
  // （提督官方 1998 / 首月实付 1598），所以每次都会选错，舰长金额偏高。
  // 例：某场按旧算法 ￥…（错）→ 改后 ￥…（对）。
  //
  // 正确规则和 lib/archive.js 一致：
  //   丢弃「开通了X长」这种纯固定文案（官方标价），保留「开通X长 N月」（真实价）。
  //   时间窗口与 archive.js 对齐（现为 10000ms）。
  const isOfficial = (t) => /^开通了(舰长|提督|总督)$/.test(String(t || ''));
  const kept = [];
  const used = new Set();
  for (let i = 0; i < list.length; i++) {
    const a = list[i];
    if (used.has(i)) continue;
    let best = a;
    for (let k = i + 1; k < list.length; k++) {
      const b = list[k];
      if (used.has(k)) continue;
      // 同 archive.js，5秒→10秒（配对网络抖动导致的延迟）
      if (b.uid === a.uid && Math.abs(b.ts - a.ts) <= 10000) {
        used.add(k);
        const bOff = isOfficial(b.text);
        const curOff = isOfficial(best.text);
        if (curOff && !bOff) best = b;                    // 当前是官方价、遇到真实价 → 换成真实价
        else if (!curOff && bOff) { /* 保留当前真实价 */ }
        else if ((b.price || 0) > (best.price || 0)) best = b;
      }
    }
    // 归档块里的 guardLevel 可能是「该用户当时的在册等级」，不是本次上舰等级；按文案/价格重判一次
    const lv = resolveGuardLevel(best);
    if (lv) best.guardLevel = lv;
    kept.push(best);
  }
  return kept;
}

function buildDetail(db, sessionId, unameOf) {
  // ===== 快路径：归档时已把 7 项算进 dm_session_stat，直接读表即可。 =====
  // 原来每次都要 loadEvents 解压整场事件（44k 条 → 1.1 秒），其实大部分数据早就存好了。
  // 覆盖不全（老场次没有 user_struct）时自动回退到下面的解压路径。
  // 注意：这里不返回 delta —— 调用方（/api/session/detail 分支 A）会用 Object.assign
  // 把它自己算好的 delta 合并进来，且 det 优先，所以不能返回空 delta 覆盖它。
  try {
    const sm = db.prepare('SELECT skey FROM session_map WHERE session_id=?').get(sessionId);
    const st = sm ? db.prepare('SELECT * FROM dm_session_stat WHERE skey=?').get(sm.skey) : null;
    const hot = sm && db.prepare('SELECT 1 FROM dm_hot WHERE skey=? LIMIT 1').get(sm.skey);
    const pending = sm && db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='dm_session_stat_pending'").get() &&
      db.prepare('SELECT 1 FROM dm_session_stat_pending WHERE skey=?').get(sm.skey);
    if (st && st.user_struct && st.rev_min && !hot && !pending) {
      const J = (x, dflt) => { try { return x ? JSON.parse(x) : dflt; } catch (e) { return dflt; } };
      const nmOf = (uid) => {
        try { const u = db.prepare('SELECT uname FROM user WHERE uid=?').get(uid); return u ? u.uname : ('UID ' + uid); }
        catch (e) { return 'UID ' + uid; }
      };
      const fill = (arr) => (arr || []).map(x => Object.assign({}, x, { uname: x.uname || nmOf(x.uid) }));
      return {
        flow: {
          giftN: st.gift_cnt || 0, guardN: st.guard_cnt || 0, scN: st.sc_cnt || 0,
          payUsers: st.payer_count || 0,
          gift: st.gift_income || 0, guard: st.guard_income || 0, sc: st.sc_income || 0
        },
        topPay: fill(J(st.top_payers, [])),
        topSc: fill(J(st.top_sc, [])),
        topSpeaker: fill(J(st.top_speakers, [])),
        // 本场流水集中度
        //   预聚合表 top_payers 只存了 Top5，算不了 Top10。
        //   但全量解码单场只要 23ms 左右（远低于「慢」的预期），
        //   所以这里直接解码算完整口径，不再用残缺的 Top5 凑数。
        //   解码失败就退回 Top5 版本，标 top_n=5 让前端说明。
        pay_conc: (() => {
          try {
            const ev = loadEvents(db, sessionId, 999999);
            // 盲盒按开出价：礼物走 giftAmount、舰长 guardAmount 并去重（与 byUid / archive 同口径）
            const evGift = ev.filter(e => e.type === 2 && giftAmount(e) > 0);
            const evGuard = dedupGuard(ev.filter(e => e.type === 3));
            const evSc = ev.filter(e => e.type === 4);
            const m = new Map();
            for (const e of [...evGift, ...evGuard, ...evSc]) {
              if (!e.uid) continue;
              const amt = e.type === 2 ? giftAmount(e) : (e.type === 3 ? guardAmount(e) : (Number(e.price) || 0));
              m.set(e.uid, (m.get(e.uid) || 0) + amt);
            }
            const arr = [...m.entries()].sort((a, b) => b[1] - a[1]);
            const tot = arr.reduce((s, x) => s + x[1], 0);
            if (tot <= 0) return null;
            const sn = (n) => arr.slice(0, n).reduce((s, x) => s + x[1], 0);
            const p1n = Math.max(1, Math.ceil(arr.length * 0.01));
            const r2 = (v) => Math.round(v * 100) / 100;
            return {
              total: r2(tot), payers: arr.length,
              top1: sn(1) / tot, top5: sn(5) / tot, top10: sn(10) / tot, top1pct: sn(p1n) / tot,
              top1_amt: r2(sn(1)), top5_amt: r2(sn(5)), top10_amt: r2(sn(10)), top1pct_amt: r2(sn(p1n)),
              top1pct_n: p1n, top_n: 10
            };
          } catch (e) {
            // 解码失败：退回预聚合的 Top5
            const tp = J(st.top_payers, []);
            const tot = Number(st.total_income) || 0;
            if (tot <= 0 || !tp.length) return null;
            const s = (n) => tp.slice(0, n).reduce((a, x) => a + (Number(x.amount) || 0), 0);
            const pc = st.payer_count || tp.length;
            const p1n = Math.max(1, Math.ceil(pc * 0.01));
            return {
              total: Math.round(tot * 100) / 100, payers: pc,
              top1: s(1) / tot, top5: s(5) / tot, top1pct: p1n <= tp.length ? s(p1n) / tot : null, top10: null,
              top1_amt: Math.round(s(1) * 100) / 100, top5_amt: Math.round(s(5) * 100) / 100,
              top10_amt: null, top1pct_amt: p1n <= tp.length ? Math.round(s(p1n) * 100) / 100 : null,
              top1pct_n: p1n, top_n: 5
            };
          }
        })(),
        // 集中度：预聚合表只存了 Top5，算不了 Top10，
        //   这里用「Top5 发言占比」代替，字段名照样叫 concentration，
        //   但 top_n=5 会随返回一起给出，前端标注清楚是 Top5 还是 Top10。
        concentration: (() => {
          const ts = J(st.top_speakers, []);
          const tot = st.danmaku_count || 0;
          const top5 = ts.slice(0, 5).reduce((a, x) => a + (x.n || 0), 0);
          return tot > 0 ? Math.round((top5 / tot) * 1000) / 1000 : null;
        })(),
        top_n: 5,
        topText: J(st.top_texts, []),
        topGift: J(st.top_gift, []),
        guards: fill(J(st.guard_list, [])),
        structure: J(st.user_struct, []),
        speakers: st.speaker_count || 0,
        rev_min: J(st.rev_min, null),
        // 切点前的场次：列表页外部数据 vs 详情页本地录制，口径不同
        pre_cutover: isPreCutover(db, sessionId),
        pre_cutover_note: '12.10 之前录制数据有误，故采用外部数据；但单场详情来自本地录制，与列表页外部数据口径不同',
        _fast: 1
      };
    }
  } catch (e) { console.error('[buildDetail 快路径失败]', e.message); }

  const all = loadEvents(db, sessionId);

  // 用户名兜底：紧凑格式不存 uname，榜单里的 uid 会显示成数字
  try {
    const needU = new Set();
    for (const e of all) if (e.uid && !e.uname) needU.add(e.uid);
    if (needU.size) {
      const stmtU = db.prepare('SELECT uname FROM user WHERE uid=?');
      const cacheU = new Map();
      for (const e of all) {
        if (!e.uid || e.uname) continue;
        let nm = cacheU.get(e.uid);
        if (nm === undefined) { try { const r = stmtU.get(e.uid); nm = r ? r.uname : null; } catch (err) { nm = null; } cacheU.set(e.uid, nm); }
        if (nm) e.uname = nm;
      }
    }
  } catch (e) {}

  // 牌子兜底（三级优先，）
  // 原因：SEND_GIFT_V2 走的 protobuf 里牌子没解析出来（parser.js 第 413 行写死空值），
  //       导致「弹幕有牌子、送礼没牌子」。
  // 优先用【本场】该用户发弹幕时的牌子 —— 这才是当时真正戴的那块；
  // 本场没发过言，才退回 user 表里的最近牌子。
  try {
    // 第一级：本场内 uid → 牌子（从弹幕事件里取）
    const sessionMedal = new Map();
    for (const e of all) {
      if (e.uid && e.type === 1 && e.medalName) sessionMedal.set(e.uid, { n: e.medalName, l: e.medalLevel || 0 });
    }
    for (const e of all) {
      if (!e.uid || e.medalName || e.type < 2 || e.type > 4) continue;
      const m = sessionMedal.get(e.uid);
      if (m) { e.medalName = m.n; e.medalLevel = m.l; }
    }
    const need = new Set();
    for (const e of all) if (e.uid && e.type >= 2 && e.type <= 4 && !e.medalName) need.add(e.uid);
    if (need.size) {
      const stmt = db.prepare('SELECT medal_name, medal_level FROM user WHERE uid=?');
      const cache = new Map();
      for (const e of all) {
        if (!e.uid || e.medalName || e.type < 2 || e.type > 4) continue;
        let u = cache.get(e.uid);
        if (u === undefined) { try { u = stmt.get(e.uid) || null; } catch (err) { u = null; } cache.set(e.uid, u); }
        if (u && u.medal_name) { e.medalName = u.medal_name; e.medalLevel = u.medal_level || 0; }
      }
    }
  } catch (e) { /* 兜底失败不影响主流程 */ }

  const gift = all.filter(e => e.type === 2);
  const guard = dedupGuard(all.filter(e => e.type === 3));
  const sc = all.filter(e => e.type === 4);

  // 舰长金额统一走 guardAmount：0.1 折上舰（舰长 1.9 元）按官方原价 198 元计，
  // 和 archive.js 的规则保持一致，否则详情页会比统计页多出红包那部分小额
  const sum = (arr) => arr.reduce((a, e) => a + (e.type === 2 ? giftAmount(e) : (e.type === 3 ? guardAmount(e) : (Number(e.price) || 0))), 0);
  // 免费礼物不计入付费人数 / Top 付费
  const paidGift = gift.filter(e => giftAmount(e) > 0);
  const payUids = new Set([...paidGift, ...guard, ...sc].map(e => e.uid).filter(u => u > 0));

  // Top 付费
  const byUid = new Map();
  for (const e of [...paidGift, ...guard, ...sc]) {
    if (!e.uid) continue;
    let o = byUid.get(e.uid);
    if (!o) { o = { uid: e.uid, uname: '', medal_name: e.medalName || '', medal_level: e.medalLevel || 0, times: 0, amount: 0 }; byUid.set(e.uid, o); }
    o.times++;
    o.amount += e.type === 2 ? giftAmount(e) : (e.type === 3 ? guardAmount(e) : (Number(e.price) || 0));   // 盲盒按开出价
  }
  // 本场流水集中度：Top1/5/10/1% 付费占比
  //   用手上已有的 byUid（全量，不是只有 Top5），零额外开销。
  //   口径和其它地方一致：按 uid 累加 礼物+舰长+SC 的金额。
  const paySorted = [...byUid.values()].sort((a, b) => b.amount - a.amount);
  const payTotal = paySorted.reduce((s, x) => s + x.amount, 0);
  const sumTop = (n) => paySorted.slice(0, n).reduce((s, x) => s + x.amount, 0);
  const p1n = Math.max(1, Math.ceil(paySorted.length * 0.01));
  const conc = payTotal > 0 ? {
    total: Math.round(payTotal * 100) / 100,
    payers: paySorted.length,
    top1: sumTop(1) / payTotal,
    top5: sumTop(5) / payTotal,
    top10: sumTop(10) / payTotal,
    top1pct: sumTop(p1n) / payTotal,
    top1_amt: Math.round(sumTop(1) * 100) / 100,
    top5_amt: Math.round(sumTop(5) * 100) / 100,
    top10_amt: Math.round(sumTop(10) * 100) / 100,
    top1pct_amt: Math.round(sumTop(p1n) * 100) / 100,
    top1pct_n: p1n
  } : null;

  const topPay = paySorted.slice(0, 5);

  // SC Top5
  const scMap = new Map();
  for (const e of sc) {
    if (!e.uid) continue;
    let o = scMap.get(e.uid);
    if (!o) { o = { uid: e.uid, uname: '', medal_name: e.medalName || '', times: 0, amount: 0, sample: '', text: '' }; scMap.set(e.uid, o); }
    o.times++; o.amount += giftAmount(e);   // 盲盒走 revealedPrice
    if (!o.text && e.text) { o.text = e.text; o.sample = e.text; }
  }
  const topSc = [...scMap.values()].sort((a, b) => b.amount - a.amount).slice(0, 5);

  // 发言 Top5
  const spk = new Map();
  for (const e of all) {
    if (e.type !== 1 || !e.uid) continue;
    let o = spk.get(e.uid);
    if (!o) { o = { uid: e.uid, uname: '', medal_name: e.medalName || '', medal_level: e.medalLevel || 0, n: 0 }; spk.set(e.uid, o); }
    o.n++;
  }
  const spkSorted = [...spk.values()].sort((a, b) => b.n - a.n);
  const topSpeaker = spkSorted.slice(0, 5);
  // 本场集中度：Top10 发言用户的弹幕占全场弹幕的比例
  //   从「主播总览」表里挪过来的指标（用户要求放到详情页）。
  //   越低越健康：0.05 说明弹幕很分散，0.8 说明就那几个人在说。
  const spkTotal = spkSorted.reduce((a, x) => a + x.n, 0) || 1;
  const top10n = spkSorted.slice(0, 10).reduce((a, x) => a + x.n, 0);
  const concentration = Math.round((top10n / spkTotal) * 1000) / 1000;

  // 高频弹幕 Top5
  const txt = new Map();
  for (const e of all) {
    if (e.type !== 1 || !e.text) continue;
    txt.set(e.text, (txt.get(e.text) || 0) + 1);
  }
  const topText = [...txt.entries()].sort((a, b) => b[1] - a[1]).slice(0, 5).map(([text, n]) => ({ text, n }));

  // 礼物 Top5
  const gf = new Map();
  for (const e of gift) {
    const k = e.text || e.boxName || '礼物';
    let o = gf.get(k);
    if (!o) { o = { gname: k, times: 0, amount: 0 }; gf.set(k, o); }
    o.times++; o.amount += giftAmount(e);   // 盲盒按开出价
  }
  const topGift = [...gf.values()].sort((a, b) => b.amount - a.amount).slice(0, 5);

  // 舰长名单
  const guards = guard.map(e => ({
    uid: e.uid, uname: '', guard_level: e.guardLevel || 0,
    price: Number(e.price) || 0, ts_ms: e.ts, text: e.text || ''
  })).sort((a, b) => b.ts_ms - a.ts_ms).slice(0, 50);

  // 灯牌结构（前端要的是 {cat, users, msgs}，不是事件类型计数）
  const cats = { none: { cat: 'none', users: 0, msgs: 0 }, medal: { cat: 'medal', users: 0, msgs: 0 },
                 cap: { cat: 'cap', users: 0, msgs: 0 }, adm: { cat: 'adm', users: 0, msgs: 0 },
                 gov: { cat: 'gov', users: 0, msgs: 0 }, anon: { cat: 'anon', users: 0, msgs: 0 } };
  const seen = {};
  for (const e of all) {
    if (e.type !== 1) continue;                 // 发言口径只算弹幕
    let k;
    if (!e.uid) k = 'anon';
    else if (e.guardLevel === 1) k = 'gov';
    else if (e.guardLevel === 2) k = 'adm';
    else if (e.guardLevel === 3) k = 'cap';
    else if (e.medalName) k = 'medal';
    else k = 'none';
    cats[k].msgs++;
    if (e.uid) seen[k] = seen[k] || new Set();
    if (e.uid) seen[k].add(e.uid);
  }
  const structure = ['none', 'medal', 'cap', 'adm', 'gov', 'anon'].map(k => ({
    cat: k, msgs: cats[k].msgs, users: seen[k] ? seen[k].size : (k === 'anon' ? cats[k].msgs : 0)
  })).filter(x => x.msgs > 0);

  // 补昵称
  const fill = (arr) => {
    for (const r of arr) {
      if (r.uname) continue;
      try { const u = db.prepare('SELECT uname FROM user WHERE uid=?').get(r.uid); if (u) r.uname = u.uname || ''; } catch (e) {}
    }
    return arr;
  };
  fill(topPay); fill(topSc); fill(topSpeaker); fill(guards);

  // 流水增量序列：每分钟累计值（收入只增不减）
  // 前端画堆叠柱状图用。只在有事件时才算，guard 已去重（dedupGuard 的结果）。
  const revMin = (function () {
    try {
      const row = db.prepare('SELECT start_ms, end_ms FROM live_session WHERE session_id=?').get(sessionId);
      if (!row || !row.start_ms) return null;
      const t0 = Number(row.start_ms);
      const t1 = Number(row.end_ms) || (all.length ? Number(all[all.length - 1].ts) : t0);
      const nMin = Math.max(1, Math.ceil((t1 - t0) / 60000));
      if (nMin < 2) return null;
      const g = new Array(nMin).fill(0), gu = new Array(nMin).fill(0), sc2 = new Array(nMin).fill(0);
      const put = (arr, e) => {
        const mi = Math.min(nMin - 1, Math.max(0, Math.floor(((Number(e.ts) || t0) - t0) / 60000)));
        // 礼物金额统一走 lib/amount（盲盒用 revealedPrice，不再乘 count）
        arr[mi] += e.type === 2 ? giftAmount(e) : (Number(e.price) || 0);
      };
      // gift/sc 直接用原始事件；guard 用去重后的数组（避免同一次开通算两遍）
      for (const e of gift) put(g, e);
      for (const e of guard) put(gu, e);
      for (const e of sc) put(sc2, e);
      const cg = [], cgu = [], cs = [], ct = [];
      let ag = 0, agu = 0, asc = 0;
      for (let i = 0; i < nMin; i++) {
        ag += g[i]; agu += gu[i]; asc += sc2[i];
        cg.push(Math.round(ag * 100) / 100);
        cgu.push(Math.round(agu * 100) / 100);
        cs.push(Math.round(asc * 100) / 100);
        ct.push(Math.round((ag + agu + asc) * 100) / 100);
      }
      return { start: t0, n: nMin, gift: cg, guard: cgu, sc: cs, total: ct };

    } catch (e) { return null; }
  })();

  return {
    flow: {
      giftN: gift.length, guardN: guard.length, scN: sc.length,
      payUsers: payUids.size,
      gift: sum(gift), guard: sum(guard), sc: sum(sc)
    },
    rev_min: revMin,
    topPay, topSc, topSpeaker, topText, topGift, guards, structure,
    pay_conc: conc,   // 本场流水集中度（Top1/5/10/1% 占比）
    speakers: spk.size,
    concentration,   // Top10 发言用户弹幕占比（0~1）
    top_n: 10,       // 这个值是 Top10 算的；快路径是 Top5 算的
    // 前端会读 d.delta.fans / d.delta.guardDelta，绝不能返回 null
    // 切点前的场次：列表页是外部数据，详情页是本地录制
    pre_cutover: isPreCutover(db, sessionId),
    pre_cutover_note: '12.10 之前录制数据有误，故采用外部数据；但单场详情来自本地录制，与列表页口径不同',
    delta: (() => {
      const d = { fans: null, guardDelta: null };
      try {
        const row = db.prepare('SELECT start_fans, end_fans, start_guard_total, end_guard_total, start_fans_src FROM live_session WHERE session_id=?').get(sessionId);
        if (row) {
          // 粉丝净增：下播时的粉丝数 - 开播时（回填的历史场次用 fans_daily 当天值，精度到天）
          if (row.start_fans != null && row.end_fans != null) d.fans = row.end_fans - row.start_fans;
          // 舰队净增：下播时的舰队总人数 - 开播时
          if (row.start_guard_total != null && row.end_guard_total != null) d.guardDelta = row.end_guard_total - row.start_guard_total;
          d.src = row.start_fans_src || 'live';   // daily = 回填（精度到天）
        }
      } catch (e) {}
      return d;
    })()
  };
}

module.exports = { loadEvents, buildDetail };