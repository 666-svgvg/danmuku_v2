/** 归档：热区 -> blob 分块 + 倒排暂存 + 单场统计（支持增量） */
const { splitBlocks, packChunk } = require('./block');
const { giftAmount, guardAmount } = require('./amount');
const { unpackBlock } = require('./codec');
const { priceOf, wordCloud, BLOCK_SIZE } = require('./store');

function parseExtra(extra) {
  if (!extra) return null;
  try { return typeof extra === "string" ? JSON.parse(extra) : extra; }
  catch { return null; }
}

/**
 * 精确计算单场统计：从 blob 解码全部弹幕后统计
 * 归档可能分多次，累加不可靠，所以统计一律全量重算
 */
function computeStats(db, skey) {
  const t0 = Date.now();
  const blks = db.prepare("SELECT seq_from, payload FROM dm_blob WHERE skey=? ORDER BY seq_from").all(skey);
  if (!blks.length) return null;

  let dmCount = 0, interact = 0;
  const payers = new Set(), speakers = new Set();
  const guardMax = new Map(), medalMax = new Map();
  let giftIncome = 0, guardIncome = 0, scIncome = 0;
  let boxCount = 0, boxCost = 0, boxOpened = 0;
  const payerAmt = new Map(), speakerCnt = new Map(), textCnt = new Map();
  const scList = [], texts = [];
  // 【2026-12-11】预计算改造：详情页要的 7 项在归档时算好，读表即得，不用再解压。
  let giftCntN = 0, guardCntN = 0, scCntN = 0;
  const giftMap = new Map();            // 礼物名 → {gname, times, amount}
  const guardList = [];                 // 本场上舰记录
  const cats = { none: { cat: "none", users: new Set(), msgs: 0 },
                 medal: { cat: "medal", users: new Set(), msgs: 0 },
                 cap: { cat: "cap", users: new Set(), msgs: 0 },
                 adm: { cat: "adm", users: new Set(), msgs: 0 },
                 gov: { cat: "gov", users: new Set(), msgs: 0 },
                 anon: { cat: "anon", users: new Set(), msgs: 0 } };
  const revG = new Map(), revGu = new Map(), revSc = new Map();
  let _firstTs = 0, _lastTs = 0;

  setGuardScan(collectSaneReal(blks));
  for (const b of blks) {
    const { events } = unpackBlock(b.payload);
    for (const e of events) {
      const uid = Number(e.uid) || 0;
      const type = Number(e.type) || 1;
      const price = Number(e.price) || 0;      // 已是单价（元）
      const giftCnt = Math.max(1, Number(e.count) || 1);   // 连击数：礼物要乘，舰长/SC 不乘

      if (type === 1) {
        dmCount++;
        if (uid > 0) { speakers.add(uid); speakerCnt.set(uid, (speakerCnt.get(uid) || 0) + 1); }
        // 【2026-12-11】弹幕构成：按牌籍分类（和 sessiondetail 的 structure 同口径）
        {
          const glv = Number(e.guardLevel || 0);
          const k = !uid ? "anon" : glv === 1 ? "gov" : glv === 2 ? "adm" : glv === 3 ? "cap"
                  : (e.medalName ? "medal" : "none");
          cats[k].msgs++;
          if (uid) cats[k].users.add(uid);
        }
        const tx = String(e.text || "");
        if (tx) { if (tx.length <= 30) textCnt.set(tx, (textCnt.get(tx) || 0) + 1); texts.push(tx); }
      } else {
        interact++;
      }

      if (uid > 0 && type >= 2 && type <= 4) {
        // [2026-12-17] 免费礼物（银瓜子/0 元）保留记录，但不计入付费人数
        if (!(type === 2 && giftAmount(e) <= 0)) payers.add(uid);   // 【2026-12-11】笔数与明细（预计算）
        {
          const _t = Number(e.ts) || 0;
          if (!_firstTs || _t < _firstTs) _firstTs = _t;
          if (_t > _lastTs) _lastTs = _t;
          const _mi = Math.floor(_t / 60000);
          const _amt0 = price * (type === 2 ? giftCnt : 1);
          if (type === 2) {
            giftCntN++;
            const gk = String(e.text || e.boxName || "礼物");
            let go = giftMap.get(gk);
            if (!go) { go = { gname: gk, times: 0, amount: 0 }; giftMap.set(gk, go); }
            go.times++; go.amount += _amt0;
          } else if (type === 3) {
            const _off0 = isDupGuardText(e.text);
            if (!(_off0 && saneRealNear(uid, _t))) {
              guardCntN++;
              guardList.push({ uid: uid, guard_level: Number(e.guardLevel || 0) || 0,
                price: price, ts_ms: _t, text: String(e.text || "") });
            }
          } else { scCntN++; }
          // 流水增量：只统计「有效金额」——舰长被去重的那条不计
          let _eff0 = _amt0;
          if (type === 3 && isDupGuardText(e.text) && saneRealNear(uid, _t)) _eff0 = 0;
          if (_eff0 > 0) {
            const mp = type === 2 ? revG : type === 3 ? revGu : revSc;
            mp.set(_mi, (mp.get(_mi) || 0) + _eff0);
          }
        }
        // 【2026-12-11 修】payerAmt 原来无条件加 price，舰长的两条事件（官方标价 + 真实价）
        // 都算进去了 → 付费 TOP 金额翻倍。现在改成先算出「本条有效金额」再累加。
        let _effAmt = price * (type === 2 ? giftCnt : 1);
        // 【2026-12-12】盲盒改用 revealedPrice（开出合计），普通礼物仍 price×count
        if (type === 2) giftIncome += giftAmount(e);
        else if (type === 3) {
          // 2026-12-10: 舰长去重 + 价格校验
          // 只算「开通X长 N月」那条（真实价），但价格 <100 元说明 payload 缺字段
          // （实测示例主播 12-07 批量续费有 18 条解出 1.9），此时让官方标价那条顶上。
          const _off = isDupGuardText(e.text);
          const _ts = Number(e.ts) || 0;
          const _ga = guardAmount(e);   // 0.1 折上舰（1.9 元）→ 官方原价 198
          if (!_off && _ga > 0) { guardIncome += _ga; _effAmt = _ga; }
          else if (_off && !saneRealNear(uid, _ts)) guardIncome += price;
          else _effAmt = 0;          // 被去重的那条不计入付费 TOP
        }
        else scIncome += price;
        payerAmt.set(uid, (payerAmt.get(uid) || 0) + _effAmt);   // ← 移到去重之后再累加
      }

      if (uid > 0) {
        // 【2026-12-10】guardMax 改成只记「本场开通」的等级，不再记「在场」
        // 原来记在场等级，导致 guard_cap 变成「本场有多少舰长发过言」（无意义）
        if (type === 3 && !isDupGuardText(e.text)) {
          const gl = Number(e.guardLevel || 0) || 3;
          if (!guardMax.has(uid) || gl > guardMax.get(uid)) guardMax.set(uid, gl);
        } else if (!guardMax.has(uid)) {
          guardMax.set(uid, 0);   // 未开通的标记为 0，用于 medalOnly 判断
        }
        const ml = Number(e.medalLevel || 0);
        if (!medalMax.has(uid) || ml > medalMax.get(uid)) medalMax.set(uid, ml);
      }

      // 盲盒：解码后 boxName / boxPrice 已还原（万元->元在 codec 里做过）
      if (type === 2 && e.boxName) {
        boxCount++;
        boxCost += Number(e.boxPrice || 0);
        boxOpened += Number(e.revealedPrice || 0);
      }

      if (type === 4) scList.push({ uid, amount: price, text: String(e.text || "").slice(0, 60) });
    }
  }

  let g1 = 0, g2 = 0, g3 = 0, medalOnly = 0;
  for (const gl of guardMax.values()) {
    if (gl === 1) g1++; else if (gl === 2) g2++; else if (gl === 3) g3++;
  }
  for (const [u, gl] of guardMax) {
    if (gl === 0 && (medalMax.get(u) || 0) > 0) medalOnly++;
  }

  const topP = [...payerAmt.entries()].sort((a, b) => b[1] - a[1]).slice(0, 5)
    .map(([u, a]) => ({ uid: u, amount: Math.round(a * 100) / 100 }));
  // 【2026-12-12 修】原来直接取前 5 条明细，没有 times/uname/sample，
  // 前端渲染成「undefined次」。改成先按 uid 聚合再取前 5。
  const scAgg = new Map();
  for (const x of scList) {
    let o = scAgg.get(x.uid);
    if (!o) { o = { uid: x.uid, amount: 0, times: 0, text: x.text || '', sample: x.text || '' }; scAgg.set(x.uid, o); }
    o.times++;
    o.amount = Math.round((o.amount + (Number(x.amount) || 0)) * 100) / 100;
    if (!o.sample && x.text) { o.sample = x.text; o.text = x.text; }
  }
  const topSc = [...scAgg.values()].sort((a, b) => b.amount - a.amount).slice(0, 5);
  const topSp = [...speakerCnt.entries()].sort((a, b) => b[1] - a[1]).slice(0, 5)
    .map(([u, n]) => ({ uid: u, n }));
  const topTx = [...textCnt.entries()].sort((a, b) => b[1] - a[1]).slice(0, 5)
    .map(([t, n]) => ({ text: t, n }));
  // [2026-12-11] 7 items precomputed at archive time
  const topGiftArr = [...giftMap.values()].sort((a, b) => b.amount - a.amount).slice(0, 5)
    .map(x => ({ gname: x.gname, times: x.times, amount: Math.round(x.amount * 100) / 100 }));
  const guardListArr = guardList.sort((a, b) => b.ts_ms - a.ts_ms).slice(0, 50)
    .map(x => ({ uid: x.uid, guard_level: x.guard_level, price: x.price, ts_ms: x.ts_ms, text: x.text }));
  const userStructArr = Object.keys(cats).map(k => ({ cat: k, users: cats[k].users.size, msgs: cats[k].msgs }));
  const revMinJson = (function () {
    try {
      if (!_firstTs || !_lastTs || _lastTs <= _firstTs) return null;
      const nMin = Math.max(2, Math.ceil((_lastTs - _firstTs) / 60000) + 1);
      const base = Math.floor(_firstTs / 60000);
      const g = new Array(nMin).fill(0), gu = new Array(nMin).fill(0), s2 = new Array(nMin).fill(0);
      for (const [mi, v] of revG) { const k = mi - base; if (k >= 0 && k < nMin) g[k] += v; }
      for (const [mi, v] of revGu) { const k = mi - base; if (k >= 0 && k < nMin) gu[k] += v; }
      for (const [mi, v] of revSc) { const k = mi - base; if (k >= 0 && k < nMin) s2[k] += v; }
      const cg = [], cgu = [], cs = [], ct = [];
      let ag = 0, agu = 0, asc = 0;
      for (let i = 0; i < nMin; i++) {
        ag += g[i]; agu += gu[i]; asc += s2[i];
        cg.push(Math.round(ag * 100) / 100);
        cgu.push(Math.round(agu * 100) / 100);
        cs.push(Math.round(asc * 100) / 100);
        ct.push(Math.round((ag + agu + asc) * 100) / 100);
      }
      return JSON.stringify({ start: _firstTs, n: nMin, gift: cg, guard: cgu, sc: cs, total: ct });
    } catch (e) { return null; }
  })();

  const total = Math.round((giftIncome + guardIncome + scIncome) * 100) / 100;
  db.prepare(
    "INSERT INTO dm_session_stat (skey,danmaku_count,interact_count,payer_count,speaker_count," +
    "guard_gov,guard_adm,guard_cap,medal_only,gift_income,guard_income,sc_income,total_income," +
    "box_count,box_cost,box_opened,top_payers,top_sc,top_speakers,top_texts,word_cloud," +
    "gift_cnt,guard_cnt,sc_cnt,user_struct,top_gift,guard_list,rev_min) " +
    "VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) " +
    "ON CONFLICT(skey) DO UPDATE SET " +
    "danmaku_count=excluded.danmaku_count, interact_count=excluded.interact_count, " +
    "payer_count=excluded.payer_count, speaker_count=excluded.speaker_count, " +
    "guard_gov=excluded.guard_gov, guard_adm=excluded.guard_adm, guard_cap=excluded.guard_cap, " +
    "medal_only=excluded.medal_only, gift_income=excluded.gift_income, " +
    "guard_income=excluded.guard_income, sc_income=excluded.sc_income, " +
    "total_income=excluded.total_income, box_count=excluded.box_count, " +
    "box_cost=excluded.box_cost, box_opened=excluded.box_opened, " +
    "top_payers=excluded.top_payers, top_sc=excluded.top_sc, " +
    "top_speakers=excluded.top_speakers, top_texts=excluded.top_texts, " +
    "word_cloud=excluded.word_cloud," +
    "gift_cnt=excluded.gift_cnt, guard_cnt=excluded.guard_cnt, sc_cnt=excluded.sc_cnt," +
    "user_struct=excluded.user_struct, top_gift=excluded.top_gift, guard_list=excluded.guard_list, rev_min=excluded.rev_min"
  ).run(
    skey, dmCount, interact, payers.size, speakers.size,
    g1, g2, g3, medalOnly,
    Math.round(giftIncome * 100) / 100,
    Math.round(guardIncome * 100) / 100,
    Math.round(scIncome * 100) / 100, total,
    boxCount, Math.round(boxCost * 100) / 100, Math.round(boxOpened * 100) / 100,
    JSON.stringify(topP), JSON.stringify(topSc), JSON.stringify(topSp), JSON.stringify(topTx),
    JSON.stringify(wordCloud(texts, 20)),
    giftCntN, guardCntN, scCntN,
    JSON.stringify(userStructArr),
    JSON.stringify(topGiftArr),
    JSON.stringify(guardListArr),
    revMinJson);

  // 写入月度去重用户表
  const sess = db.prepare("SELECT start_ms FROM session_map WHERE skey=?").get(skey);
  if (sess && sess.start_ms) {
    const d = new Date(sess.start_ms + 8 * 3600 * 1000);
    const month = d.getUTCFullYear() + "-" + String(d.getUTCMonth() + 1).padStart(2, "0");
    const ins = db.prepare(
      "INSERT INTO dm_month_user(month,uid,spoke,paid) VALUES(?,?,?,?) " +
      "ON CONFLICT(month,uid) DO UPDATE SET " +
      "spoke=MAX(dm_month_user.spoke, excluded.spoke), " +
      "paid=MAX(dm_month_user.paid, excluded.paid)"
    );
    db.exec("BEGIN");
    try {
      for (const u of speakers) ins.run(month, u, 1, payers.has(u) ? 1 : 0);
      for (const u of payers) if (!speakers.has(u)) ins.run(month, u, 0, 1);
      db.exec("COMMIT");
    } catch (e) { db.exec("ROLLBACK"); throw e; }
  }

  return { skey, ms: Date.now() - t0, rows: dmCount + interact };
}

