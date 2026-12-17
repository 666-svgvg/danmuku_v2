// 【2026-12-12】切点改为单一来源 lib/cutover.js（原来 active.js 与 server.js 各写一份，已分叉出过事故）
const { CUTOVER_MS, CUTOVER_DAY, localDay } = require('./cutover');

// 排行榜专用：按「活跃时间」归属
// 跨午夜的场次按与查询区间的重叠分钟分摊，避免重复计算，
// 也避免把昨天的场次整个记到今天（或反过来漏掉）。
// 只给 /api/report/overview 用，其他页面仍按场次 start_ms 计算。

function overviewActive(db, from, to) {
  const acc = new Map();
  const span = to - from;
  if (!(span > 0)) return [];

  // 【2026-12-12 修·口径统一】off- 场次（下播期间收到的礼物/舰长/SC）不再排除。
  //   原来写死 "session_id NOT LIKE 'off-%'"，导致这部分收入在这两个接口里凭空消失。
  //   实测 12-10 以来 off- 场次 191 个、合计 ￥38,864.50，全站报表算了、这里没算。
  //
  //   两个口径的区别（以此为准）：
  //     · 场次数：off- 场次【不算场次】——它是「下播期间」的容器，不是一次直播
  //     · 金额  ：off- 场次【算钱】    ——主播没播但观众送的礼物是真实收入
  //   server.js 一直这么做（SUM(CASE WHEN LIKE 'off-%' THEN 0 ELSE 1 END) 只扣场次列），
  //   现在 active.js 与它对齐。
  // 【2026-12-13 修】金额必须优先取 dm_session_stat，不能用 live_session 的原始值。
  //   原因：off- 场次（下播期间容器）的 live_session 金额是「滞后」的——
  //   index.js 只在日终同步任务里回写，当天的值还是 0 或旧值；
  //   而 dm_session_stat 是归档时实时重算的，始终最新。
  //   实测：12-12 有 30 个 off- 场次两表不一致，合计差 ￥4,856，
  //   全部是 live_session 落后导致的（例：示例主播 off-...20261212 live=￥138 / stat=￥750）。
  //   这也和 server.js 全站的 COALESCE(st.total_income, l.total_income, 0) 口径对齐了。
  const rows = db.prepare(
    "SELECT l.uid, l.start_ms, COALESCE(l.duration_min,0) dm," +
    " l.session_id, l.status," +
    " COALESCE(l.danmaku_count,0) dc," +
    " COALESCE(st.gift_income,  l.gift_income,  0) gi," +
    " COALESCE(st.guard_income, l.guard_income, 0) gu," +
    " COALESCE(st.sc_income,    l.sc_income,    0) sc," +
    " COALESCE(st.total_income, l.total_income, 0) ti," +
    " COALESCE(st.payer_count, l.pay_user_count, 0) py" +
    " FROM live_session l" +
    " LEFT JOIN session_map m ON m.session_id = l.session_id" +
    " LEFT JOIN dm_session_stat st ON st.skey = m.skey" +
    " WHERE l.start_ms >= ?" +
    "   AND l.start_ms < ?" +
    // 在播场次 duration_min 还是 0，按「到现在」算，否则跨凌晨的在播场次会被漏掉
    // 【2026-12-12 更正】此前我在这里写过「strftime 返回 TEXT，文本*1000=NaN，所以要 CAST」——
    //   **这个结论是错的**。实测：node:sqlite 里 strftime() 确实返回 text 类型，
    //   但 SQLite 在参与算术时会隐式转成数值，'1797090616'*1000 = 1797090616000，
    //   类型是 integer，结果完全正确。加不加 CAST 结果一模一样。
    //   保留 CAST 只是让类型显式、方便读，不是修 bug。
    //   当初"查不出数据"的真实原因是测试夹具把 status 写成了 'offline'，被下一行的过滤条件排除了。
    "   AND l.start_ms + COALESCE(NULLIF(l.duration_min,0),(CAST(strftime('%s','now') AS INTEGER)*1000-l.start_ms)/60000.0)*60000 > ?"
  ).all(CUTOVER_MS, to, from);

  const chMap = {};
  try {
    // 【2026-12-13 修】粉丝数统一取「最新快照」。
//   原来三处接口给的值不一样：board 用 fans_daily 今日值(1,775,292)，
//   overview / channels 用 channel 表的抓取值(1,775,288) —— 差 4，
//   导致同一主播在不同页面显示不同粉丝数。
//   原因：channel.fans_count 是「抓取那一刻」写的，fans_daily 是「当天快照」，后者更新。
//   统一改成子查询取最新一天，实测 80 个主播只要 1ms（fans_daily 上有 uid+date 索引）。
for (const c of db.prepare(
  'SELECT uid,uname,face_url,' +
  'COALESCE((SELECT fd.fans_count FROM fans_daily fd' +
  ' WHERE fd.uid=channel.uid AND COALESCE(fd.fans_count,0)>0' +
  ' ORDER BY fd.date DESC LIMIT 1), fans_count, 0) AS fans_count,' +
  'group_name FROM channel').all()) {
      chMap[c.uid] = c;
    }
  } catch (e) {}

  for (const r of rows) {
    // off- ＝「下播期间」容器：只贡献金额，不贡献场次/时长/发言
    //   它的 start_ms 是当天 00:00、duration_min 是 0，
    //   若照常参与时长分摊，会把主播的「每小时收入」算得极小（分母被撑大）。
    const isOff = String(r.session_id || '').startsWith('off-');
    const s0 = Math.max(r.start_ms, from);
    const dmMin = isOff ? 0 : (r.dm > 0 ? r.dm : (Date.now() - r.start_ms) / 60000);
    const s1 = isOff ? Math.min(r.start_ms + 86400000, to) : Math.min(r.start_ms + dmMin * 60000, to);
    const ov = s1 - s0;
    if (ov <= 0) continue;
    const totalMs = dmMin * 60000 > 0 ? dmMin * 60000 : (isOff ? 86400000 : span);
    const ratio = Math.min(1, ov / totalMs);
    let o = acc.get(r.uid);
    if (!o) {
      const c = chMap[r.uid] || {};
      o = {
        uid: r.uid,
        uname: c.uname || ('uid' + r.uid),
        face_url: c.face_url || '',
        fans_count: c.fans_count || 0,
        group_name: c.group_name || '',
        sessions: 0, minutes: 0, danmaku: 0,
        gift: 0, guard: 0, sc: 0, revenue: 0, payers: 0, daySet: new Set()
      };
      acc.set(r.uid, o);
    }
    // 按月份记录本地数据（用于外部月表合并时判断「当月」本地是否有数据 + 当月本地收入）
    o.localMonths = o.localMonths || new Set();
    {
      const _ld = new Date(r.start_ms);
      const _lm = _ld.getFullYear() + '-' + String(_ld.getMonth() + 1).padStart(2, '0');
      o.localMonths.add(_lm);
      o.localRev = o.localRev || {};
      o.localRev[_lm] = (o.localRev[_lm] || 0) + r.ti * ratio;
    }
    if (!isOff) {
      o.sessions += 1;
      o.minutes += ov / 60000;
      o.danmaku += r.dc * ratio;
      o.payers += Math.round(r.py * ratio);
    }
    // 金额两个口径都算（下播期间观众送的礼物是真实收入）
    o.gift += r.gi * ratio;
    o.guard += r.gu * ratio;
    o.sc += r.sc * ratio;
    o.revenue += r.ti * ratio;
    o.daySet.add(new Date(r.start_ms).toLocaleDateString('sv'));   // 有效天
  }

  // 补齐没有任何场次的主播，否则排行榜会凭空少人
  try {
    for (const c of db.prepare(
      'SELECT uid,uname,face_url,' +
      'COALESCE((SELECT fd.fans_count FROM fans_daily fd' +
      ' WHERE fd.uid=channel.uid AND COALESCE(fd.fans_count,0)>0' +
      ' ORDER BY fd.date DESC LIMIT 1), fans_count, 0) AS fans_count,' +
      'group_name FROM channel WHERE COALESCE(hidden,0)=0').all()) {
      if (acc.has(c.uid)) continue;
      acc.set(c.uid, {
        uid: c.uid, uname: c.uname || ('uid' + c.uid), face_url: c.face_url || '',
        fans_count: c.fans_count || 0, group_name: c.group_name || '',
        sessions: 0, minutes: 0, danmaku: 0, gift: 0, guard: 0, sc: 0, revenue: 0, payers: 0, daySet: new Set()
      });
    }
  } catch (e) {}

  // 补外部数据（外部数据源 / 外部数据）
  // 两个来源：
  //   external_stats  月表，覆盖最全（2025-08 起），按月统计
  //   ext_session     场次明细（2025-12 起），但早期不全（如示例主播 202602 只有 3 场）
  // 策略：**按月切分，每月优先用月表，月表没有的月份才用场次明细**
  // 两者绝不能相加，否则重复计算
  //
  // 【2026-12-12 重写】原实现两个致命错误：
  //   ① 切点写死 new Date(2026,11,7)，server.js 早已改成 CUTOVER_MS=12-10 → 12-07~09 外部与本地双算
  //   ② 只要 queried 区间跨过切点，就把整月外部数据无条件相加，从不检查「本地是否已覆盖这一天」
  //      → 实测秋凛子 12 月流水总览 ￥244,893 vs 实际 ￥143,482（多 ￥101,411）
  // 现按用户已定方案：**按切点分，不按「有没有」分**
  //   12-10 之前 → 一律用外部；12-10 当天及之后 → 一律用本地（用户明确「12-10 当天用本地」）
  // 切点单一来源：本文件顶部 CUTOVER_MS，必须与 server.js 的 CUTOVER_MS 同值
  try {
    const CUT = CUTOVER_MS;
    if (from < CUT) {
      const norm = (t) => String(t || '').trim().toLowerCase()
        .replace(/[_\-\s]*(channel|official|offical)$/g, '')
        .replace(/[_\-\s]+$/g, '');
      const nameToUid = {};
      try {
        for (const c of db.prepare('SELECT uid,uname FROM channel').all()) {
          nameToUid[norm(c.uname)] = c.uid;
        }
      } catch (e) {}

      const exTo = Math.min(to, CUT);
      // 外部窗口 = [exFrom, exTo]，exFrom 不能小于查询起点（原来用整月，会把区间外的场次算进来）
      const exFrom = Math.max(from, 0);
      const fromD = new Date(exFrom), toD = new Date(exTo);

      // 逐月处理
      for (let y = fromD.getFullYear(), m = fromD.getMonth(); ; ) {
        const mStart = new Date(y, m, 1).getTime();
        const mEnd = new Date(y, m + 1, 1).getTime();
        if (mStart >= exTo) break;
        if (mEnd > exFrom && mStart < exTo) {
          const mKey = y + String(m + 1).padStart(2, '0');          // 202612
          const mIso = y + '-' + String(m + 1).padStart(2, '0');     // 2026-12

          // 月表优先
          const rowsM = db.prepare(
            'SELECT anchor_name, revenue, gift, guard, super_chat, live_duration,' +
            ' effective_days, payer_count FROM external_stats WHERE month=?'
          ).all(mKey);

          // 【2026-12-12】只有切点之后的月份（本月 2026-12）才需要「跳过切点后的天」，
          //   切点之前的整月（≤2026-11）全部归外部，不能跳。
          const mStartDay = localDay(mStart);
          const mEndDay = localDay(new Date(mEnd - 1).getTime());
          const needSkip = mEndDay >= CUTOVER_DAY;
          const cutDay = needSkip ? CUTOVER_DAY : null;

          // 本月的场次明细：下界取 max(查询起点, 月初)，上界取 min(切点, 月末)。
          //   【2026-12-12】原来整月抓 (mIso+'-01' ~ mIso+'-32')，会把查询区间之外的场次也算进来
          //   （实测用例 C：只查 11 月，却多出 ￥777 的区间外场次）。
          //   【2026-12-12 二次修】上界原来漏了「查询终点」：只查 12-01~12-08 时，
          //   12-09 的场次仍被读进来（实测多出 ￥2000）。现取 min(查询终点, 切点, 月末)。
          //   上界 = min(查询终点, 切点, 月末)：三者都要守
          //     · 查询终点 —— 查 12-01~12-08 时不能把 12-09 算进来（实测多 ￥2000）
          //     · 切点     —— 12-10 起的天归本地，外部不得重复计入
          //     · 月末     —— 不能越到下个月
          const sLo = localDay(exFrom) > mIso + '-01' ? localDay(exFrom) : mIso + '-01';
          //   上界是「排他日期」：start_time < sHi，所以要取结束当天的【次日】，
          //   不能用「减 1 毫秒」——那样 12-09 20:00 的场次会被切掉（实测 -￥2000）。
          const _endDay = localDay(Math.min(to, CUT));   // 次日 00:00 的日期串
          const sHi = [_endDay, cutDay || '9999-99-99', mIso + '-32'].sort()[0];
          // 【2026-12-16】12 月 1–10 的外部金额改用 bwatch_daily（含下播 unassigned）
          //   ext_session（外部场次明细）不含下播 → 12/1-9 全网少 14.3 万
          let rowsS;
          if (mKey === '202612') {
            rowsS = db.prepare(
              "SELECT c.uname AS anchor_name, CAST(COALESCE(b.duration_ms,0)/60000 AS INTEGER) AS duration_min," +
              " 0 AS danmaku_count, b.total AS total_revenue, b.gift, b.guard, b.sc AS super_chat," +
              " b.payer_count, b.day || ' 00:00:00' AS start_time" +
              " FROM bwatch_daily b LEFT JOIN channel c ON c.uid=b.uid" +
              " WHERE b.day>=? AND b.day<?" +
              " ORDER BY b.day"
            ).all(String(sLo).slice(0,10), String(sHi).slice(0,10));
            if (!rowsS.length) {
              rowsS = db.prepare(
                'SELECT anchor_name, duration_min, danmaku_count, total_revenue, gift, guard,' +
                ' super_chat, payer_count, start_time FROM ext_session' +
                ' WHERE start_time>=? AND start_time<?' +
                ' ORDER BY start_time'
              ).all(sLo, sHi);
            }
          } else {
            rowsS = db.prepare(
              'SELECT anchor_name, duration_min, danmaku_count, total_revenue, gift, guard,' +
              ' super_chat, payer_count, start_time FROM ext_session' +
              ' WHERE start_time>=? AND start_time<?' +
              ' ORDER BY start_time'
            ).all(sLo, sHi);
          }

          // 区间对本月的覆盖比例（月表无日期粒度时按此折算）
          const _mdStart = Math.max(exFrom, mStart);
          const _mdEnd = Math.min(exTo, mEnd);
          const monthRatio = (mEnd - mStart) > 0 ? Math.max(0, Math.min(1, (_mdEnd - _mdStart) / (mEnd - mStart))) : 0;
          const isFullMonthRange = monthRatio >= 0.999;
          if (monthRatio <= 0) { m++; if (m > 11) { m = 0; y++; } continue; }   // 该月外部窗口为空（如查 11 月却循环到 12 月切点前）→ 不能用整月月表

          if (rowsM.length) {
            // 按天跳过只能作用于场次明细——月表没有日期粒度，无从扣减。
            // 所以本月（跨切点月）里「切点之前那几天」必须先按场次明细加回来，
            // 否则月表整月相加会把 12-10~今天又算一遍（= 秋凛子多出 ￥101,411 的来源）。
            // 某主播场次明细一条都没有时退回月表（无更细数据可用）。
            const seenInDetail = new Set();
            // 两条规则：
            //   ① 跨切点月（本月）：明细只用来补「切点之前那几天」
            //   ② 查询区间只覆盖该月一部分天数（单日/短区间）：
            //      · 区间内有场次明细的主播 → 用明细（精确到分钟与金额）
            //      · 区间内没有任何明细的主播 → 月表按「覆盖天数比例」折算
            //        （月表没有日期粒度，这是唯一可行的近似；比例 = 覆盖毫秒 / 整月毫秒）
            //   （整月查询仍用月表，避免明细缺失把整月数字打低）
            const partial = !isFullMonthRange;
            const rowsPre = needSkip
              ? rowsS.filter(e => String(e.start_time || '').slice(0, 10) < cutDay)
              : (partial ? rowsS : []);
            for (const e of rowsPre) {
              const u = nameToUid[norm(e.anchor_name)];
              if (!u) continue;
              seenInDetail.add(u);
              let o = acc.get(u);
              if (!o) {
                const c = chMap[u] || {};
                o = { uid: u, uname: c.uname || e.anchor_name, face_url: c.face_url || '',
                      fans_count: c.fans_count || 0, group_name: c.group_name || '',
                      sessions: 0, minutes: 0, danmaku: 0, gift: 0, guard: 0, sc: 0, revenue: 0, payers: 0, daySet: new Set() };
                acc.set(u, o);
              }
              o.sessions += 1;
              o.minutes += Number(e.duration_min) || 0;
              o.danmaku += Number(e.danmaku_count) || 0;
              o.gift += Number(e.gift) || 0;
              o.guard += Number(e.guard) || 0;
              o.sc += Number(e.super_chat) || 0;
              o.revenue += Number(e.total_revenue) || 0;
              o.payers += Number(e.payer_count) || 0;
              o.daySet.add(String(e.start_time || '').slice(0, 10));
            }
            // 月表没有日期粒度：整月取整月，部分覆盖按覆盖率折算
            //   【2026-12-12】原来不折算，只查 12-08 一天也会把整月算进来（用例 D 实测应为 0）
            for (const e of rowsM) {
              const u = nameToUid[norm(e.anchor_name)];
              if (!u) continue;
              if (seenInDetail.has(u)) continue;   // 已按天精确计入，月表这笔不能再加（否则重复）
              let o = acc.get(u);
              if (!o) {
                const c = chMap[u] || {};
                o = { uid: u, uname: c.uname || e.anchor_name, face_url: c.face_url || '',
                      fans_count: c.fans_count || 0, group_name: c.group_name || '',
                      sessions: 0, minutes: 0, danmaku: 0, gift: 0, guard: 0, sc: 0, revenue: 0, payers: 0, daySet: new Set() };
                acc.set(u, o);
              }
              // 【2026-12-13 修】月表是「整月」数据，不能按切点折算。
              //   原先一律乘 monthRatio（= 查询区间/整月），而跨切点月时 exTo 被截到切点，
              //   月表就被砍成 9/31 —— 少算 12-10 之后那段。
              //   实测：某主播月表 ￥1,309.9 只算出 ￥380（×0.29）。
              //
              //   但也不能无条件用整月：本地在 12-10 之后已有数据的人，月表整月会重复。
              //   判据：这个人在本月【本地有没有真实场次】
              //     · 没有（sessions=0，只有下播期间收礼）→ 月表整月取，本地那点 off- 忽略
              //     · 有    → 只取切点前那段（× preMonthRatio），12-10 之后交给本地
              const _uo = acc.get(u);
              const _hasLocal = !!(_uo && _uo.localMonths && _uo.localMonths.has(mIso));   // 只看「本月」本地有没有数据，不能看累计（否则按年查询会把 1–11 月误判成有本地）
              const _preRatio = (mEnd > mStart) ? Math.max(0, Math.min(1, (Math.min(mEnd, CUT) - mStart) / (mEnd - mStart))) : 0;
              // 没本地场次 → 月表整月取（scale=1）；有本地场次 → 只取切点前那段
              // 【2026-12-16 修】有本地场次但切点前没有任何明细的主播，不能按 preRatio 硬乘：
              //   沙夜_Saya 12/10 前没开播（12/15 唯一的场 82 元），月表 83.4×9/31 → 凭空 +24.2。
              //   改成「月表 − 已计入(本地)」的缺口比例：月表没余量就 scale=0。
              let _scale = 1;
              if (_hasLocal) {
                const _mRev = Number(e.revenue) || 0;
                const _lRev = (_uo && _uo.localRev && _uo.localRev[mIso]) || 0;
                _scale = _mRev > 0 ? Math.max(0, Math.min(1, (_mRev - _lRev) / _mRev)) : 0;
              }
              // 没有本地场次的人，先把之前可能累加进去的 off- 零头清掉（月表整月已含）
              if (!_hasLocal && o.sessions === 0 && !o.offCleared) {
                o.revenue = 0; o.gift = 0; o.guard = 0; o.sc = 0; o.minutes = 0; o.danmaku = 0;
                o.offCleared = true;   // 只清一次：否则按年查询时，某些月 effective_days=0 会让 sessions 保持 0，把之前月份累计的金额反复清空
              }
              o.sessions += Math.round((Number(e.effective_days) || 0) * _scale);
              o.effDays = (o.effDays || 0) + Math.round((Number(e.effective_days) || 0) * _scale);
              const hh = String(e.live_duration || '0:0:0').split(':').map(Number);
              o.minutes += ((hh[0] || 0) * 60 + (hh[1] || 0)) * _scale;
              o.gift += (Number(e.gift) || 0) * _scale;
              o.guard += (Number(e.guard) || 0) * _scale;
              o.sc += (Number(e.super_chat) || 0) * _scale;
              o.revenue += (Number(e.revenue) || 0) * _scale;
              o.payers += Math.round((Number(e.payer_count) || 0) * _scale);
              // 月表没有具体日期，用 effective_days 累加（见下）
            }
          } else {
            // 月表没有这个月 → 用场次明细（rowsS 已在上面按切点取好）
            for (const e of rowsS) {
              if (needSkip && String(e.start_time || '').slice(0, 10) >= cutDay) continue;   // 12-10 起一律用本地
              const u = nameToUid[norm(e.anchor_name)];
              if (!u) continue;
              let o = acc.get(u);
              if (!o) {
                const c = chMap[u] || {};
                o = { uid: u, uname: c.uname || e.anchor_name, face_url: c.face_url || '',
                      fans_count: c.fans_count || 0, group_name: c.group_name || '',
                      sessions: 0, minutes: 0, danmaku: 0, gift: 0, guard: 0, sc: 0, revenue: 0, payers: 0, daySet: new Set() };
                acc.set(u, o);
              }
              o.sessions += 1;
              o.minutes += Number(e.duration_min) || 0;
              o.danmaku += Number(e.danmaku_count) || 0;
              o.gift += Number(e.gift) || 0;
              o.guard += Number(e.guard) || 0;
              o.sc += Number(e.super_chat) || 0;
              o.revenue += Number(e.total_revenue) || 0;
              o.payers += Number(e.payer_count) || 0;
              o.daySet.add(String(e.start_time || '').slice(0, 10));
            }
          }
        }
        m++; if (m > 11) { m = 0; y++; }
      }
    }
  } catch (e) {}

  const out = [];
  for (const r of acc.values()) {
    out.push({
      uid: r.uid, uname: r.uname, face_url: r.face_url,
      fans_count: r.fans_count, group_name: r.group_name,
      sessions: r.sessions,
      hours: Math.round((r.minutes / 60) * 10) / 10,
      danmaku: Math.round(r.danmaku),
      gift: r.gift, guard: r.guard, sc: r.sc, total: r.revenue,
      hourly: r.minutes > 0 ? r.revenue / (r.minutes / 60) : 0,
      active_days: Math.max(r.daySet ? r.daySet.size : 0, r.effDays || 0) || 1, payers: r.payers, growth: null, src: 'local'
    });
  }
  return out;
}

module.exports = { overviewActive, CUTOVER_MS, CUTOVER_DAY };