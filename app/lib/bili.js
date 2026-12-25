// lib/bili.js — B站接口封装（匿名可用）
const https = require('https');
const crypto = require('crypto');

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
// 若用环境变量代理（HTTPS_PROXY 等），不传自定义 agent，交给 Node 的 env proxy（配 NODE_USE_ENV_PROXY=1）
const _envProxyOn = !!(process.env.NODE_USE_ENV_PROXY || process.env.HTTPS_PROXY || process.env.HTTP_PROXY);
const agent = _envProxyOn ? undefined : new https.Agent({ keepAlive: true, maxSockets: 32 });

const WBI_TAB = [46,47,18,2,53,8,23,32,15,50,10,31,58,3,45,35,27,43,5,49,33,9,42,19,29,28,14,39,12,38,41,13,37,48,7,16,24,55,40,61,26,17,0,1,60,51,30,4,22,25,54,21,56,59,6,63,57,62,11,36,20,34,44,52];
const md5 = s => crypto.createHash('md5').update(s).digest('hex');

// ===== 全局请求守卫（防止意外爆发把 IP 打到被封）=====
// 滑动窗口：60 秒内最多 120 次请求（约 2/秒）；超限自动排队
// 同时在 10 秒内超过 40 次 → 硬暂停 15 秒，并记一次"异常"
const GUARD = {
  win: [],            // 最近 60 秒的请求时间戳
  hardUntil: 0,       // 硬暂停到何时
  anomaly: 0,         // 累计异常次数
  lastAnomalyAt: 0
};

function guardStats() {
  const now = Date.now();
  GUARD.win = GUARD.win.filter(t => now - t < 60000);
  return { perMin: GUARD.win.length, hardRemain: Math.max(0, GUARD.hardUntil - now), anomaly: GUARD.anomaly };
}

async function guardWait(url) {
  const now = Date.now();
  // 硬暂停
  if (GUARD.hardUntil > now) {
    await new Promise(r => setTimeout(r, Math.min(GUARD.hardUntil - now, 15000)));
  }
  GUARD.win = GUARD.win.filter(t => Date.now() - t < 60000);
  // 10 秒 40 次 → 硬暂停 15 秒
  const last10 = GUARD.win.filter(t => Date.now() - t < 10000).length;
  if (last10 >= 40) {
    GUARD.hardUntil = Date.now() + 15000;
    GUARD.anomaly++;
    GUARD.lastAnomalyAt = Date.now();
    console.error('[守卫] ⛔ 10 秒内 ' + last10 + ' 次请求，硬暂停 15 秒 | ' + String(url).slice(0, 80));
    await new Promise(r => setTimeout(r, 15000));
  }
  // 60 秒 120 次 → 排队等窗口
  let waits = 0;
  while (GUARD.win.length >= 120 && waits < 60) {
    await new Promise(r => setTimeout(r, 1000));
    GUARD.win = GUARD.win.filter(t => Date.now() - t < 60000);
    waits++;
  }
  GUARD.win.push(Date.now());
}

async function req(url, headers = {}) {
  await guardWait(url);     // 全局速率守卫
  return new Promise((resolve, reject) => {
    const r = https.get(url, { ...(agent ? { agent } : {}), headers: { 'User-Agent': UA, ...headers } }, res => {
      const c = [];
      res.on('data', d => c.push(d));
      res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(c) }));
    });
    r.on('error', reject);
    r.setTimeout(20000, () => r.destroy(new Error('timeout')));
  });
}

async function json(url, headers) {
  const r = await req(url, headers);
  try { return JSON.parse(r.body.toString('utf8')); }
  catch { throw new Error('bad json: ' + r.body.toString('utf8').slice(0, 120)); }
}

// 拿 buvid3/buvid4（匿名标识，防风控）
// 缓存 12 小时：25 个房间共用一个 buvid，避免每次重连都请求
let _buvidCache = null;
let _buvidAt = 0;
const BUVID_TTL = 12 * 3600 * 1000;