/**
 * 归档一个场次（增量：只处理 seq > 已归档最大 seq 的部分）
 * 支持断线重连、直播分段、多次归档，不会丢数据
 */
function archiveSession(db, skey, opts) {
  const lastSeq = db.prepare("SELECT COALESCE(MAX(seq_to),0) m FROM dm_blob WHERE skey=?").get(skey).m;
  const rows = db.prepare("SELECT * FROM dm_hot WHERE skey=? AND seq>? ORDER BY seq").all(skey, lastSeq);
  if (!rows.length) return { skipped: true, blocks: 0, empty: true };

  const t0 = Date.now();
  const blocks = splitBlocks(rows, BLOCK_SIZE, lastSeq).map(packChunk);
  const insBlob = db.prepare("INSERT INTO dm_blob(skey,seq_from,seq_to,payload,n_items) VALUES(?,?,?,?,?)");
  const insPos = db.prepare("INSERT INTO dm_user_pos_pending(uid,skey,seq,type) VALUES(?,?,?,?)");
  let bytes = 0;

  // ---- 累加器 ----
  let dmCount = 0, interact = 0;
  const payers = new Set(), speakers = new Set();
  const guardMax = new Map(), medalMax = new Map();
  let giftIncome = 0, guardIncome = 0, scIncome = 0;
  let boxCount = 0, boxCost = 0, boxOpened = 0;
  const payerAmt = new Map(), speakerCnt = new Map(), textCnt = new Map();
  const scList = [], texts = [];

  db.exec("BEGIN");
  try {
    for (const b of blocks) {
      insBlob.run(skey, b.seqFrom, b.seqTo, b.payload, b.nItems);
      bytes += b.payload.length;
    }

    setGuardScan(collectSaneRealRows(rows));
    for (const r of rows) {
      const uid = Number(r.uid) || 0;
      const type = Number(r.type) || 1;
      if (uid > 0) insPos.run(uid, skey, r.seq, type);

      if (type === 1) {
        dmCount++;
        if (uid > 0) { speakers.add(uid); speakerCnt.set(uid, (speakerCnt.get(uid) || 0) + 1); }
        const tx = String(r.text || "");
        if (tx) {
          if (tx.length <= 30) textCnt.set(tx, (textCnt.get(tx) || 0) + 1);
          texts.push(tx);
        }
      } else {
        interact++;
      }

      if (uid > 0 && type >= 2 && type <= 4) {
        // 【2026-12-10】priceOf 返回的是单价，礼物要乘连击数
        let amt = priceOf(type, r.extra);
        if (type === 2) amt = amt * Math.max(1, Number(r.count) || 1);
        // [2026-12-17] 免费礼物（银瓜子/0 元）保留记录，但不计入付费人数
        if (!(type === 2 && amt <= 0)) payers.add(uid);
        // 【2026-12-11 修】同 computeStats：payerAmt 不能无条件累加，
        // 舰长的两条事件会让付费 TOP 翻倍。
        let _eff2 = amt;
        if (type === 2) {
          // 【2026-12-12 修】这里循环变量是 r 不是 e。之前误写成 giftAmount(e)，
          // 抛 ReferenceError → archiveSession 整体失败 → archiveOnEnd 收尾失败 →
          // 该场次永远不归档（示例主播 12-11 那场就是这么丢的）。
          const _bf = r.boxName && r.revealedPrice != null;
          giftIncome += _bf ? (Number(r.revealedPrice) || 0) : amt;
        }
        else if (type === 3) {
          const _t3 = r.text || (r.extra && r.extra.text);
          const _off3 = isDupGuardText(_t3);
          const _ts3 = Number(r.ts) || 0;
          const _ga3 = guardAmount({ price: amt, guard_level: r.guard_level, text: _t3 });   // 0.1 折上舰 → 198
          if (!_off3 && _ga3 > 0) { guardIncome += _ga3; _eff2 = _ga3; }
          else if (_off3 && !saneRealNear(uid, _ts3)) guardIncome += amt;
          else _eff2 = 0;
        }   // 去重同上
        else scIncome += amt;
        payerAmt.set(uid, (payerAmt.get(uid) || 0) + _eff2);
      }

      if (uid > 0) {
        // 同上：只记「本场开通」等级
        if (type === 3 && !isDupGuardText(r.text || r.extra && r.extra.text)) {
          const gl = Number(r.guard_level || 0) || 3;
          if (!guardMax.has(uid) || gl > guardMax.get(uid)) guardMax.set(uid, gl);
        } else if (!guardMax.has(uid)) {
          guardMax.set(uid, 0);
        }
        const ml = Number(r.medal_level || 0);
        if (!medalMax.has(uid) || ml > medalMax.get(uid)) medalMax.set(uid, ml);
      }

      // 盲盒：extra.blind = {box_name, box_price, cost_yuan, revealed_yuan}
      if (type === 2 && r.extra) {
        const o = parseExtra(r.extra);
        const bl = o && o.blind;
        if (bl && typeof bl === "object" && bl.box_name) {
          boxCount++;
          const c = Number(bl.cost_yuan || 0);
          const rv = Number(bl.revealed_yuan || 0);
          if (isFinite(c) && c > 0) boxCost += c;
          else { const cp = Number(bl.box_price || 0); if (isFinite(cp) && cp > 0) boxCost += cp / 1000; }
          if (isFinite(rv) && rv > 0) boxOpened += rv;
        }
      }

      if (type === 4) {
        scList.push({ uid, amount: priceOf(4, r.extra), text: String(r.text || "").slice(0, 60) });
      }
    }

    // 只删已归档的部分
    db.prepare("DELETE FROM dm_hot WHERE skey=? AND seq<=?").run(skey, rows[rows.length - 1].seq);
    db.exec("COMMIT");
  } catch (err) { db.exec("ROLLBACK"); throw err; }

  // 统计在 computeStats 里精确计算（归档可能分多次，累加不可靠）
  if (opts && opts.finalize) computeStats(db, skey);

  return { skipped: false, blocks: blocks.length, rows: rows.length, bytes, ms: Date.now() - t0 };
}

