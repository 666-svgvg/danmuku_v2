// lib/parser.js — WS 事件解析（兼容 dm_v2 新格式）
// 解析器版本号：只出现在启动日志（PARSER=…）里；改了解析逻辑顺手改一下这个串
const PARSER_VERSION = 'v1';

// ---------- 极简 protobuf 解析（只需 varint / length-delimited）----------
// 保留重复字段的解析：返回 [{f, t, v|d}, ...]
// protobuf 中同名标量/消息字段可以重复出现（repeated），必须逐个处理
function pbAll(buf) {
  const out = [];
  let off = 0;
  const rv = () => {
    let v = 0, sh = 0;
    while (off < buf.length) {
      const x = buf[off++];
      v |= (x & 0x7f) << sh;
      if (!(x & 0x80)) break;
      sh += 7;
    }
    return v >>> 0;
  };
  while (off < buf.length) {
    const tag = rv(), fn = tag >>> 3, wt = tag & 7;
    if (wt === 0) out.push({ f: fn, t: 'v', v: rv() });
    else if (wt === 2) {
      const len = rv();
      out.push({ f: fn, t: 'b', d: buf.slice(off, off + len) });
      off += len;
    } else if (wt === 5) { out.push({ f: fn, t: '32', v: buf.readUInt32LE(off) }); off += 4; }
    else if (wt === 1) { out.push({ f: fn, t: 'b', d: buf.slice(off, off + 8) }); off += 8; }
    else break;
  }
  return out;
}

function pbFields(buf) {
  const out = {};
  let off = 0;
  const rv = () => {
    let v = 0, sh = 0;
    while (off < buf.length) {
      const x = buf[off++];
      v |= (x & 0x7f) << sh;
      if (!(x & 0x80)) break;
      sh += 7;
    }
    return v >>> 0;
  };
  while (off < buf.length) {
    const tag = rv(), fn = tag >>> 3, wt = tag & 7;
    if (wt === 0) {
      out[fn] = rv();
    } else if (wt === 2) {
      const len = rv();
      out[fn] = buf.slice(off, off + len);
      off += len;
    } else if (wt === 5) {
      out[fn] = buf.readUInt32LE(off); off += 4;
    } else if (wt === 1) {
      out[fn] = buf.slice(off, off + 8); off += 8;
    } else break;
  }
  return out;
}

// 解析 INTERACT_WORD_V2 的 data.pb
// 字段: 1=uid 2=uname 5=msg_type 6=roomid 7=timestamp
function parseInteractV2(pbBase64) {
  try {
    const buf = Buffer.from(pbBase64, 'base64');
    const f = pbFields(buf);
    const txt = (k) => f[k] ? f[k].toString('utf8') : '';
    return {
      uid: Number(f[1]) || 0,
      uname: txt(2),
      msg_type: Number(f[5]) || 1,
      roomid: Number(f[6]) || 0,
      ts: Number(f[7]) || 0
    };
  } catch { return null; }
}

// 安全取值
function g(o, ...path) {
  let v = o;
  for (const k of path) { if (v == null) return undefined; v = v[k]; }
  return v;
}

// 解析粉丝牌：兼容 info[3] 数组 和 dm_v2 的 medal 对象
function parseMedal(info, dmv2) {
  // 新格式：info[0].user.medal
  const m2 = g(info, 0, 'user', 'medal');
  if (m2 && typeof m2 === 'object') {
    // is_light / ruid / room_id：牌子所属
    return {
      name: m2.name || '',
      level: Number(m2.level) || 0,
      roomId: Number(m2.ruid || m2.room_id || g(m2, 'anchor', 'room_id') || 0) || 0,
      anchorName: m2.anchor_name || m2.anchor || '',
      anchorUid: Number(m2.anchor_uid || m2.uid || 0) || 0
    };
  }
  // 旧格式：info[3] = [level, name, anchor, roomid, ...]
  // 结构示例：[20,"示例牌子","示例主播",20000001,...]
  //                          [2]=主播名    [3]=牌子所属roomid
  const m1 = info[3];
  if (Array.isArray(m1)) {
    return {
      name: m1[1] || '',
      level: Number(m1[0]) || 0,
      roomId: Number(m1[3]) || 0,
      anchorName: m1[2] || '',
      anchorUid: Number(m1[12]) || 0     // 牌子所属主播 uid，用作代号
    };
  }
  return { name: '', level: 0, roomId: 0, anchorName: '', anchorUid: 0 };
}