async function getBuvid(force = false) {
  if (!force && _buvidCache && Date.now() - _buvidAt < BUVID_TTL) return _buvidCache;
  const j = await json('https://api.bilibili.com/x/frontend/finger/spi');
  _buvidCache = { b3: j.data.b_3, b4: j.data.b_4 };
  _buvidAt = Date.now();
  return _buvidCache;
}

// wbi 签名（getDanmuInfo 必需，否则 -352）
// 缓存 6 小时：wbi key 每天只变一次
const _wbiCacheMap = new Map();   // "buvid|sessdata前缀" -> { key, at }
const WBI_TTL = 6 * 3600 * 1000;

async function getWbiKeyCached(buvid, sessdata) {
  // 缓存 key 必须绑定 buvid + sessdata：
  //   wbi key 是用「某个 buvid 的 cookie」向 nav 换来的
  //   用 A 的 buvid 配上 B 换到的 key 会 -352
  const cacheKey = (buvid ? buvid.b3 : '') + '|' + (sessdata ? sessdata.slice(0, 8) : 'anon');
  const hit = _wbiCacheMap.get(cacheKey);
  if (hit && Date.now() - hit.at < WBI_TTL) return hit.key;

  const k = await getWbiKey(buvid, sessdata);
  _wbiCacheMap.set(cacheKey, { key: k, at: Date.now() });
  return k;
}

async function getWbiKey(buvid, sessdata) {
  const cookie = `buvid3=${buvid.b3}; buvid4=${buvid.b4}` + (sessdata ? `; SESSDATA=${sessdata}` : '');
  const j = await json('https://api.bilibili.com/x/web-interface/nav', {
    Referer: 'https://www.bilibili.com/',
    Cookie: cookie
  });
  const o = j.data.wbi_img.img_url.split('/').pop().split('.')[0]
          + j.data.wbi_img.sub_url.split('/').pop().split('.')[0];
  return WBI_TAB.map(i => o[i]).join('').slice(0, 32);
}

function wbiSign(params, mixinKey) {
  params = { ...params, wts: Math.round(Date.now() / 1000) };
  const q = Object.keys(params).sort()
    .map(k => encodeURIComponent(k) + '=' + encodeURIComponent(String(params[k]).replace(/[!'()*]/g, '')))
    .join('&');
  return q + '&w_rid=' + md5(q + mixinKey);
}

// 直播间基本信息
// 解析 B站 live_time 字段为毫秒时间戳
// 格式 ""，未开播时是 "0000-00-00 00:00:00"
function parseLiveTime(s) {
  if (!s || s.startsWith('0000')) return 0;
  const m = s.match(/^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})$/);
  if (!m) return 0;
  return new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]).getTime();
}

// ===== 批量查询开播状态（无需账号，一次最多 100 个 uid）=====
// 相比逐个查 room/get_info，性能提升约 100 倍
// 返回: { [uid]: { live_status, live_time, title, room_id, ... } }
async function batchStatus(uids) {
  if (!uids || !uids.length) return {};
  const out = {};

  // 每批最多 100 个（B站限制），相邻批次间隔 15 秒（官方建议）
  for (let i = 0; i < uids.length; i += 100) {
    const batch = uids.slice(i, i + 100);
    const qs = batch.map(u => 'uids[]=' + u).join('&');
    try {
      const j = await json('https://api.live.bilibili.com/room/v1/Room/get_status_info_by_uids?' + qs, {
        Referer: 'https://live.bilibili.com/'
      });
      if (j.code === 0 && j.data) {
        for (const k in j.data) out[k] = j.data[k];
      }
    } catch (e) {
      // 失败静默，调用方用旧状态兜底
    }
    if (i + 100 < uids.length) {
      await new Promise(r => setTimeout(r, 15000));
    }
  }
  return out;
}

