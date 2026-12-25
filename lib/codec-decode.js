/**
 * 紧凑弹幕编解码
 *
 * 格式照抄 danmakus（d站），解码逻辑移植自其前端 _liveId chunk。
 *
 * 顶层结构：[baseTs, actors, emojiTable, events]
 *   baseTs     起始时间戳（ms）
 *   actors     用户表 [[uid, medalName, medalLevel, guardLevel], ...]
 *              比 d站 少一个 uName（d站是 [uid, uName]）
 *              不存 uName 的原因：user 表已有全量昵称，能省约一半体积
 *   emojiTable 房间表情表 [[token, url], ...]
 *   events     事件数组 [[deltaMs, type, actorId, uploadAccountId, payloadKind, payload], ...]
 *
 * 关键压缩手段（全部来自 d站）：
 *   1. 时间是增量（只存与上一条的差值）
 *   2. 用户去重存 actors，事件只存索引（1-based，0 表示无用户）
 *   3. 事件用数组不用对象
 *   4. 整体 gzip
 */
const zlib = require('zlib');

// ===== 事件类型（d站 danmaku.js 的 l 枚举，原样保留） =====
const T = {
  Message: 0, Gift: 1, Guard: 2, SC: 3, Enter: 4, Title: 5, Area: 6,
  Pause_Stop: 7, Pause_Continue: 8, Block: 9, Warning: 10,
  Record_Start: 11, Record_Interrupt: 12, Owner: 13,
  // 我们扩展：B站「点赞」d站没有对应类型
  Like: 14,
};

// ===== payload 类型（d站 DanmakuItem 的 U 枚举，原样保留 + 扩展） =====
const P = {
  None: 0, TextMessage: 1, RoomEmojiMessage: 2, Gift: 3, Guard: 4,
  SuperChat: 5, TitleChange: 6, AreaChange: 7, Warning: 8,
  RecordStart: 9, RecordInterrupt: 10, Enter: 11,
  // 我们扩展
  Like: 12,
};

// ===== 本项目数据库 type -> (事件类型, payload类型) 映射 =====
// 数据库 type: 1弹幕 2礼物 3舰长 4SC 5进房 6点赞
const TYPE_MAP = {
  1: { ev: T.Message, pk: P.TextMessage },
  2: { ev: T.Gift, pk: P.Gift },
  3: { ev: T.Guard, pk: P.Guard },
  4: { ev: T.SC, pk: P.SuperChat },
  5: { ev: T.Enter, pk: P.Enter },
  6: { ev: T.Like, pk: P.Like },
};
// 反查：事件类型 -> 数据库 type
const EV_TO_TYPE = {};
for (const k of Object.keys(TYPE_MAP)) EV_TO_TYPE[TYPE_MAP[k].ev] = Number(k);

// ===== 解码辅助（d站原样移植） =====
const { idxToColor } = require('./palette');

function Y(e, t) { const n = e?.[t]; return typeof n === "string" ? n : ""; }
function Ht(e, t) { const n = e?.[t]; return typeof n === "number" ? n : 0; }
function Ut(e, t) { const n = e?.[t]; return typeof n === "number" && n > 0 ? n : undefined; }
function Vt(e, t) { const n = e?.[t]; return typeof n === "string" && n.trim() ? n : undefined; }
function Wt(e) { return e <= 0 ? 0 : e / 1e3; }        // 毫元 -> 元
function Gt(e) { return e === undefined ? undefined : Wt(e); }