// 【2026-12-10】大航海重复计数去重
// B站对一次大航海开通会推两条事件（相差约 100ms）：
//   {"text":"开通了舰长",   "price":198}   ← 官方固定文案，price 恒为标价
//   {"text":"开通舰长 1月", "price":138}   ← 真实价格（138/168/198）
// 两条都算会让金额翻倍（实测示例主播 12-08 偏高 61%）。
// 规则：丢弃「开通了X长」这种纯固定文案的那条。
var _guardCache = null;
function collectSaneRealRows(rows) {
  const out = [];
  for (const r of rows) {
    if (Number(r.type) !== 3) continue;
    const t = r.text || (r.extra && r.extra.text);
    if (isDupGuardText(t)) continue;
    const pr = Number(r.price) || 0;
    if (pr < 100) continue;
    out.push({ uid: Number(r.uid) || 0, ts: Number(r.ts) || 0 });
  }
  return out;
}

function collectSaneReal(blks) {
  const out = [];
  for (const b of blks) {
    let ev; try { ev = unpackBlock(b.payload).events; } catch (e) { continue; }
    for (const e of ev) {
      if (Number(e.type) !== 3) continue;
      if (isDupGuardText(e.text)) continue;
      const pr = Number(e.price) || 0;
      if (pr < 100) continue;
      out.push({ uid: Number(e.uid) || 0, ts: Number(e.ts) || 0 });
    }
  }
  return out;
}