// ===== 状态轮询第 2 级兜底：getRoomBaseInfo（按房间号批量，room_ids 重复传参）=====
// 对照千秋 live_status_polling.py：主 get_status_info_by_uids 失败/无效时用它；每批 <=100 间，批间隔 15 秒
async function batchRoomBase(roomIds) {
  if (!roomIds || !roomIds.length) return {};
  const out = {};
  for (let i = 0; i < roomIds.length; i += 100) {
    const batch = roomIds.slice(i, i + 100);
    const qs = batch.map(r => 'room_ids=' + encodeURIComponent(r)).join('&');
    try {
      const j = await json('https://api.live.bilibili.com/xlive/web-room/v1/index/getRoomBaseInfo?req_biz=web_room_componet&' + qs, {
        Referer: 'https://live.bilibili.com/'
      });
      if (j && j.code === 0 && j.data && j.data.by_room_ids) {
        for (const k in j.data.by_room_ids) out[k] = j.data.by_room_ids[k];
      }
    } catch (e) {}
    if (i + 100 < roomIds.length) await new Promise(r => setTimeout(r, 15000));
  }
  return out;
}

async function roomInfo(roomId) {
  const j = await json(`https://api.live.bilibili.com/room/v1/Room/get_info?room_id=${roomId}`, {
    Referer: 'https://live.bilibili.com/'
  });
  if (j.code !== 0) throw new Error('roomInfo code ' + j.code);
  return j.data;
}

// 主播信息
async function masterInfo(uid) {
  const j = await json(`https://api.live.bilibili.com/live_user/v1/Master/info?uid=${uid}`, {
    Referer: 'https://live.bilibili.com/'
  });
  return j.code === 0 ? j.data : null;
}

// 粉丝数
async function relationStat(uid) {
  const j = await json(`https://api.bilibili.com/x/relation/stat?vmid=${uid}`, {
    Referer: 'https://www.bilibili.com/'
  });
  return j.code === 0 ? j.data : null;
}

// 舰长分层（总督/提督/舰长）
// 舰长分层统计
// guardTab 的 list 按 rank 排序（总督>提督>舰长），每页 10 条
// 需要翻页统计，但舰长可能有几百个，只统计到总督/提督全部 + 舰长抽样
const _logged = new Set();
function logOnce(m) { if (_logged.has(m)) return; _logged.add(m); try { console.log('[舰队] ' + m); } catch (e) {} }