/** 解一条事件（d站 Lt 的移植 + 扩展 Like） */
function decodeEvent(actors, emojiTable, ev, tsSum, idx, prefix) {
  const delta = ev[0], type = ev[1], actorId = ev[2];
  const uploadAccountId = ev[3], pk = ev[4], payload = ev[5];
  const actor = actorId > 0 ? actors[actorId - 1] : undefined;
  if (actorId > 0 && !actor) throw new Error("actorId 越界: " + actorId);

  const out = {
    id: (prefix ? prefix + "-" : "") + tsSum + "-" + idx,
    uid: actor?.[0] ?? 0,
    // uname 不存盘（省 49% 体积），由调用方按 uid 从 user 表批量补
    uname: "",
    // actor 第 5 位：user_hash（B站匿名弹幕 uid=0 时用它当兜底身份；老块没有）
    user_hash: actor && actor[4] ? String(actor[4]) : undefined,
    medalName: actor?.[1] ?? "",
    medalLevel: actor?.[2] ?? 0,
    guardLevel: actor?.[3] ?? 0,
    type: EV_TO_TYPE[type] || 0,
    ts: tsSum,
    text: "",
    color: "#ffffff",
    size: 25,
    mode: 1,
    price: undefined,
    count: undefined,
    boxName: undefined,
    boxPrice: undefined,
    revealedPrice: undefined,
    uploadAccountId: uploadAccountId > 0 ? uploadAccountId : undefined,
  };

  switch (pk) {
    case P.None: return out;
    case P.TextMessage: {
      out.text = Y(payload, 0);
      // color/size/mode 是可选的尾部元素，默认值不存
      if (payload && payload.length > 1) out.color = idxToColor(payload[1]);
      if (payload && payload.length > 2) out.size = Number(payload[2]) || 25;
      if (payload && payload.length > 3) out.mode = Number(payload[3]) || 1;
      return out;
    }
    case P.RoomEmojiMessage: {
      const id = Ht(payload, 0);
      if (id <= 0) throw new Error("room emoji 缺少 id");
      const em = emojiTable[id - 1];
      if (!em) throw new Error("roomEmojiId 越界: " + id);
      out.text = "[" + em[0] + "]";
      return out;
    }
    case P.Gift:
      out.text = Y(payload, 0);
      out.count = Ht(payload, 1);
      out.price = Wt(Ht(payload, 2));
      out.boxName = Vt(payload, 3);
      out.boxPrice = Gt(Ut(payload, 4));
      out.revealedPrice = Gt(Ut(payload, 5));   // 我们扩展：开出价值
      return out;
    case P.Guard:
      out.text = Y(payload, 0);
      out.count = Ht(payload, 1);
      out.price = Wt(Ht(payload, 2));
      // 新块把上舰等级存在事件里（payload[3]）。
      //   旧块没有这一位，保留 actor 上的值（那是「该用户当时的在册等级」，
      //   不等于本次上舰等级），统计时须用 lib/guard-pair.js 按文案再判一次。
      if (payload && payload.length > 3) out.guardLevel = Number(payload[3]) || 0;
      return out;
    case P.SuperChat:
      out.text = Y(payload, 0);
      out.price = Wt(Ht(payload, 1));
      return out;
    // Enter / Like 携带文本（用于区分 进入直播间/关注了主播/分享了直播间/为主播点赞了）
    case P.Enter: out.count = Ht(payload, 0); out.text = Y(payload, 1); return out;
    case P.Like: out.count = Ht(payload, 0); out.text = Y(payload, 1); return out;
    case P.Warning: case P.RecordStart: case P.RecordInterrupt:
      out.text = Y(payload, 0); return out;
    default: throw new Error("未知 payloadKind: " + pk);
  }
}

/** 解整块（d站 It 的移植） */
function decodeEvents(block, prefix) {
  const baseTs = block[0], actors = block[1], emojiTable = block[2] || [], events = block[3];
  if (!events || events.length <= 0) return [];
  const out = [];
  let ts = baseTs;
  for (let i = 0; i < events.length; i++) {
    ts += events[i][0] ?? 0;
    out.push(decodeEvent(actors, emojiTable, events[i], ts, i, prefix));
  }
  return out;
}

module.exports = { T, P, TYPE_MAP, EV_TO_TYPE, decodeEvent, decodeEvents };