function saneRealNear(uid, ts) {
  if (!_guardCache) return false;
  for (var i = 0; i < _guardCache.length; i++) {
    var r = _guardCache[i];
    // [2026-12-16 改] 5秒→10秒：实测有用户两条上舰事件相隔 7 秒（网络抖动），
    //   5 秒窗口配对失败导致官方标价被重复计入（安晚aWa 12-14 差 198 元）。
    //   10 秒仍能区分「下一次开通」（通常几分钟以上）。
    if (r.uid === uid && Math.abs(r.ts - ts) <= 10000) return true;
  }
  return false;
}
function setGuardScan(list) { _guardCache = list; }

// 【2026-12-10】舰长/提督/总督的合法真实价（元）。
// 红包中奖者只付 0.1 折（舰长 1.9 元），那是红包价不是真实价，必须按官方标价还原。
// 用价格表校验，不再用「<100」这种魔法阈值。
const GUARD_REAL_PRICES = { 1: [15998, 19998], 2: [1598, 1998], 3: [138, 168, 198] };
const GUARD_OFFICIAL_PRICES = { 1: 19998, 2: 1998, 3: 198 };

function guardLevelOf(text) {
  const t = String(text || '');
  if (t.indexOf('总督') >= 0) return 1;
  if (t.indexOf('提督') >= 0) return 2;
  if (t.indexOf('舰长') >= 0) return 3;
  return 0;
}

// 真实价是否合法：等于已知价，或是已知价的整数倍（多月购买）
function isValidGuardPrice(text, price) {
  const lv = guardLevelOf(text);
  const list = GUARD_REAL_PRICES[lv] || [];
  const p = Number(price) || 0;
  if (p <= 0) return false;
  for (const base of list) {
    const k = Math.round(p / base);
    if (k >= 1 && Math.abs(p - base * k) < 0.005) return true;
  }
  return false;
}

function officialGuardPrice(text) {
  return GUARD_OFFICIAL_PRICES[guardLevelOf(text)] || 0;
}

function isDupGuardText(text) {
  return /^开通了(舰长|提督|总督)$/.test(String(text || ''));
}

module.exports = { archiveSession, computeStats };