async function guardInfo(roomId, uid, opts) {
  const wantLevels = !!(opts && opts.levels);
  const MAX_PAGES = (opts && opts.maxPages) || 12;
  try {
    const first = await json(
      `https://api.live.bilibili.com/xlive/app-room/v2/guardTab/topList?roomid=${roomId}&ruid=${uid}&page=1&page_size=10`,
      { Referer: `https://live.bilibili.com/${roomId}` });
    if (first.code !== 0 || !first.data) return null;
    const total = Number((first.data.info || {}).num) || 0;

    // 只要总数时，一次请求搞定（便宜，可以高频采）
    if (!wantLevels) return { total, g1: null, g2: null, g3: null, pages: 1 };

    // ===== 分级统计（ 重写）=====
    // 踩过的坑：以为列表按等级降序，看到 guard_level=3 就停。
    // 实际是「按付费金额排序」——第 1 页可能全是 guard_level=2 的提督，
    // 导致 g2 严重高估、g3 靠减法算错。
    // 正确做法：翻完全部页，逐条按 guard_level 精确计数。
    let g1 = 0, g2 = 0, g3 = 0, pages = 0, capped = false;
    const members = [];
    let pageData = first;
    const startPage = 1;

    // 按官方 total 动态翻完，不设上限
    // total = 官方返回的舰队总人数（总督+提督+舰长 全算）
    // 每页 10 人 → needPages = ceil(total/10)
    // 宁可慢，也要全：之前用 MAX_PAGES=60 兜底，导致 600 人以上的主播
    // 名单被截断（多个主播都恰好 603 人，是撞了上限的特征）
    const needPages = Math.max(1, Math.ceil(total / 10));
    if (needPages > 500) logOnce('第 ' + needPages + ' 页，舰队人数 ' + total + '，可能耗时较长');

    for (let p = startPage; p <= needPages; p++) {
      if (p > startPage) {
        pageData = await json(
          `https://api.live.bilibili.com/xlive/app-room/v2/guardTab/topList?roomid=${roomId}&ruid=${uid}&page=${p}&page_size=10`,
          { Referer: `https://live.bilibili.com/${roomId}` });
        if (!pageData || pageData.code !== 0) break;
        await new Promise(r => setTimeout(r, 300));
      }
      const list = (pageData.data && pageData.data.list) || [];
      if (!list.length) break;
      pages++;
      for (const x of list) {
        const lv = Number(x.guard_level);
        if (lv === 1) g1++;
        else if (lv === 2) g2++;
        else if (lv === 3) g3++;
        // 顺手收集名单，不多一次请求
        const uu = x.uinfo || x.userinfo || {};
        const muid = Number(uu.uid || x.uid) || 0;
        if (muid && lv >= 1 && lv <= 3) {
          members.push({ uid: muid, uname: String(uu.base && uu.base.name || x.username || ''), level: lv });
        }
      }
    }

    // ===== 补上 top3（关键！）=====
    // list 从 rank=4 开始，前 3 名在 data.top3 里单独返回。
    // 不处理就会每个主播恒定少 3 人（每个主播都差 3）。
    const top3 = (first.data && first.data.top3) || [];
    for (const x of top3) {
      const lv = Number(x.guard_level);
      if (lv === 1) g1++;
      else if (lv === 2) g2++;
      else if (lv === 3) g3++;
      const uu = x.uinfo || x.userinfo || {};
      const muid = Number(uu.uid || x.uid) || 0;
      if (muid && lv >= 1 && lv <= 3) {
        members.push({ uid: muid, uname: String(uu.base && uu.base.name || x.username || ''), level: lv });
      }
    }

    const totalPages = Math.ceil(Math.max(0, total - top3.length) / 10);
    capped = pages < totalPages;

    return { total, g1, g2, g3, pages, totalPages, capped, top3: top3.length, members };
  } catch (e) {
    return null;
  }
}

// 拿 WS token（匿名可用）
// SESSDATA：从环境变量读取，不写文件、不打日志
// 设置方式：set SESSDATA=your_value  (Windows) / export SESSDATA=... (Linux)
// SESSDATA 读取优先级：环境变量 > settings.json
// 环境变量：set SESSDATA=xxx
// 配置文件：运行「填账号.js」写入 settings.json（不进日志）
function loadSessdata() {
  const env = (process.env.SESSDATA || '').trim();
  if (env) return { value: env, from: 'env' };
  try {
    const p = require('path').join(__dirname, '..', 'settings.json');
    const s = JSON.parse(require('fs').readFileSync(p, 'utf8'));
    if (s.sessdata && s.sessdata.trim()) return { value: s.sessdata.trim(), from: 'file' };
  } catch (e) {}
  return { value: '', from: 'none' };
}

// 降级开关：config.json 里 useLogin=false 可临时禁用登录态
function isLoginDisabled() {
  try {
    const p = require('path').join(__dirname, '..', 'config.json');
    const c = JSON.parse(require('fs').readFileSync(p, 'utf8'));
    return c.useLogin === false;
  } catch (e) { return false; }
}

let _sd = isLoginDisabled() ? { value: '', from: 'disabled' } : loadSessdata();
let SESSDATA = _sd.value;
let SESSDATA_FROM = _sd.from;

// 运行时降级：验证失败后调用，之后一律匿名
function disableLogin() {
  SESSDATA = '';
  SESSDATA_FROM = 'disabled-invalid';
}
let _accountUid = 0;   // 登录后从 verifyLogin 填充

