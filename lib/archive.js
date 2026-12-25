/** 归档：热区 -> blob 分块 + 倒排暂存 + 单场统计（支持增量） */
const { splitBlocks, packChunk } = require('./block');
const { giftAmount, guardAmount } = require('./amount');
const { unpackBlock } = require('./codec');
const { wordCloud, BLOCK_SIZE } = require('./store');

function parseExtra(extra) {
  if (!extra) return null;
  try { return typeof extra === "string" ? JSON.parse(extra) : extra; }
  catch { return null; }
}

/**
 * 精确计算单场统计：从 blob 解码全部弹幕后统计
 * 归档可能分多次，累加不可靠，所以统计一律全量重算
 */
function calculateStats(blks, startMs) {
  const t0 = Date.now();
  startMs = Number(startMs) || 0;   // 开播时刻（session-full 的 per_min 以它为 0 分钟；不知道就 0 → 不算 sf_per_min）
  if (!blks.length) return null;

  let dmCount = 0, interact = 0;
  const payers = new Set(), speakers = new Set();
  const anonSpeakers = new Set();   // 匿名弹幕（uid=0）按 user_hash 去重计「发言用户」
  const guardMax = new Map(), medalMax = new Map();
  let giftIncome = 0, guardIncome = 0, scIncome = 0;
  let boxCount = 0, boxCost = 0, boxOpened = 0;
  const payerAmt = new Map(), speakerCnt = new Map(), textCnt = new Map();
  const scList = [], texts = [];
  // 预计算改造：详情页要的 7 项在归档时算好，读表即得，不用再解压。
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
  // session-full 快路径：归档时顺便把 session-full 要的也算好（读表即得，不用再解压整场）
  let sfChars = 0, sfMedal = 0, sfGdm = 0, sfAllEv = 0;
  const sfEvTypes = {};            // 事件类型名 → 条数（同 session-full 的 evTypes）
  const sfPm = new Map();          // 相对开播分钟 → 弹幕条数
  const sfTexts = new Map();       // 文本（不限长度） → {n, first, last}
  const sfSpk = new Map();         // uid → {n, first, last, medal, mlv, guard}
  const sfRevG = new Map(), sfRevGu = new Map(), sfRevSc = new Map();   // 相对开播分钟 → 该分钟收入

  setGuardScan(collectSaneReal(blks));
  for (const b of blks) {
    const { events } = unpackBlock(b.payload);
    for (const e of events) {
      const uid = Number(e.uid) || 0;
      const uh = e.user_hash ? String(e.user_hash) : '';   // 匿名弹幕（uid=0）的兜底身份
      const type = Number(e.type) || 1;
      const price = Number(e.price) || 0;      // 已是单价（元）
      const giftCnt = Math.max(1, Number(e.count) || 1);   // 连击数：礼物要乘，舰长/SC 不乘

      sfAllEv++;
      { const _tk = type === 1 ? '弹幕' : type === 2 ? '礼物' : type === 3 ? '上舰' : type === 4 ? 'SC'
                : type === 5 ? '标题' : type === 6 ? '分区' : type === 9 ? '封禁' : type === 14 ? '点赞' : '其他';
        sfEvTypes[_tk] = (sfEvTypes[_tk] || 0) + 1; }

      if (type === 1) {
        dmCount++;
        if (startMs > 0) { const _mi0 = Math.max(0, Math.floor(((Number(e.ts) || startMs) - startMs) / 60000)); sfPm.set(_mi0, (sfPm.get(_mi0) || 0) + 1); }
        if (e.medalName) sfMedal++;
        if (Number(e.guardLevel) > 0) sfGdm++;
        if (uid > 0) {
          let _so = sfSpk.get(uid);
          if (!_so) { _so = { n: 0, first: Number(e.ts) || 0, last: Number(e.ts) || 0, medal: '', mlv: 0, guard: 0 }; sfSpk.set(uid, _so); }
          _so.n++;
          const _st1 = Number(e.ts) || 0;
          if (_st1 < _so.first) _so.first = _st1;
          if (_st1 > _so.last) _so.last = _st1;
          if (e.medalName) { _so.medal = e.medalName; _so.mlv = Number(e.medalLevel) || 0; }
          if (Number(e.guardLevel) > 0) _so.guard = Number(e.guardLevel);
        }
        if (uid > 0) { speakers.add(uid); speakerCnt.set(uid, (speakerCnt.get(uid) || 0) + 1); }
        else if (uh) { anonSpeakers.add(uh); speakerCnt.set('h:' + uh, (speakerCnt.get('h:' + uh) || 0) + 1); }
        // 弹幕构成：按牌籍分类（和 sessiondetail 的 structure 同口径）
        //   匿名弹幕（uid=0 但有 user_hash）也按 guard/medal 正常归类（原来一律算 anon）
        {
          const glv = Number(e.guardLevel || 0);
          const k = glv === 1 ? "gov" : glv === 2 ? "adm" : glv === 3 ? "cap"
                  : (e.medalName ? "medal" : (uid > 0 || uh ? "none" : "anon"));
          cats[k].msgs++;
          if (uid) cats[k].users.add(uid); else if (uh) cats[k].users.add('h:' + uh);
        }
        const tx = String(e.text || "");
        if (tx) {
          if (tx.length <= 30) textCnt.set(tx, (textCnt.get(tx) || 0) + 1); texts.push(tx);
          sfChars += tx.length;
          let _to = sfTexts.get(tx);
          if (!_to) { _to = { n: 0, first: Number(e.ts) || 0, last: Number(e.ts) || 0 }; sfTexts.set(tx, _to); }
          _to.n++;
          const _tt = Number(e.ts) || 0;
          if (_tt < _to.first) _to.first = _tt;
          if (_tt > _to.last) _to.last = _tt;
        }
      } else {
        interact++;
      }

      if (uid > 0 && type >= 2 && type <= 4) {
        // 免费礼物（银瓜子/0 元）保留记录，但不计入付费人数
        if (!(type === 2 && giftAmount(e) <= 0)) payers.add(uid);   // 笔数与明细（预计算）
        {
          const _t = Number(e.ts) || 0;
          if (!_firstTs || _t < _firstTs) _firstTs = _t;
          if (_t > _lastTs) _lastTs = _t;
          const _mi = Math.floor(_t / 60000);
          const _amt0 = type === 2 ? giftAmount(e) : price;   // 盲盒用开出价（rev_min / top_gift 跟着改）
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
          // session-full 快路径的分钟收入：按「相对开播的分钟」分桶，口径照 session-full 原逻辑
          //   （礼物：盲盒用 revealedPrice、其余 price×count；舰长：直接用 price，「开通了X长」那条记 0；SC：price）
          if (startMs > 0) {
            const _sfi = Math.max(0, Math.floor(((_t || startMs) - startMs) / 60000));
            let _sfa = (type === 2 && e.boxName && e.revealedPrice !== undefined && e.revealedPrice !== null && Number(e.revealedPrice) >= 0)
              ? Number(e.revealedPrice) : price * (type === 2 ? Math.max(1, Number(e.count) || 1) : 1);
            if (type === 3 && /^开通了(舰长|提督|总督)$/.test(String(e.text || ''))) _sfa = 0;
            if (_sfa > 0) { const _mp2 = type === 2 ? sfRevG : type === 3 ? sfRevGu : sfRevSc; _mp2.set(_sfi, (_mp2.get(_sfi) || 0) + _sfa); }
          }
        }
        // payerAmt 原来无条件加 price，舰长的两条事件（官方标价 + 真实价）
        // 都算进去了 → 付费 TOP 金额翻倍。现在改成先算出「本条有效金额」再累加。
        let _effAmt = type === 2 ? giftAmount(e) : price;   // 盲盒用开出价 revealedPrice（原来 price×count=盲盒售价）
        // 盲盒改用 revealedPrice（开出合计），普通礼物仍 price×count
        if (type === 2) giftIncome += giftAmount(e);
        else if (type === 3) {
          //: 舰长去重 + 价格校验
          // 只算「开通X长 N月」那条（真实价），但价格 <100 元说明 payload 缺字段
          // （例如某主播批量续费时有多条解出 1.9），此时让官方标价那条顶上。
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
        // guardMax 改成只记「本场开通」的等级，不再记「在场」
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
  // 原来直接取前 5 条明细，没有 times/uname/sample，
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
  const topSp = [...speakerCnt.entries()].filter(([u]) => typeof u === 'number' && u > 0)
    .sort((a, b) => b[1] - a[1]).slice(0, 5)
    .map(([u, n]) => ({ uid: u, n }));
  const topTx = [...textCnt.entries()].sort((a, b) => b[1] - a[1]).slice(0, 5)
    .map(([t, n]) => ({ text: t, n }));
  // 7 items precomputed at archive time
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

  // session-full 快路径数据（5 列）：
  //   sf_extra   = {ev:全部事件数, chars:弹幕总字数, medal:带勋章弹幕数, gdm:舰长弹幕数, texts:不同文本数, types:[[类型,条数]], dmc:[无灯牌,仅灯牌,舰长,提督,总督] 弹幕数, usc:[同顺序] 用户数}
  //   sf_per_min = {start: 开播 ms, v:[每分钟弹幕数...]}；sf_speakers = 发言人 Top20；sf_texts = 文本 Top20
  //   sf_rev_min = {start: 开播 ms, g/gu/sc:[每分钟收入增量...]}
  const sfDmc = [cats.none.msgs + cats.anon.msgs, cats.medal.msgs, cats.cap.msgs, cats.adm.msgs, cats.gov.msgs];
  const _sfU = [0, 0, 0, 0, 0];
  for (const [, o] of sfSpk) { const _k = o.guard === 1 ? 4 : o.guard === 2 ? 3 : o.guard === 3 ? 2 : (o.medal ? 1 : 0); _sfU[_k]++; }
  const sfUsc = _sfU;
  const sfTypesArr = Object.keys(sfEvTypes).map(k => [k, sfEvTypes[k]]).sort((a, b) => b[1] - a[1]);
  const sfExtraJson = JSON.stringify({ ev: sfAllEv, chars: sfChars, medal: sfMedal, gdm: sfGdm, texts: sfTexts.size, types: sfTypesArr, dmc: sfDmc, usc: sfUsc });
  let sfPerMinJson = null;
  if (startMs > 0 && sfPm.size) {
    let _mx = 0;
    for (const k of sfPm.keys()) { if (k > _mx) _mx = k; }
    const _arr = new Array(_mx + 1).fill(0);
    for (const [k, v] of sfPm) _arr[k] = v;
    sfPerMinJson = JSON.stringify({ start: startMs, v: _arr });
  }
  const sfSpeakersJson = JSON.stringify([...sfSpk.entries()].map(([uid, o]) => ({ uid: uid, n: o.n, first: o.first, last: o.last, medal: o.medal, mlv: o.mlv, guard: o.guard })).sort((a, b) => b.n - a.n).slice(0, 20));
  const sfTextsJson = JSON.stringify([...sfTexts.entries()].map(([text, o]) => ({ text: text, n: o.n, first: o.first, last: o.last })).sort((a, b) => b.n - a.n).slice(0, 20));
  let sfRevJson = null;
  if (startMs > 0) {
    let _rmax = -1;
    for (const m of [sfRevG, sfRevGu, sfRevSc]) for (const k of m.keys()) if (k > _rmax) _rmax = k;
    const _rg = new Array(_rmax + 1).fill(0), _rgu = new Array(_rmax + 1).fill(0), _rsc = new Array(_rmax + 1).fill(0);
    for (const [k, v] of sfRevG) _rg[k] = v;
    for (const [k, v] of sfRevGu) _rgu[k] = v;
    for (const [k, v] of sfRevSc) _rsc[k] = v;
    sfRevJson = JSON.stringify({ start: startMs, g: _rg, gu: _rgu, sc: _rsc });
  }
  const total = Math.round((giftIncome + guardIncome + scIncome) * 100) / 100;
  let revision = 0;
  for (const b of blks) {
    const v = Number(b.seq_to) || 0;
    if (v > revision) revision = v;
  }
  return {
    ms: Date.now() - t0,
    rows: dmCount + interact,
    revision,
    statArgs: [
      dmCount, interact, payers.size, speakers.size + anonSpeakers.size,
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
      revMinJson,
      sfExtraJson, sfPerMinJson, sfSpeakersJson, sfTextsJson, sfRevJson
    ],
    speakers,
    payers
  };
}

/** 单场统计的待算标记；成功写完统计与月度表后在同一事务内删除。 */
const PENDING_STATS_TABLE = 'dm_session_stat_pending';
const PENDING_STATS_DDL = `CREATE TABLE IF NOT EXISTS dm_session_stat_pending (
  skey        INTEGER PRIMARY KEY,
  version     INTEGER NOT NULL,
  marked_ms   INTEGER NOT NULL,
  last_try_ms INTEGER,
  attempts    INTEGER NOT NULL DEFAULT 0,
  last_error  TEXT
)`;
const UPSERT_STAT_SQL =
  'INSERT INTO dm_session_stat (skey,danmaku_count,interact_count,payer_count,speaker_count,' +
  'guard_gov,guard_adm,guard_cap,medal_only,gift_income,guard_income,sc_income,total_income,' +
  'box_count,box_cost,box_opened,top_payers,top_sc,top_speakers,top_texts,word_cloud,' +
  'gift_cnt,guard_cnt,sc_cnt,user_struct,top_gift,guard_list,rev_min,' +
  'sf_extra,sf_per_min,sf_speakers,sf_texts,sf_rev_min) ' +
  'VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) ' +
  'ON CONFLICT(skey) DO UPDATE SET ' +
  'danmaku_count=excluded.danmaku_count, interact_count=excluded.interact_count, ' +
  'payer_count=excluded.payer_count, speaker_count=excluded.speaker_count, ' +
  'guard_gov=excluded.guard_gov, guard_adm=excluded.guard_adm, guard_cap=excluded.guard_cap, ' +
  'medal_only=excluded.medal_only, gift_income=excluded.gift_income, ' +
  'guard_income=excluded.guard_income, sc_income=excluded.sc_income, ' +
  'total_income=excluded.total_income, box_count=excluded.box_count, ' +
  'box_cost=excluded.box_cost, box_opened=excluded.box_opened, ' +
  'top_payers=excluded.top_payers, top_sc=excluded.top_sc, ' +
  'top_speakers=excluded.top_speakers, top_texts=excluded.top_texts, ' +
  'word_cloud=excluded.word_cloud,' +
  'gift_cnt=excluded.gift_cnt, guard_cnt=excluded.guard_cnt, sc_cnt=excluded.sc_cnt,' +
  'user_struct=excluded.user_struct, top_gift=excluded.top_gift, guard_list=excluded.guard_list, rev_min=excluded.rev_min, ' +
  'sf_extra=excluded.sf_extra, sf_per_min=excluded.sf_per_min, sf_speakers=excluded.sf_speakers, sf_texts=excluded.sf_texts, sf_rev_min=excluded.sf_rev_min';

function withWriteTransaction(db, fn) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const value = fn();
    db.exec('COMMIT');
    return value;
  } catch (err) {
    try { db.exec('ROLLBACK'); } catch (_) {}
    throw err;
  }
}

function pendingTableExists(db) {
  return !!db.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type='table' AND name=?").get(PENDING_STATS_TABLE);
}

function pendingIsMissing(err) {
  return !!err && /no such table:\s*dm_session_stat_pending\b/i.test(String(err.message || err));
}

function getPendingMarker(db, skey) {
  if (!pendingTableExists(db)) return null;
  try {
    return db.prepare('SELECT skey,version,marked_ms,last_try_ms,attempts,last_error FROM dm_session_stat_pending WHERE skey=?').get(skey) || null;
  } catch (err) {
    if (pendingIsMissing(err)) return null;
    throw err;
  }
}

function notePendingFailure(db, skey, version, err) {
  try {
    const msg = err && err.message ? err.message : String(err);
    db.prepare('UPDATE dm_session_stat_pending SET attempts=attempts+1,last_try_ms=?,last_error=? WHERE skey=? AND version=?')
      .run(Date.now(), String(msg).slice(0, 500), skey, version);
  } catch (_) { /* 失败留标；诊断信息更新失败不能盖住原始异常 */ }
}

// 必须已在 BEGIN IMMEDIATE 事务内调用：只允许与待算标记同版本的快照落库/清标。
function writeStatsIfCurrent(db, skey, calc, requirePending) {
  const marker = pendingTableExists(db)
    ? db.prepare('SELECT version FROM dm_session_stat_pending WHERE skey=?').get(skey) || null
    : null;
  if (requirePending && (!marker || Number(marker.version) !== calc.revision)) {
    return { superseded: true, cleared: 0 };
  }
  const current = Number(db.prepare('SELECT COALESCE(MAX(seq_to),0) AS v FROM dm_blob WHERE skey=?').get(skey).v) || 0;
  if (current !== calc.revision) return { superseded: true, cleared: 0 };

  db.prepare(UPSERT_STAT_SQL).run(skey, ...calc.statArgs);
  if (db.prepare("SELECT 1 FROM session_map m JOIN live_session l USING(session_id) WHERE m.skey=? AND l.status='ended'").get(skey)) {
    db.exec('CREATE TABLE IF NOT EXISTS dm_settlement_pending(skey INTEGER PRIMARY KEY,version INTEGER NOT NULL,retry_ms INTEGER NOT NULL DEFAULT 0)');
    db.prepare('INSERT INTO dm_settlement_pending(skey,version) VALUES(?,?) ON CONFLICT(skey) DO UPDATE SET version=excluded.version,retry_ms=0').run(skey,calc.revision);
  }

  // 月度去重与单场统计必须同成同败；不再另起事务，避免留下已写统计但未清标的半成品。
  const sess = db.prepare('SELECT start_ms FROM session_map WHERE skey=?').get(skey);
  if (sess && sess.start_ms) {
    const d = new Date(sess.start_ms + 8 * 3600 * 1000);
    const month = d.getUTCFullYear() + '-' + String(d.getUTCMonth() + 1).padStart(2, '0');
    const ins = db.prepare(
      'INSERT INTO dm_month_user(month,uid,spoke,paid) VALUES(?,?,?,?) ' +
      'ON CONFLICT(month,uid) DO UPDATE SET ' +
      'spoke=MAX(dm_month_user.spoke, excluded.spoke), ' +
      'paid=MAX(dm_month_user.paid, excluded.paid)'
    );
    for (const u of calc.speakers) ins.run(month, u, 1, calc.payers.has(u) ? 1 : 0);
    for (const u of calc.payers) if (!calc.speakers.has(u)) ins.run(month, u, 0, 1);
  }

  let cleared = 0;
  if (marker && Number(marker.version) === calc.revision) {
    const del = db.prepare('DELETE FROM dm_session_stat_pending WHERE skey=? AND version=?').run(skey, calc.revision);
    cleared = Number(del.changes) || 0;
  }
  return { superseded: false, cleared };
}

function finalizePendingStats(db, skey) {
  const blks = db.prepare('SELECT seq_from,seq_to,payload FROM dm_blob WHERE skey=? ORDER BY seq_from').all(skey);
  if (!blks.length) return { skey, superseded: true, cleared: 0, ms: 0, rows: 0 };
  let revision = 0;
  for (const b of blks) revision = Math.max(revision, Number(b.seq_to) || 0);
  let calc;
  try {
    calc = calculateStats(blks, sessionStartMs(db, skey));
    return withWriteTransaction(db, () => {
      const written = writeStatsIfCurrent(db, skey, calc, true);
      if (written.superseded) return { skey, superseded: true, cleared: 0, ms: calc.ms, rows: calc.rows };
      return { skey, superseded: false, cleared: written.cleared, ms: calc.ms, rows: calc.rows };
    });
  } catch (err) {
    notePendingFailure(db, skey, revision, err);
    throw err;
  }
}

function sessionStartMs(db, skey) {
  // live_session.start_ms 优先（同 session-full 的 startMs）；没有就退 session_map.start_ms
  try {
    const r = db.prepare('SELECT COALESCE(l.start_ms, m.start_ms) AS s FROM session_map m LEFT JOIN live_session l ON l.session_id = m.session_id WHERE m.skey=?').get(skey);
    return (r && Number(r.s) > 0) ? Number(r.s) : 0;
  } catch (_) { return 0; }
}

function computeStats(db, skey) {
  const started = Date.now();
  for (let attempt = 0; attempt < 4; attempt++) {
    const blks = db.prepare('SELECT seq_from,seq_to,payload FROM dm_blob WHERE skey=? ORDER BY seq_from').all(skey);
    const calc = calculateStats(blks, sessionStartMs(db, skey));
    if (!calc) return null;
    const written = withWriteTransaction(db, () => writeStatsIfCurrent(db, skey, calc, false));
    if (!written.superseded) return { skey, ms: Date.now() - started, rows: calc.rows };
  }
  throw new Error('统计快照在写入前被并发更新，未覆盖较新归档');
}

/**
 * 同步补偿待算统计：最多扫描 limit 条（默认 20），单场失败留标并继续。
 * 缺表不建表、不抛错，返回 {limit,scanned,succeeded,failed,superseded,cleared,remaining,errors,missing,ms}。
 */
function retryPendingStats(db, limit) {
  const started = Date.now();
  const raw = limit === undefined || limit === null ? 20 : Number(limit);
  const lim = Number.isFinite(raw) ? Math.max(0, Math.floor(raw)) : 20;
  const empty = missing => ({
    limit: lim, scanned: 0, succeeded: 0, failed: 0, superseded: 0, cleared: 0,
    remaining: 0, errors: [], missing, ms: Date.now() - started
  });
  let picked;
  try {
    if (!pendingTableExists(db)) return empty(true);
    picked = db.prepare('SELECT skey,version FROM dm_session_stat_pending ' +
      'ORDER BY COALESCE(last_try_ms,0) ASC, marked_ms ASC, skey ASC LIMIT ?').all(lim);
  } catch (err) {
    if (pendingIsMissing(err)) return empty(true);
    throw err;
  }
  let succeeded = 0, failed = 0, superseded = 0, cleared = 0;
  const errors = [];
  for (const p of picked) {
    const skey = Number(p.skey);
    try {
      const out = finalizePendingStats(db, skey);
      if (out.superseded) superseded++;
      else { succeeded++; cleared += out.cleared; }
    } catch (err) {
      failed++;
      errors.push({ skey, error: err && err.message ? err.message : String(err) });
    }
  }
  let remaining = 0;
  try { remaining = Number(db.prepare('SELECT COUNT(*) AS n FROM dm_session_stat_pending').get().n) || 0; }
  catch (err) { if (!pendingIsMissing(err)) throw err; }
  return { limit: lim, scanned: picked.length, succeeded, failed, superseded, cleared, remaining, errors, missing: false, ms: Date.now() - started };
}

/**
 * 归档一个场次（增量：只处理 seq > 已归档最大 seq 的部分）
 * 支持断线重连、直播分段、多次归档，不会丢数据
 */
function archiveSession(db, skey, opts) {
  const t0 = Date.now();
  for (let attempt = 0; attempt < 8; attempt++) {
    const before = Number(db.prepare('SELECT COALESCE(MAX(seq_to),0) AS m FROM dm_blob WHERE skey=?').get(skey).m) || 0;
    const rows = db.prepare('SELECT * FROM dm_hot WHERE skey=? AND seq>? ORDER BY seq').all(skey, before);
    if (!rows.length) {
      if (opts && opts.finalize) {
        const marker = getPendingMarker(db, skey);
        if (marker) {
          const out = finalizePendingStats(db, skey);
          if (out.superseded) return { skipped: true, blocks: 0, empty: true, finalized: false, superseded: true, pending: true };
          return { skipped: true, blocks: 0, empty: true, finalized: true, retried: true, cleared: out.cleared > 0, statRows: out.rows, statMs: out.ms };
        }
      }
      return { skipped: true, blocks: 0, empty: true };
    }

    const cutoff = Number(rows[rows.length - 1].seq) || before;
    // 压缩在锁外做；写事务里只做原子校验、批量插入、删热区和打标。
    const blocks = splitBlocks(rows, BLOCK_SIZE, before).map(packChunk);
    let bytes = 0;
    for (const b of blocks) bytes += b.payload.length;
    const positions = [];
    for (const r of rows) {
      const uid = Number(r.uid) || 0;
      if (uid > 0) positions.push([uid, skey, r.seq, Number(r.type) || 1]);
    }

    const committed = withWriteTransaction(db, () => {
      const now = Number(db.prepare('SELECT COALESCE(MAX(seq_to),0) AS m FROM dm_blob WHERE skey=?').get(skey).m) || 0;
      if (now !== before) return { retry: true };
      const check = db.prepare('SELECT COUNT(*) AS n, COALESCE(MAX(seq),0) AS m FROM dm_hot WHERE skey=? AND seq>? AND seq<=?').get(skey, before, cutoff);
      if (Number(check.n) !== rows.length || Number(check.m) !== cutoff) return { retry: true };

      const insBlob = db.prepare('INSERT INTO dm_blob(skey,seq_from,seq_to,payload,n_items) VALUES(?,?,?,?,?)');
      for (const b of blocks) insBlob.run(skey, b.seqFrom, b.seqTo, b.payload, b.nItems);
      const insPos = db.prepare('INSERT INTO dm_user_pos_pending(uid,skey,seq,type) VALUES(?,?,?,?)');
      for (const p of positions) insPos.run(p[0], p[1], p[2], p[3]);
      // 与落块和清热区在同一事务中，失败时整批回滚。
      db.prepare(`INSERT OR IGNORE INTO dm_archived_msg_id(skey,msg_id)
        SELECT skey,msg_id FROM dm_hot WHERE skey=? AND seq<=? AND msg_id IS NOT NULL AND msg_id<>''`).run(skey, cutoff);
      const del = db.prepare('DELETE FROM dm_hot WHERE skey=? AND seq<=?').run(skey, cutoff);
      if (Number(del.changes) !== rows.length) throw new Error('归档热区并发变化，事务已回滚');

      db.exec(PENDING_STATS_DDL);
      const version = Number(db.prepare('SELECT COALESCE(MAX(seq_to),0) AS v FROM dm_blob WHERE skey=?').get(skey).v) || 0;
      db.prepare(
        'INSERT INTO dm_session_stat_pending(skey,version,marked_ms,last_try_ms,attempts,last_error) ' +
        'VALUES(?,?,?,NULL,0,NULL) ON CONFLICT(skey) DO UPDATE SET ' +
        'version=excluded.version, marked_ms=excluded.marked_ms, ' +
        'last_try_ms=NULL, attempts=0, last_error=NULL'
      ).run(skey, version, Date.now());
      return { retry: false, version };
    });
    if (committed.retry) continue;

    const result = { skipped: false, blocks: blocks.length, rows: rows.length, bytes, ms: 0 };
    if (opts && opts.finalize) {
      const out = finalizePendingStats(db, skey);
      result.finalized = !out.superseded;
      result.superseded = out.superseded;
      result.pending = out.superseded;
      result.cleared = out.cleared > 0;
      if (!out.superseded) result.statRows = out.rows;
    }
    result.ms = Date.now() - t0;
    return result;
  }
  throw new Error('归档热区快照持续变化，未提交本次归档');
}

// 大航海重复计数去重
// B站对一次大航海开通会推两条事件（相差约 100ms）：
//   {"text":"开通了舰长",   "price":198}   ← 官方固定文案，price 恒为标价
//   {"text":"开通舰长 1月", "price":138}   ← 真实价格（138/168/198）
// 两条都算会让金额翻倍（某主播曾偏高 61%）。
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
    // 5秒→10秒：有用户两条上舰事件相隔 7 秒（网络抖动），
    //   5 秒窗口配对失败导致官方标价被重复计入（曾有场次差 198 元）。
    //   10 秒仍能区分「下一次开通」（通常几分钟以上）。
    if (r.uid === uid && Math.abs(r.ts - ts) <= 10000) return true;
  }
  return false;
}
function setGuardScan(list) { _guardCache = list; }

// 舰长/提督/总督的合法真实价（元）。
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

module.exports = { archiveSession, computeStats, retryPendingStats };
