/**
 * 紧凑弹幕编码器（decode.js 的镜像）
 *
 * 输入：数据库行 { uid, uname, medal_name, medal_level, guard_level, ts_ms, type, text, extra }
 * 输出：[baseTs, actors, emojiTable, events]
 */
const { T, P, TYPE_MAP } = require('./codec-decode');
const { colorToIdx, DEFAULT_COLOR_IDX } = require('./palette');

/** 从 extra JSON 取价格。礼物/舰长是毫元，SC 是元 -> 统一成毫元 */
function priceMilli(row) {
  if (!row.extra) return 0;
  let o;
  try { o = typeof row.extra === "string" ? JSON.parse(row.extra) : row.extra; } catch { return 0; }
  if (!o) return 0;
  // 银瓜子免费礼物按 0 元存（避免归档/回放时被当成 1 元）
  if (o.coin_type === 'silver') return 0;
  const p = Number(o.price || o.total_coin || 0);
  if (!isFinite(p) || p <= 0) return 0;
  // SC 的 price 单位是元，乘 1000 变毫元；其余本来就是毫元
  return row.type === 4 ? Math.round(p * 1000) : Math.round(p);
}

/** 从 extra 取数量 */
function countOf(row) {
  if (!row.extra) return 1;
  let o;
  try { o = typeof row.extra === "string" ? JSON.parse(row.extra) : row.extra; } catch { return 1; }
  const n = Number(o?.num ?? o?.combo_num ?? o?.gift_count ?? o?.count ?? 1);
  return isFinite(n) && n > 0 ? Math.round(n) : 1;
}

/** 从 extra 取盲盒信息 */
/**
 * 盲盒信息：真实结构在 extra.blind
 * {"blind":{"box_name":"心动盲盒","box_price":15000,"cost_yuan":15,"revealed_yuan":16,...}}
 * 返回 { name, cost, revealed }，单位：元
 */
function boxOf(row) {
  if (!row.extra || row.type !== 2) return {};
  let o;
  try { o = typeof row.extra === "string" ? JSON.parse(row.extra) : row.extra; } catch { return {}; }
  const bl = o && o.blind;
  if (!bl || typeof bl !== "object") return {};
  const name = typeof bl.box_name === "string" && bl.box_name.trim() ? bl.box_name : undefined;
  if (!name) return {};
  const cost0 = Number(bl.cost_yuan || 0);
  const cost = isFinite(cost0) && cost0 > 0 ? cost0 : (Number(bl.box_price || 0) / 1000);
  const rev0 = Number(bl.revealed_yuan || 0);
  const revealed = isFinite(rev0) && rev0 > 0 ? rev0 : 0;
  return { name, cost, revealed };
}

/**
 * 把一批行编码成紧凑块
 * @param {Array} rows 已按 ts_ms 升序
 * @param {object} opt { ver:1 }
 * @returns {Array} [baseTs, actors, emojiTable, events, meta]
 */
function encodeBlock(rows, opt) {
  const opts = opt || {};
  if (!rows || rows.length === 0) return [0, [], [], [], { ver: opts.ver || 1 }];

  const actors = [];
  const actorIdx = new Map();      // uid -> 1-based index
  const events = [];
  let lastTs = rows[0].ts_ms;

  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    const uid = Number(r.uid) || 0;
    const uh = uid > 0 ? "" : (r.user_hash ? String(r.user_hash) : "");   // 匿名弹幕（uid=0）才用 user_hash 当兜底身份（正常登录态不存，省空间）

    // actor 索引（uid=0 且无 user_hash → 0 表示无用户）；actor 第 5 位存 user_hash（老块没有这位于）
    let ai = 0;
    if (uid > 0 || uh) {
      const akey = uid > 0 ? uid : ("h:" + uh);
      ai = actorIdx.get(akey) || 0;
      if (!ai) {
        // 不存 uname：user 表已有全量昵称，解码后按 uid 批量查，省 49% 体积
        const actorRow = [uid, r.medal_name || "", Number(r.medal_level) || 0, Number(r.guard_level) || 0];
        if (uh) actorRow.push(uh);   // 只有匿名 actor 才带第 5 位（老格式 4 位）
        actors.push(actorRow);
        ai = actors.length;
        actorIdx.set(akey, ai);
      }
    }

    const delta = r.ts_ms - lastTs;
    lastTs = r.ts_ms;

    const m = TYPE_MAP[r.type] || TYPE_MAP[1];
    let payload;
    switch (r.type) {
      case 2: {   // 礼物
        const b = boxOf(r);
        payload = [r.text || "", countOf(r), priceMilli(r)];
        if (b.name) {
          // [3]=盲盒名 [4]=成本(毫元) [5]=开出价值(毫元，我们扩展)
          payload.push(b.name);
          payload.push(Math.round((b.cost || 0) * 1000));
          payload.push(Math.round((b.revealed || 0) * 1000));
        }
        break;
      }
      case 3: {   // 舰长/提督/总督
        // 等级是「这一条上舰事件」的属性，必须随事件存。
        //   旧格式只把 guard_level 挂在 actors（每个 uid 一个值），解码后该用户
        //   在这一块里的所有事件都会继承同一个等级，导致提督/舰长被算成总督。
        let gl = 0;
        try { const o = JSON.parse(r.extra || "{}"); gl = Number(o.guard_level) || 0; } catch (e) {}
        if (!gl) gl = Number(r.guard_level) || 0;
        payload = [r.text || "", countOf(r), priceMilli(r), gl];
        break;
      }
      case 4:     // SC
        payload = [r.text || "", priceMilli(r)];
        break;
      case 5:     // 进房（文本区分 进入/关注/分享）
        payload = [1, r.text || ""];
        break;
      case 6:     // 点赞
        payload = [countOf(r), r.text || ""];
        break;
      default:    // 弹幕
        payload = [r.text || ""];
    }

    // color/size/mode：只有弹幕需要，且默认值不存
    if (r.type === 1) {
      const ci = colorToIdx(r.color);
      const sz = Number(r.size) || 25;
      const md = Number(r.mode) || 1;
      if (ci !== DEFAULT_COLOR_IDX || sz !== 25 || md !== 1) {
        payload.push(ci);
        if (sz !== 25 || md !== 1) { payload.push(sz); if (md !== 1) payload.push(md); }
      }
    }

    events.push([delta, m.ev, ai, 0, m.pk, payload]);
  }

  return [rows[0].ts_ms, actors, [], events, { ver: opts.ver || 1 }];
}

// 与归档编码使用相同的礼物单价、数量和盲盒字段。
function normalizeGiftAmountInput(row) {
  const box = boxOf(row);
  return { price: priceMilli(row) / 1000, count: countOf(row),
    boxName: box.name, revealedPrice: Math.round((box.revealed || 0) * 1000) / 1000 };
}
module.exports = { normalizeGiftAmountInput, encodeBlock, priceMilli, countOf, boxOf };