function hasLogin() { return SESSDATA.length > 20; }
function setAccountUid(u) { _accountUid = Number(u) || 0; }

// 验证登录态（启动时调用一次）
async function verifyLogin() {
  if (!hasLogin()) return { loggedIn: false, reason: '未设置 SESSDATA' };
  try {
    const buvid = await getBuvid();
    const cookie = `buvid3=${buvid.b3}; buvid4=${buvid.b4}; SESSDATA=${SESSDATA}`;
    const j = await json('https://api.bilibili.com/x/web-interface/nav', {
      Referer: 'https://www.bilibili.com/',
      Cookie: cookie
    });
    if (j.code === 0 && j.data && j.data.isLogin) {
      setAccountUid(j.data.mid);
      return {
        loggedIn: true,
        uname: j.data.uname || '',
        uid: j.data.mid || 0,
        vip: j.data.vipStatus === 1
      };
    }
    return { loggedIn: false, reason: 'SESSDATA 无效或已过期 (code ' + (j.code || '?') + ')' };
  } catch (e) {
    return { loggedIn: false, reason: e.message };
  }
}

// ===== 全局 -352 熔断器 =====
// 背景：SESSDATA 过期或无退避重试时，19 个房间会形成重连风暴
// 曾经 4.5 分钟发出 199 次请求 → 触发 IP 级限流（getDanmuInfo 持续 -352）
// 策略：连续失败达到阈值后，全局暂停所有 getDanmuInfo 请求
const _circuit = {
  failCount: 0,          // 连续失败次数
  openUntil: 0,          // 熔断解除时间
  totalTrips: 0,         // 累计熔断次数
  backoffMs: 60000       // 当前退避时长（从 60 秒起）
};

function circuitState() {
  const now = Date.now();
  return {
    open: now < _circuit.openUntil,
    remainMs: Math.max(0, _circuit.openUntil - now),
    failCount: _circuit.failCount,
    backoffMs: _circuit.backoffMs,
    totalTrips: _circuit.totalTrips
  };
}

function circuitOnSuccess() {
  if (_circuit.failCount > 0 || _circuit.openUntil > 0) {
    _circuit.failCount = 0;
    _circuit.openUntil = 0;
    _circuit.backoffMs = 60000;   // 恢复后重置退避
    if (typeof _circuit.onRecover === 'function') _circuit.onRecover();
  }
}

function circuitOn352() {
  _circuit.failCount++;
  _circuit.lastFailAt = Date.now();
  // 30 秒窗口内的失败次数
  if (!_circuit.winStart || Date.now() - _circuit.winStart > 30000) {
    _circuit.winStart = Date.now();
    _circuit.winCount = 0;
  }
  _circuit.winCount++;
  // 参照 VR_douchong：30 秒内 3 次失败就熔断
  if (_circuit.winCount >= 3 || _circuit.failCount >= 5) {
    _circuit.openUntil = Date.now() + _circuit.backoffMs;
    _circuit.totalTrips++;
    // 指数增长：60s → 90s → 135s → ... → 30 分钟封顶
    _circuit.backoffMs = Math.min(_circuit.backoffMs * 1.5, 1800000);
    _circuit.winCount = 0;
    _circuit.winStart = 0;
    if (typeof _circuit.onTrip === 'function') {
      _circuit.onTrip(_circuit.openUntil - Date.now(), _circuit.failCount);
    }
    _circuit.failCount = 0;
  }
}

// 全局限流：所有 getDanmuInfo 走同一个信号量
// 81 个房间每 30 秒重连一次 = 2.7 请求/秒，限制并发 5 可避免瞬时尖峰
const { Semaphore } = require('./limiter');
// 参照 VR_douchong：全局严格串行，相邻请求至少间隔 3 秒，同一时间只允许 1 个
// 原来并发 5 且无间隔，容易触发 -352
const MIN_GAP_MS = 3000;
const danmuInfoLock = new Semaphore(1);
let _lastDanmuInfoAt = 0;