// 解析 guard level
function parseGuard(info) {
  // 只接受 1-3 的整数（1总督 2提督 3舰长），防止颜色串等脏值混入
  const ok = v => (typeof v === 'number' && Number.isInteger(v) && v >= 1 && v <= 3) ? v : 0;
  const gl = ok(g(info, 3, 10));       // 旧格式 info[3][10]
  if (gl) return gl;
  const g2 = ok(g(info, 0, 'user', 'guard', 'level'));
  if (g2) return g2;
  const g3 = ok(g(info, 2, 7));        // info[2][7] 有时是 guard
  if (g3) return g3;
  return 0;
}

// 解析颜色（dm_v2 把真实值藏在 info[0].extra 的 JSON 字符串里）
function parseColor(info) {
  // 1) 旧版：info[0] 是数组，info[0][3] 是颜色
  if (Array.isArray(info[0]) && typeof info[0][3] === 'number') {
    return '#' + info[0][3].toString(16).padStart(6, '0');
  }
  // 2) 新版：info[0].extra 是 JSON 字符串，里面有 color
  const ex = g(info, 0, 'extra');
  if (typeof ex === 'string') {
    try {
      const o = JSON.parse(ex);
      if (typeof o.color === 'number' && o.color > 0) {
        return '#' + o.color.toString(16).padStart(6, '0');
      }
    } catch {}
  }
  // 3) 兜底：info[0].color
  const c1 = g(info, 0, 'color');
  if (typeof c1 === 'number' && c1 > 0) return '#' + c1.toString(16).padStart(6, '0');
  return '#ffffff';
}

// 解析 dm_v2 的额外信息（emoticon / reply / 表情图 / user_hash / msg_id）
function parseV2Extra(info) {
  const ex = g(info, 0, 'extra');
  if (typeof ex !== 'string') return null;
  try {
    const o = JSON.parse(ex);
    const out = {};
    if (o.emoticon_unique) out.emoticon = o.emoticon_unique;
    if (o.hit_combo) out.combo = true;
    if (o.reply_mid) { out.reply_mid = o.reply_mid; out.reply_uname = o.reply_uname; }
    if (o.is_mirror) out.mirror = true;
    // user_hash：B站内部用户哈希，打码后仍保留，可跨条追踪同一匿名用户
    if (o.user_hash) out.user_hash = o.user_hash;
    // id_str：单条消息唯一 ID
    if (o.id_str) out.msg_id = o.id_str;
    return Object.keys(out).length ? out : null;
  } catch { return null; }
}

// 单独取 user_hash / msg_id
// info[0] 可能是数组（旧格式，extra 在 info[0][15]）或对象（dm_v2）
function parseIdentity(info) {
  const out = {};
  const tryEx = (ex) => {
    if (typeof ex !== 'string') return false;
    try {
      const o = JSON.parse(ex);
      if (o.user_hash) out.user_hash = String(o.user_hash);
      if (o.id_str) out.msg_id = String(o.id_str);
      return true;
    } catch { return false; }
  };

  // 1) info[0] 是对象（dm_v2）
  const i0 = info[0];
  if (i0 && !Array.isArray(i0)) {
    if (tryEx(i0.extra)) return out;
    if (i0.user && i0.user.uid) out.uid_from_v2 = i0.user.uid;
    if (i0.content && !out.user_hash) { /* 无 hash */ }
  }

  // 2) info[0] 是数组（旧格式）：逐个位置找 extra JSON
  if (Array.isArray(i0)) {
    for (let k = 10; k < i0.length; k++) {
      const v = i0[k];
      if (typeof v === 'string' && v.length > 20) {
        if (tryEx(v)) break;
      } else if (v && typeof v === 'object' && !Array.isArray(v)) {
        if (tryEx(v.extra)) break;
      }
    }
  }
  return out;
}

