
// ===== DDoS 熔断保护 =====
// 目标：外部流量洪峰时保护 web 进程，录制进程完全不受影响
// 原理：web 和 recorder 是独立进程，web 挂了不影响 recorder

const GUARD = {
  win: [],              // 最近 10 秒的请求时间戳
  perIp: new Map(),     // IP -> { win: [], bannedUntil: 0 }
  hardUntil: 0,         // 硬熔断截止时间
  stats: { total: 0, blocked: 0, banned: 0, tripped: 0, lastTrip: 0 }
};

// 阈值设计依据：
//   正常用户：打开一页 = 1 HTML + 约 5 API = 6 次
//   50 人同时刷新 = 300 次/10秒 → 不应熔断
//   攻击特征：几百到几千次/秒，远超正常
// 原则：宁可阈值宽松（保护正常用户），靠单 IP 限流挡攻击
// 阈值设计（2026-12-07 调整：之前的单 IP 100 次/10秒 会误伤）
// 背景：粉丝日报一次要查 79 个主播，点几下就接近 100 次 → 被当攻击封了 5 分钟
// 原则：内部只读接口放宽（数据都在本地，扛得住）；真正的风险在 B站 请求侧，那边另有守卫
const LIMITS = {
  SOFT_PER_10S: 1200,     // 软限流（延迟响应）
  HARD_PER_10S: 3000,     // 硬熔断：300 次/秒，只有真 DDoS 才到
  PER_IP_PER_10S: 400,    // 单 IP 限流：79 主播批量查询一次约 80-160 次，留足余量
  BAN_MS: 2 * 60 * 1000,  // 封禁 2 分钟（比原来 5 分钟更宽容）
  HARD_MS: 20 * 1000,     // 硬熔断持续 20 秒
  SOFT_DELAY_MS: 300      // 软限流延迟
};

// 白名单：本机 + 内网段（防止自己人/运维被锁）
const WHITELIST = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);

// 内网判定：只用于 req.socket.remoteAddress 这个不可伪造的来源
function isPrivateIp(ip) {
  if (!ip) return false;
  const s = String(ip).replace(/^::ffff:/, '');
  if (s === '::1') return true;
  if (s.startsWith('127.')) return true;
  if (s.startsWith('10.')) return true;
  if (s.startsWith('192.168.')) return true;
  if (/^172\.(1[6-9]|2\d|3[01])\./.test(s)) return true;
  return false;
}

// 取客户端 IP
// 安全要点：默认【不信任】X-Forwarded-For（可伪造），只用 TCP 层的 remoteAddress
// 只有明确配置了「我们是经反向代理暴露的」时才读 XFF，且取最后一个（最接近我们的一跳）
// 当前部署是直连（用户 → 服务器:8788），所以完全不读 XFF
const TRUST_PROXY = process.env.TRUST_PROXY === '1';

function clientIp(req) {
  if (TRUST_PROXY) {
    const fwd = req.headers['x-forwarded-for'];
    if (fwd) {
      const parts = String(fwd).split(',').map(x => x.trim()).filter(Boolean);
      if (parts.length) return parts[parts.length - 1];   // 最后一跳=直连我们的那个代理
    }
  }
  return req.socket.remoteAddress || 'unknown';
}

function guardCheck(req, res) {
  const now = Date.now();
  const ip = clientIp(req);
  GUARD.stats.total++;

  // 白名单永远放行（本机 + 内网段）
  if (WHITELIST.has(ip) || isPrivateIp(ip)) return { ok: true };

  // 硬熔断中
  if (GUARD.hardUntil > now) {
    GUARD.stats.blocked++;
    res.writeHead(503, { 'Retry-After': Math.ceil((GUARD.hardUntil - now) / 1000), 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('服务繁忙，请稍后重试');
    return { ok: false };
  }

  // 单 IP 封禁
  let rec = GUARD.perIp.get(ip);
  if (!rec) { rec = { win: [], bannedUntil: 0 }; GUARD.perIp.set(ip, rec); }
  if (rec.bannedUntil > now) {
    GUARD.stats.banned++;
    res.writeHead(429, { 'Retry-After': Math.ceil((rec.bannedUntil - now) / 1000), 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('请求过于频繁，已临时封禁');
    return { ok: false };
  }

  // 滑动窗口清理
  rec.win = rec.win.filter(t => now - t < 10000);
  GUARD.win = GUARD.win.filter(t => now - t < 10000);

  rec.win.push(now);
  GUARD.win.push(now);

  // 单 IP 超限 → 封禁
  if (rec.win.length > LIMITS.PER_IP_PER_10S) {
    rec.bannedUntil = now + LIMITS.BAN_MS;
    GUARD.stats.banned++;
    res.writeHead(429, { 'Retry-After': Math.ceil(LIMITS.BAN_MS / 1000), 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('请求过于频繁，已临时封禁 10 分钟');
    return { ok: false };
  }

  // 全局硬熔断
  if (GUARD.win.length > LIMITS.HARD_PER_10S) {
    GUARD.hardUntil = now + LIMITS.HARD_MS;
    GUARD.stats.tripped++;
    GUARD.stats.lastTrip = now;
    console.error('[熔断] ⛔ 10秒内 ' + GUARD.win.length + ' 次请求，熔断 30 秒');
    res.writeHead(503, { 'Retry-After': 30, 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('服务繁忙，请稍后重试');
    return { ok: false };
  }

  // 软限流：延迟响应
  if (GUARD.win.length > LIMITS.SOFT_PER_10S) {
    GUARD.stats.blocked++;
    return { ok: true, delay: LIMITS.SOFT_DELAY_MS };
  }

  return { ok: true };
}

// 定期清理 Map，防止内存泄漏
setInterval(() => {
  const now = Date.now();
  for (const [ip, rec] of GUARD.perIp) {
    if (rec.bannedUntil < now && rec.win.length === 0) GUARD.perIp.delete(ip);
  }
}, 60000);

function guardStats() {
  const now = Date.now();
  GUARD.win = GUARD.win.filter(t => now - t < 10000);
  return {
    per10s: GUARD.win.length,
    hardReamin: Math.max(0, GUARD.hardUntil - now),
    ips: GUARD.perIp.size,
    ...GUARD.stats
  };
}

module.exports = { guardCheck, guardStats, GUARD, LIMITS, clientIp };