async function getDanmuToken(roomId, sessdata) {
  // 优先用传入的，否则用环境变量
  const sd = sessdata || (hasLogin() ? SESSDATA : '');
  return danmuInfoLock.run(async () => {
    const wait = MIN_GAP_MS - (Date.now() - _lastDanmuInfoAt);
    if (wait > 0) await new Promise(r => setTimeout(r, wait));
    try {
      return await getDanmuTokenInner(roomId, sd);
    } finally {
      _lastDanmuInfoAt = Date.now();
    }
  });
}

async function getDanmuTokenInner(roomId, sessdata) {
  // 熔断检查：开启时直接拒绝，不发请求
  const st = circuitState();
  if (st.open) {
    const err = new Error('CIRCUIT_OPEN:' + Math.ceil(st.remainMs / 1000));
    err.circuitOpen = true;
    err.remainMs = st.remainMs;
    throw err;
  }

  // 登录态下 WS 认证包必须带账号 uid，否则会被直接关闭(1006)
  // 独立脚本常常没调 verifyLogin，这里兜底自动补一次
  if (sessdata && !_accountUid) {
    try { await verifyLogin(); } catch (e) {}
  }

  const buvid = await getBuvid();
  const mk = await getWbiKeyCached(buvid, sessdata);
  // type=0 是唯一能给 WebSocket 用的 token
  // 切换出口后验证过：type=0 → token 可用，WS 正常收消息；
  //                              type=2 → 能拿 token，但 WS 认证被拒（1006）
  // 注意：type=0 返回 -352 通常意味着出口被限制，不是参数问题
  const qs = wbiSign({ id: roomId, type: 0 }, mk);
  const cookie = `buvid3=${buvid.b3}; buvid4=${buvid.b4}` + (sessdata ? `; SESSDATA=${sessdata}` : '');
  const j = await json(`https://api.live.bilibili.com/xlive/web-room/v1/index/getDanmuInfo?${qs}`, {
    Referer: `https://live.bilibili.com/${roomId}`,
    Cookie: cookie
  });

  if (j.code === 0) {
    circuitOnSuccess();   // 成功 → 重置熔断计数
  } else if (j.code === -352) {
    circuitOn352();       // -352 → 累计失败
  }

  if (j.code !== 0) throw new Error('getDanmuInfo code ' + j.code);
  return {
    host: j.data.host_list[0].host,
    hosts: j.data.host_list,
    token: j.data.token,
    buvid3: buvid.b3,
    loggedIn: !!sessdata,
    // 登录态下需要传账号 uid，否则仍会触发 LOG_IN_NOTICE
    loggedInUid: _accountUid || 0
  };
}

// 同接 HTTP 兜底：B站贡献榜接口 data.count（匿名可调）
async function contributionCount(uid, roomId) {
  try {
    const url = 'https://api.live.bilibili.com/xlive/general-interface/v1/rank/queryContributionRank' +
      '?ruid=' + encodeURIComponent(uid) + '&room_id=' + encodeURIComponent(roomId) + '&page=1&page_size=1';
    const j = await json(url, { Referer: 'https://live.bilibili.com/' });
    if (!j || j.code !== 0) return null;
    let c = j.data && j.data.count;
    if (typeof c === 'string' && /^\d+$/.test(c)) c = Number(c);
    return (Number.isInteger(c) && c >= 0) ? c : null;
  } catch (e) { return null; }
}

module.exports = {
  guardStats,
  req, json, getBuvid, getWbiKey, getWbiKeyCached, wbiSign,
  contributionCount, batchRoomBase,
  roomInfo, masterInfo, relationStat, guardInfo, getDanmuToken, batchStatus,
  verifyLogin, hasLogin, setAccountUid, parseLiveTime, SESSDATA_FROM, UA,
  circuitState, _circuit, disableLogin
};