// 解析字号
function parseSize(info) {
  const s1 = g(info, 0, 'font_size');
  if (typeof s1 === 'number') return s1;
  const s2 = g(info, 0, 0, 2);
  if (typeof s2 === 'number') return s2;
  return 25;
}

// 解析弹幕模式
function parseMode(info) {
  const m1 = g(info, 0, 'mode');
  if (typeof m1 === 'number' && m1 > 0) return m1;
  const m2 = g(info, 0, 0, 1);
  if (typeof m2 === 'number' && m2 > 0) return m2;
  return 1;
}

function parseMessage(j, tsMs) {
  const cmd = j.cmd || '';

  switch (cmd) {
    case 'DANMU_MSG': {
      const info = j.info || [];
      // uid: 优先 info[2][0]，兜底 dm_v2 的 info[0].user.uid
      const uid = (Array.isArray(info[2]) && info[2][0]) || g(info, 0, 'user', 'uid') || 0;
      const uname = (Array.isArray(info[2]) && info[2][1]) || g(info, 0, 'user', 'base', 'name') || '';
      const medal = parseMedal(info);
      const ident = parseIdentity(info);
      // B站隐私保护：用户隐藏身份时 uid=0 且 uname 被打码（如「晓***」）
      const anon = !Number(uid) && /\*{2,}/.test(String(uname));
      return {
        type: 1, ts_ms: tsMs,
        uid: Number(uid) || 0,
        uname,
        anonymous: anon,
        user_hash: ident.user_hash || null,
        msg_id: ident.msg_id || null,
        text: info[1] || g(info, 0, 'content') || '',
        color: parseColor(info),
        size: parseSize(info),
        mode: parseMode(info),
        medal_name: medal.name,
        medal_level: medal.level,
        medal_room_id: medal.roomId,
        medal_anchor: medal.anchorName,
        medal_uid: medal.anchorUid,
        guard_level: parseGuard(info),
        extra: parseV2Extra(info) ? JSON.stringify(parseV2Extra(info)) : null
      };
    }

    case 'USER_TOAST_MSG_V2': {
      // 上舰消息（含真实支付金额，可解决 138/168/198 无法反推的问题）
      // 结构：sender_uinfo / guard_info / pay_info / gift_info / option / toast_msg
      const d = j.data || {};
      if (!d.pay_info) return null;
      const pay = d.pay_info || {};
      const gd = d.guard_info || {};
      const si = d.sender_uinfo || {};
      const base = si.base || {};
      const ginfo = d.gift_info || {};
      const opt = d.option || {};

      const price = Number(pay.price) || 0;
      const num = Number(pay.num) || 1;          // 数量（月数）
      const unit = pay.unit || '月';
      // pay.price 本身就是「多月总价」（B站多买有折扣，已验证）：
      //   12月提督 price=N → 19,576元（÷12=N≈月价×0.82）
      //   6月舰长 N → 1,008元（÷6=N 正好月价）
      //   3月舰长 N → 504元（÷3=N 正好月价）
      //   原来写成 totalCoin = price * num，多乘了一次月数 → 12月提督被算成 234,912元。
      // glevel 要先用（原来定义在后面，TDZ 会抛 ReferenceError）
      const glevel = Number(gd.guard_level) || 0;
      // B站返回的 pay.price 就是这次的实际价格，不要用公式改：
      //   在舰续费 3 个月 = 504 元（168×3）；不在舰首开 3 个月 = 534 元（198+168×2）。
      //   按「首月+续费×(n-1)」强算会把续费的 504 改成 534（错的）。
      const totalCoin = price;

      // source: 0=付费购买, 2=赠送（B站 会先发 0 再发 2，只统计 0 避免重复）
      const source = Number(opt.source) || 0;
      if (source === 2) return null;   // 赠送的不计钱
      const gname = { 1: '总督', 2: '提督', 3: '舰长' }[glevel] || '舰队';

      return {
        type: 3, ts_ms: tsMs,
        uid: Number(si.uid) || 0,
        uname: base.name || '',
        text: `开通${gname} ${num}${unit}`,
        color: '#ffffff', size: 25, mode: 1,
        medal_name: '', medal_level: 0, guard_level: glevel,
        extra: JSON.stringify({
          kind: 'guard',
          guard_level: glevel,
          guard_name: gname,
          num,
          unit,
          price,
          total_coin: totalCoin,
          yuan: totalCoin / 1000,
          gift_id: Number(ginfo.gift_id) || 0,
          start_time: Number(gd.start_time) || 0,
          end_time: Number(gd.end_time) || 0,
          source,
          toast: d.toast_msg || '',
          src: 'toast_v2'
        })
      };
    }

    case 'SEND_GIFT_V2': {
      // B站新格式：data.pb 是 protobuf base64
      // 关键：f10（礼物详情）可以重复出现！一个盲盒可能爆出多个不同礼物
      const d = j.data || {};
      if (!d.pb) return null;
      let top, sender;
      try {
        top = pbAll(Buffer.from(d.pb, 'base64'));
        sender = (() => {
          const x = top.filter(y => y.f === 15);
          return x.length ? pbFields(x[x.length - 1].d) : {};
        })();
      } catch { return null; }

      const pick = (arr, n) => { const x = arr.filter(y => y.f === n); return x.length ? x[x.length - 1] : null; };
      const sOf = (o, k) => (o[k] && Buffer.isBuffer(o[k])) ? o[k].toString('utf8') : '';
      const nOf = (o, k) => Number(o[k]) || 0;

      // ===== 解析所有 f10（每个是一个爆出的礼物）=====
      const giftList = top.filter(y => y.f === 10).map(y => {
        const dd = pbFields(y.d);
        return {
          gift_id: nOf(dd, 1),
          tid: sOf(dd, 9),
          name: sOf(dd, 2),
          num: nOf(dd, 3) || 1,
          price: nOf(dd, 5),               // 单价（金瓜子）
          total: nOf(dd, 6),               // 实付总额
          origTotal: nOf(dd, 7),           // 原价总额
          coin: sOf(dd, 8) || 'gold',
          combined: nOf(dd, 14),           // 用户实付（盲盒总成本）
          combo: nOf(dd, 13) || nOf(dd, 3) || 1,
          action: sOf(dd, 18),
          ts: nOf(dd, 10)
        };
      });
      if (!giftList.length) return null;

      const first = giftList[0];
      const coinType = first.coin;
      const isGold = coinType === 'gold';

      // ===== 发送者 =====
      let uid = nOf(sender, 1) || 0;
      let uname = '';
      if (sender[2]) {
        try { uname = sOf(pbFields(sender[2]), 1); } catch (e) {}
      }

      // ===== 粉丝牌（sender[3]）=====
      // 通过抓包确认的结构（样本见 pb-sample.json）：
      //   sender[3] = { 1:牌子名, 2:牌子等级, 3:牌子所属主播uid, 9:是否点亮 }
      // 之前这里写死空值，导致「弹幕有牌子、送礼没牌子」，只能靠 user 表兜底（会串场）
      let medalName = '', medalLevel = 0, medalUid = 0;
      if (sender[3]) {
        try {
          const md = pbFields(sender[3]);
          medalName = sOf(md, 1) || '';
          medalLevel = nOf(md, 2) || 0;
          // 牌子所属主播 uid 是字段 10，不是 3
          // 真实样本（某主播）：{1:"某主播",2:30,3:12632256(颜色),10:10000001(主播 uid),12:26033}
          // 示例主播那次 3 恰好也是 uid，才误判成 3
          medalUid = nOf(md, 10) || 0;
        } catch (e) {}
      }

      // ===== 盲盒检测（f9）=====
      let blind = null;
      const blindField = pick(top, 9);
      if (blindField) {
        try {
          const b = pbFields(blindField.d);
          const boxPrice = Number(b[6]) || 0;          // 盲盒单价（金瓜子）
          const boxName = (b[3] && Buffer.isBuffer(b[3])) ? b[3].toString('utf8') : '';

          // 官方算法：
          //   爆出总价值 = Σ(每个礼物 price × num)
          //   盲盒总成本 = boxPrice × Σ(num)
          //   profit     = 爆出总价值 - 盲盒总成本
          let revealedSum = 0;
          let totalNum = 0;
          const revealed = [];
          for (const g of giftList) {
            const coinVal = isGold ? g.price * g.num : 0;
            revealedSum += coinVal;
            totalNum += g.num;
            revealed.push({ name: g.name, num: g.num, coin: coinVal });
          }
          const costTotal = boxPrice * totalNum;

          blind = {
            action_code: Number(b[1]) || 0,
            box_gift_id: Number(b[2]) || 0,
            box_name: boxName,
            action: (b[5] && Buffer.isBuffer(b[5])) ? b[5].toString('utf8') : '',
            box_price: boxPrice,
            total_num: totalNum,
            cost_coin: costTotal,
            cost_yuan: costTotal / 1000,
            revealed_list: revealed,                    // 多个不同的爆出礼物
            revealed_coin: revealedSum,
            revealed_yuan: revealedSum / 1000,
            profit_yuan: (revealedSum - costTotal) / 1000
          };
        } catch (e) { blind = null; }
      }

      // ===== 汇总 =====
      const totalYuan = isGold
        ? giftList.reduce((s, g) => s + g.price * g.num, 0) / 1000
        : 0;

      const nameText = giftList.length === 1
        ? first.name + ' x' + first.num
        : giftList.map(g => g.name + '×' + g.num).join(' + ');

      // 礼物去重键：SEND_GIFT_V2 每个礼物带 tid（字段 9）
      //   同包内同 (tid+gift_id) 可能多次 → 加包内序号；没有 tid 就不去重
      let _giftMsgId = null;
      if (giftList.length && giftList.every(g => g.tid)) {
        const seen = {};
        const parts = giftList.map(g => {
          const k = g.tid + ':' + g.gift_id;
          seen[k] = (seen[k] || 0) + 1;
          return k + ':' + seen[k];
        });
        _giftMsgId = 'G:' + parts.join('|');
      }

      return {
        type: 2, ts_ms: tsMs,
        msg_id: _giftMsgId,
        uid, uname,
        text: nameText,
        color: '#ffffff', size: 25, mode: 1,
        medal_name: medalName, medal_level: medalLevel, guard_level: 0,
        medal_uid: medalUid,
        extra: JSON.stringify({
          gift_name: first.name,
          gift_names: giftList.map(g => g.name),
          gift_count: giftList.length,
          gift_id: first.gift_id,
          num: giftList.reduce((s, g) => s + g.num, 0),
          price: first.price,
          total_coin: giftList.reduce((s, g) => s + (g.price * g.num), 0),
          coin_type: coinType,
          combo: first.combo,
          action: first.action,
          yuan: totalYuan,
          gift_detail: giftList,
          raw_ts: first.ts,
          src: 'v2',
          blind
        })
      };
    }
    case 'SEND_GIFT': {
      const d = j.data || {};
      // 旧版盲盒字段：blind_gift
      let blind = null;
      const bg = d.blind_gift;
      if (bg && typeof bg === 'object') {
        blind = {
          action_code: bg.gift_action || 0,
          box_gift_id: bg.original_gift_id || 0,
          box_name: bg.original_gift_name || '',
          action: bg.action || '',
          box_price: bg.blind_price || 0,
          cost_yuan: (bg.blind_price || 0) / 1000,
          revealed_gift: d.giftName || '',
          revealed_coin: d.total_coin || 0
        };
      }
      const totalCoin = d.total_coin || 0;
      const yuan = d.coin_type === 'gold' ? totalCoin / 1000 : 0;
      return {
        type: 2, ts_ms: tsMs,
        uid: d.uid || 0, uname: d.uname || '',
        text: (d.giftName || '未知礼物') + ' x' + (d.num || 1),
        color: '#ffffff', size: 25, mode: 1,
        medal_name: g(d, 'medal_info', 'medal_name') || '',
        medal_level: g(d, 'medal_info', 'level') || 0,
        guard_level: 0,
        extra: JSON.stringify({
          gift_name: d.giftName, gift_id: d.giftId, num: d.num,
          coin_type: d.coin_type, total_coin: totalCoin, price: d.price,
          action: d.action || '',
          yuan,
          src: 'v1',
          blind
        })
      };
    }

    case 'GUARD_BUY': {
      // GUARD_BUY 与 USER_TOAST_MSG_V2 是同一次上舰的两条消息：
      //   V2 有真实支付金额（price*num），V1 只有标价（198/1988/19888）
      // 抽样示例：V2 850 条、V1 947 条、成对 755 组、单独 V1 287 组
      // → 不能丢弃 V1（会丢 287 组），改为存 src='v1' 让查询层去重
      const d = j.data || {};
      // B站 偶尔把 guard_level 给成字符串 "1"，原来直接拿去做对象键，
      //   查不到就落到默认「舰长」——文案错、且下游按文案判等级会被带偏。先转数字。
      const lvl = Number(d.guard_level) || 3;
      const name = { 1: '总督', 2: '提督', 3: '舰长' }[lvl] || '舰长';
      return {
        type: 3, ts_ms: tsMs,
        uid: d.uid || 0, uname: d.username || '',
        text: `开通了${name}`,
        color: '#ffffff', size: 25, mode: 1,
        medal_name: '', medal_level: 0, guard_level: lvl,
        extra: JSON.stringify({ guard_level: lvl, price: d.price, num: d.num, gift_name: d.gift_name, src: 'v1' })
      };
    }

    case 'SUPER_CHAT_MESSAGE':
    case 'SUPER_CHAT_MESSAGE_JPN': {
      const d = j.data || {};
      return {
        type: 4, ts_ms: tsMs,
        msg_id: d.id === undefined || d.id === null || String(d.id) === "" ? null : "SC:" + String(d.id),
        uid: d.uid || 0,
        uname: g(d, 'user_info', 'uname') || d.uname || '',
        text: d.message || '',
        color: '#ffffff', size: 25, mode: 1,
        medal_name: '', medal_level: 0, guard_level: 0,
        extra: JSON.stringify({ price: d.price, id: d.id, background: d.background_color })
      };
    }

    // 红包 6 个命令 → type=7
    // 机制：NEW/V2_NEW 是「送出」（两条同 lot_id，必须去重）；
    //       START/V2_START 是「开奖」（提供 ts_draw）；
    //       WINNER_LIST/V2_WINNER_LIST 是「中奖名单」（两条同 lot_id，去重）。
    case 'POPULARITY_RED_POCKET_NEW':
    case 'POPULARITY_RED_POCKET_V2_NEW': {
      const d = j.data || {};
      const lot = Number(d.lot_id) || 0;
      if (!Number.isSafeInteger(lot) || lot <= 0) return null;
      const giftName = String(d.gift_name || '');
      // kind 判定改成「只在能确定时给值」：
      // 同一个 lot，NEW 的 gift_name='红包'、V2_NEW 的='礼物红包'，两者不一致。
      // 如果按「不含礼物就算 battery」推断，'红包' 会被误判成 battery。
      // 所以只有明确出现「电池」或「礼物」时才定 kind，其余留空让库里保留原值。
      // 三类红包：电池红包 / 礼物红包 / 上舰红包
      // 上舰红包原先没样本，后来见到 gift_name='上舰红包'，单独归一类 guard
      const kind = /电池/.test(giftName) ? 'battery'
                 : /上舰/.test(giftName) ? 'guard'
                 : /亲密度/.test(giftName) ? 'intimacy'
                 : /礼物/.test(giftName) ? 'gift' : '';
      const mi = d.medal_info || {};
      return {
        type: 7, ts_ms: tsMs, msg_id: `RP:${lot}:new`, uid: Number(d.uid) || 0, uname: d.uname || '',
        text: '送出' + (giftName || '红包'), color: '#ffffff', size: 25, mode: 1,
        medal_name: mi.medal_name || '', medal_level: Number(mi.medal_level) || 0,
        guard_level: Number(mi.guard_level) || 0,
        extra: JSON.stringify({
          rp: 'new', lot_id: lot, kind, gift_id: Number(d.gift_id) || 0, gift_name: giftName,
          price: Number(d.price) || 0, num: Number(d.num) || 1,
          ts_send: (Number(d.start_time) || 0) * 1000 || tsMs,
          anchor_uid: Number(mi.target_id) || 0,
          // 礼物红包的「内容」：NEW 消息里可能带礼物清单，多种字段名兜底
          awards: Array.isArray(d.awards) ? d.awards
                : Array.isArray(d.gift_list) ? d.gift_list
                : (d.award_info || null)
        })
      };
    }

    case 'POPULARITY_RED_POCKET_START':
    case 'POPULARITY_RED_POCKET_V2_START': {
      const d = j.data || {};
      const lot = Number(d.lot_id) || 0;
      if (!Number.isSafeInteger(lot) || lot <= 0) return null;
      // 开奖时间：不同版本字段名可能不同，逐个兜底
      // 开奖时刻：START 里 end_time 才是真正的开奖时间点，
      // start_time 是红包发出的时刻。之前优先取 start_time，导致算出的「间隔」不可信。
      const draw = Number(d.end_time || d.draw_time || d.start_time || 0) * 1000;
      // 礼物清单 awards[] 在 START 里（不是 NEW），之前完全丢掉了，
      // 这就是「礼物红包内容一直显示 —」的根因。
      const aw = Array.isArray(d.awards) ? d.awards : null;
      return {
        type: 7, ts_ms: tsMs, msg_id: `RP:${lot}:start`, uid: 0, uname: '', text: '红包开奖',
        color: '#ffffff', size: 25, mode: 1, medal_name: '', medal_level: 0, guard_level: 0,
        extra: JSON.stringify({ rp: 'start', lot_id: lot, ts_draw: draw || tsMs,
          ts_send_raw: Number(d.start_time || 0) * 1000 || 0,
          awards: aw })
      };
    }

    case 'POPULARITY_RED_POCKET_WINNER_LIST':
    case 'POPULARITY_RED_POCKET_V2_WINNER_LIST': {
      const d = j.data || {};
      const lot = Number(d.lot_id) || 0;
      if (!Number.isSafeInteger(lot) || lot <= 0) return null;
      // winner_info 每项是数组：[uid, uname, ?, gift_id, ?, amount金瓜子, win_ts, anchor_uid, info]
      // winner_info 是可变长数组，原来只取 5 个位置，
      // 导致礼物红包的「礼物名」和「电池价值」全部丢失（页面「内容」列显示 —）。
      // 现在把剩下的位置也存进 raw，供 gift_name / gift_coin 提取。
      const rows = (Array.isArray(d.winner_info) ? d.winner_info : []).map(function (w) {
        if (!Array.isArray(w)) return null;
        const o = {
          uid: Number(w[0]) || 0,
          uname: String(w[1] || ''),
          gift_id: Number(w[3]) || 0,
          amount: Number(w[5]) || 0,          // 电池红包：每人所得金瓜子；礼物红包为 null
          win_ts: (Number(w[6]) || 0) * 1000 || tsMs,
          anchor_uid: Number(w[7]) || 0
        };
        // 原来这里「逐个位置扫，字符串当名字、数字当价值」——**这个做法是错的**。
        //   数组各位置含义不固定，扫出来的 gift_coin 出现过 12345678、23456789 这种明显是别处字段的值，
        //   而 gift_name 几乎全空（抽样 5045 条里 5044 条为空）。
        //   现在不再猜：礼物名由写入侧用 gift_id 去 dm_redpacket.awards 反查（见 index.js）。
        //   gift_coin 只在能确认是「金币数」时才有值——这里不猜，保持 0。
        return o;
      }).filter(Boolean);
      return {
        type: 7, ts_ms: tsMs, msg_id: `RP:${lot}:winner`, uid: 0, uname: '', text: '红包中奖名单',
        color: '#ffffff', size: 25, mode: 1, medal_name: '', medal_level: 0, guard_level: 0,
        extra: JSON.stringify({
          rp: 'winner', lot_id: lot,
          total_num: Number(d.total_num) || rows.length,
          award_num: Number(d.award_num) || rows.length,
          rows
        })
      };
    }

    case 'INTERACT_WORD_V2': {
      // V2 的正文是 protobuf base64，需手动解码
      const d = j.data || {};
      if (!d.pb) return null;
      const p = parseInteractV2(d.pb);
      if (!p || !p.uid) return null;
      const mt = p.msg_type;
      const action = { 1: '进入直播间', 2: '关注了主播', 3: '分享了直播间', 4: '特别关注', 5: '互相关注' }[mt] || '互动';
      return {
        type: 5, ts_ms: tsMs,
        uid: p.uid, uname: p.uname,
        text: action,
        color: '#ffffff', size: 25, mode: 1,
        medal_name: '', medal_level: 0, guard_level: 0,
        // msg_type 已体现在 text（进入直播间/关注了主播/...），不再重复存 extra
        // 估算节省：70 万条 × 14 字节 ≈ 9.5MB
        extra: null
      };
    }

    case 'INTERACT_WORD': {
      const d = j.data || {};
      const mt = d.msg_type || 1;
      const action = { 1: '进入直播间', 2: '关注了主播', 3: '分享了直播间', 4: '特别关注', 5: '互相关注' }[mt] || '互动';
      return {
        type: 5, ts_ms: tsMs,
        uid: d.uid || 0, uname: d.uname || '',
        text: action,
        color: '#ffffff', size: 25, mode: 1,
        medal_name: g(d, 'fans_medal', 'medal_name') || '',
        medal_level: g(d, 'fans_medal', 'level') || 0,
        guard_level: 0,
        extra: null
      };
    }

    case 'LIKE_INFO_V3_CLICK': {
      const d = j.data || {};
      return {
        type: 6, ts_ms: tsMs,
        uid: d.uid || 0, uname: d.uname || '',
        text: '为主播点赞了',
        color: '#ffffff', size: 25, mode: 1,
        medal_name: '', medal_level: 0, guard_level: 0,
        extra: null
      };
    }

    case 'COMBO_SEND': {
      const d = j.data || {};
      return {
        type: 2, ts_ms: tsMs,
        uid: d.uid || 0, uname: d.uname || '',
        text: `${d.gift_name || ''} 连击 x${d.combo_num || 1}`,
        color: '#ffffff', size: 25, mode: 1,
        medal_name: '', medal_level: 0, guard_level: 0,
        extra: JSON.stringify({ gift_name: d.gift_name, combo_num: d.combo_num, total_coin: d.total_coin })
      };
    }

    // 违规事件：警告/强制下播/房间锁定
    case 'WARNING':
    case 'CUT_OFF':
    case 'ROOM_LOCK': {
      const d = j.data || {};
      const roomId = Number(d.roomid || d.room_id) || 0;
      const ts = Number(d.send_time) || tsMs;
      return {
        type: 9, ts_ms: ts, uid: 0, uname: '',
        text: j.cmd, color: '#f1528f', size: 25, mode: 1,
        medal_name: '', medal_level: 0, guard_level: 0,
        extra: JSON.stringify({ violation: j.cmd, room_id: roomId, send_time: ts })
      };
    }

    default:
      return null;
  }
}

module.exports = { parseMessage, PARSER_VERSION, pbAll, pbFields };   // pbAll/pbFields 供抓包脚本复用（不影响录制）
