// server.js — Web 服务 + API
const http = require('http');
// 监控名单（channel 表可能缺新加的主播，用它兜底拿 room_id）
let CONFIG_CACHE = {};
let OPEN_CFG = {};
function loadOpenCfg() {
  try { OPEN_CFG = JSON.parse(fs.readFileSync(path.join(__dirname, 'config.json'), 'utf8')); } catch (e) { OPEN_CFG = {}; }
  return OPEN_CFG;
}
function _groupOrderSql() {
  const arr = Array.isArray(OPEN_CFG.groupOrder) ? OPEN_CFG.groupOrder : [];
  let s = '';
  for (let i = 0; i < arr.length; i++) s += "WHEN '" + String(arr[i]).replace(/'/g, "''") + "' THEN " + i + "\n        ";
  return s;
}
function loadConfigMap() {
  try {
    const cfg = JSON.parse(fs.readFileSync(path.join(__dirname, 'config.json'), 'utf8'));
    const m = {};
    for (const c of (cfg.channels || [])) m[Number(c.uid)] = c;
    CONFIG_CACHE = m;
  } catch (e) {}
}
const fs = require('fs');
const { overviewActive } = require('./lib/active');
const path = require('path');
const { URL } = require('url');
const { db, st } = require('./lib/db');
loadConfigMap();   // 必须在 fs/path 之后
loadOpenCfg();
// config.json 里的分组同步进 channel 表（网站页面读的是 channel.group_name）
_syncConfigChannelsToDb();

// 粉丝重合度缓存表
db.exec(`
CREATE TABLE IF NOT EXISTS fans_overlap (
  a_room INTEGER NOT NULL,
  b_room INTEGER NOT NULL,
  a_total INTEGER, b_total INTEGER,
  intersection INTEGER, shared_guard INTEGER,
  a_in_b REAL, b_in_a REAL,
  raw TEXT, fetched_ms INTEGER,
  PRIMARY KEY (a_room, b_room)
)`);


// 端口/监听地址优先级：环境变量 PORT/HOST > app/config.json 的 port/host > 8788 / 127.0.0.1（只绑本机）
let _bootCfg = {};
try { _bootCfg = JSON.parse(fs.readFileSync(process.env.CONFIG || path.join(__dirname, 'config.json'), 'utf8').replace(/^\uFEFF/, '')); } catch (e) {}
const PORT = Number(process.env.PORT) || Number(_bootCfg.port) || 8788;
const HOST = String(process.env.HOST || _bootCfg.host || '127.0.0.1').trim();
const PUBLIC = path.join(__dirname, 'public');

// ===== 访问控制配置 =====
// 环境变量 ACCESS_MODE：
//   public（默认）—— 任何人可访问
//   local          —— 只有本机/内网可访问（对外彻底关闭）
//   key            —— 需要 ?key=ACCESS_KEY 或 Cookie
// 环境变量 ACCESS_KEY：key 模式下的口令
// 环境变量 ALLOW_ORIGINS：CORS 白名单，逗号分隔；留空=只允许同源
const ACCESS_MODE = (process.env.ACCESS_MODE || 'public').toLowerCase();
const ACCESS_KEY = process.env.ACCESS_KEY || '';
const ALLOW_ORIGINS = (process.env.ALLOW_ORIGINS || '').split(',').map(x => x.trim()).filter(Boolean);

// ===== 管理后台（只有自己能看到访客统计/意见） =====
// 口令存在 admin.key 文件，不在 URL 里传，走 cookie
const ADMIN_KEY_FILE = path.join(__dirname, 'admin.key');
let ADMIN_KEY = '';
try {
  ADMIN_KEY = fs.readFileSync(ADMIN_KEY_FILE, 'utf8').trim();
  if (!ADMIN_KEY) throw new Error('admin.key 是空的');
} catch (e) {
  // [2026-12-14 改] 原来「读不到就随机生成一个」，风险是文件丢了密码会悄悄变、
  //   用户登不进去还不知道为什么。现在改成：第一次自动生成并落盘，
  //   之后读不到就直接报错退出，绝不静默换密码。
  const crypto = require('crypto');
  if (!fs.existsSync(ADMIN_KEY_FILE)) {
    ADMIN_KEY = crypto.randomBytes(16).toString('hex');
    try {
      fs.writeFileSync(ADMIN_KEY_FILE, ADMIN_KEY, { mode: 0o600 });
      console.log('[管理后台] 首次启动，已生成口令并写入 ' + ADMIN_KEY_FILE);
    } catch (e2) {
      console.error('[管理后台] 无法写入 admin.key，管理后台将不可用: ' + e2.message);
      ADMIN_KEY = '';
    }
  } else {
    console.error('[管理后台] admin.key 存在但读取失败（' + e.message + '），管理后台已禁用。');
    console.error('[管理后台] 请检查文件权限，或确认内容不为空。不会自动重置。');
    ADMIN_KEY = '';
  }
}

// 会话 token（进程内，重启失效，安全性够）
const ADMIN_SESSIONS = new Set();

// 允许访问管理后台的公网 IP（你的电脑）
// 内网/本机永远是自己人；公网只认名单里的
const ADMIN_IPS = new Set((process.env.ADMIN_IPS || '').split(',').map(x => x.trim()).filter(Boolean));
// 记录登录过管理后台的 IP（内存）：这些 IP 的访问不计入访客统计
const ADMIN_SEEN_IPS = new Set();
function _reqIp(req) { return (req && req.socket && req.socket.remoteAddress || '').replace('::ffff:', ''); }
// ===== 「自己人 IP」判定（访客统计要剔除）=====
// 依据：1) 内网/本机  2) ADMIN_IPS  3) 最近访问过 /admin 的（从访问日志读，60 秒缓存）
let _selfIpsCache = { at: 0, set: null };
function adminSelfIps() {
  if (_selfIpsCache.set && Date.now() - _selfIpsCache.at < 60000) return _selfIpsCache.set;
  const set = new Set(ADMIN_IPS);
  try {
    const dir = path.join(__dirname, '..', 'logs');
    for (const f of fs.readdirSync(dir)) {
      if (!/^access-.*\.log$/.test(f)) continue;
      let txt = '';
      try { txt = fs.readFileSync(path.join(dir, f), 'utf8'); } catch (e) { continue; }
      for (const line of txt.split('\n')) {
        if (line.indexOf('/admin') < 0) continue;
        const m = /(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})/.exec(line);
        if (m) set.add(m[1]);
      }
    }
  } catch (e) {}
  _selfIpsCache = { at: Date.now(), set };
  return set;
}
function isSelfIp(ip) {
  if (!ip) return true;
  const x = String(ip).replace('::ffff:', '').trim();
  if (!x) return true;
  if (ADMIN_SEEN_IPS.has(x)) return true;
  if (/^(127\.|::1|localhost)/.test(x)) return true;
  if (/^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(x)) return true;
  if (x.startsWith('100.')) return true;
  return adminSelfIps().has(x);
}
function adminIpAllowed(req) {
  let ip = (req.socket.remoteAddress || '').replace('::ffff:', '');
  if (!ip) return false;
  if (/^(127\.|::1|localhost)/.test(ip)) return true;
  if (/^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(ip)) return true;
  if (ADMIN_IPS.has(ip)) return true;
  return false;
}
function adminAuthed(req) {
  try { if (ADMIN_SESSIONS.has((req.headers.cookie || '').match(/admin_sess=([a-f0-9]+)/)?.[1] || '')) ADMIN_SEEN_IPS.add(_reqIp(req)); } catch (e) {}
  // 仅凭口令会话保护（不再要求 IP 白名单 —— 出口 IP 会变；ADMIN_IPS 只用于访客统计）
  const cookie = req.headers.cookie || '';
  for (const c of cookie.split(';')) {
    const kv = c.trim();
    if (kv.startsWith('admin_sess=')) {
      const t = kv.slice(11);
      if (ADMIN_SESSIONS.has(t)) return true;
    }
  }
  return false;
}
// 本机直连（回环地址且没有经过反向代理）——本地版管理页/管理后台免登录
function _isLocalDirect(req) {
  const ip = (req.socket.remoteAddress || '').replace('::ffff:', '');
  const proxied = !!(req.headers['x-forwarded-for'] || req.headers['x-real-ip']);
  return /^(127\.|::1$)/.test(ip) && !proxied;
}

function adminPage() {
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<title>管理后台</title>
<meta name="viewport" content="width=device-width,initial-scale=1">
<style>
body{background:#0f1115;color:#dfe4ea;font-family:system-ui,-apple-system,sans-serif;margin:0;padding:24px}
h1{font-size:18px;margin:0 0 4px}
h2{font-size:14px;color:#8b95a5;font-weight:600;margin:26px 0 10px;border-bottom:1px solid #1e232c;padding-bottom:6px}
.grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(150px,1fr));gap:10px;margin-bottom:8px}
.m-tabs{display:flex;gap:4px;flex-wrap:wrap;margin:0 0 18px;border-bottom:1px solid #222833;padding-bottom:0}
.m-tabs a{padding:8px 16px;border-radius:8px 8px 0 0;cursor:pointer;font-size:13px;color:#8b94a3;border:1px solid transparent;border-bottom:none;user-select:none}
.m-tabs a:hover{color:#dfe4ea;background:#1a1f26}
.m-tabs a.on{color:#fff;background:#1a1f26;border-color:#222833;position:relative;top:1px}
.m-panel{margin-top:4px}
.card{background:#161a20;border:1px solid #222833;border-radius:8px;padding:12px 14px}
.card .k{font-size:11px;color:#7c8aa0;margin-bottom:4px}
.card .v{font-size:20px;font-weight:600}
table{width:100%;border-collapse:collapse;font-size:12px}
th{text-align:left;color:#7c8aa0;font-weight:500;padding:6px 8px;border-bottom:1px solid #1e232c;font-size:11px}
td{padding:6px 8px;border-bottom:1px solid #15191f}
td.num{text-align:right;font-variant-numeric:tabular-nums}
th.num{text-align:right}
.muted{color:#5a6472}
a{color:#6aa9ff;text-decoration:none}
.logout{position:fixed;top:20px;right:24px;font-size:12px;color:#8b95a5;cursor:pointer}
</style></head><body>
<div class="logout" onclick="fetch('/admin/logout',{method:'POST'}).then(()=>location.href='/admin')">退出</div>
<h1>管理后台</h1>
<div class="muted" style="font-size:12px">仅自己可见 · 数据实时读取日志与反馈文件</div>
<div id="app"><div class="muted" style="margin-top:40px">加载中…</div></div>
<script>
function esc(x){return String(x==null?'':x).replace(/[&<>"]/g,function(c){return{'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]})}
// 【2026-12-12】展开/收起重启历史（不用内联 onclick，避免多层引号转义出错）
window.toggleHist = function(el){
  // 【2026-12-12】用 nextElementSibling：nextSibling 可能拿到空白文本节点，导致展开后收不回去
  var tr = el.parentNode.nextElementSibling;
  if(!tr) return;
  var open = tr.style.display !== 'none';
  tr.style.display = open ? 'none' : '';
  el.textContent = open ? '展开▼' : '收起▲';
};
window.vPage = function(p){ window._vPage = p; load(); };
function _fmtLocalTime(s){ if(!s) return '-'; var t=new Date(s); if(isNaN(t.getTime())) return String(s); var p=function(n){return String(n).padStart(2,'0');}; return t.getFullYear()+'-'+p(t.getMonth()+1)+'-'+p(t.getDate())+' '+p(t.getHours())+':'+p(t.getMinutes())+':'+p(t.getSeconds()); }
window._fmtLocalTime = _fmtLocalTime;
async function load(){
  var v=await (await fetch('/admin/api/visitors?days=7')).json();
  var f=await (await fetch('/admin/api/feedback')).json();
  var vd=await (await fetch('/admin/api/visitor-detail?days=' + (window._vdDays || 1))).json();
  var h='';
  // ===== 【2026-12-11】积压体检：cron 任务是否落后 =====
  try{
    var bl=await (await fetch('/admin/api/backlog')).json();
    if(bl.items && bl.items.length){
      var bad=bl.items.filter(function(x){return x.level==='bad';});
      var warn=bl.items.filter(function(x){return x.level==='warn';});
      if(bad.length || warn.length){
        var bg = bad.length ? '#3a1420' : '#3a3218';
        var bd = bad.length ? '#f1528f' : '#e0a458';
        h+='<div style="background:'+bg+';border:2px solid '+bd+';border-radius:10px;padding:14px 18px;margin-bottom:16px">';
        h+='<div style="display:flex;align-items:center;gap:10px;margin-bottom:8px">';
        h+='<span style="font-size:20px">'+(bad.length?'🔴':'🟡')+'</span>';
        h+='<b style="color:'+bd+';font-size:15px">'+(bad.length?'后台任务积压':'后台任务轻微滞后')+'</b>';
        h+='</div>';
        bl.items.forEach(function(x){
          if(x.level==='ok') return;
          var c = x.level==='bad' ? '#f1528f' : '#e0a458';
          h+='<div style="font-size:13px;color:#e6e8eb;padding:4px 0"><b style="color:'+c+'">'+esc(x.name)+'</b>：'+x.value+'　<span style="color:#8b95a5;font-size:12px">'+esc(x.hint)+'</span></div>';
        });
        h+='</div>';
      }
    }
  }catch(e){}
  h+='<h2>访问量（近 7 天）</h2><div class="grid">';
  h+='<div class="card"><div class="k">今日请求</div><div class="v">'+(v.total||0)+'</div></div>';
  h+='<div class="card"><div class="k">今日独立 IP</div><div class="v" style="color:#e0a458">'+(v.uniq_ips||0)+'</div></div>';
  h+='<div class="card"><div class="k">意见条数</div><div class="v">'+(f.total||0)+'</div></div>';
  h+='</div>';
  h+='<table><thead><tr><th>日期</th><th class="num">请求数</th></tr></thead><tbody>';
  (v.days||[]).forEach(function(d){ h+='<tr><td>'+esc(d.date)+'</td><td class="num">'+d.hits+'</td></tr>'; });
  h+='</tbody></table>';

    // ===== 最近 24 小时访问曲线 =====
  try{
    var hv=await (await fetch('/admin/api/visitors-hourly')).json();
    var hrow=hv.rows||[], hmx=hv.max||1, htot=hv.total||0;
    var W=960,H=180,PL=48,PR=12,PT=14,PB=26, plotW=W-PL-PR, plotH=H-PT-PB;
    var xx=function(i){return PL+(i/Math.max(1,hrow.length-1))*plotW;};
    var yy=function(v){return PT+plotH-(v/hmx)*plotH;};
    var pts=hrow.map(function(r,i){return xx(i).toFixed(1)+','+yy(r.n).toFixed(1);}).join(' ');
    var sv='<svg viewBox="0 0 '+W+' '+H+'" style="width:100%;height:'+H+'px">';
    sv+='<defs><linearGradient id="vg" x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stop-color="#7aa2f7" stop-opacity=".32"/><stop offset="100%" stop-color="#7aa2f7" stop-opacity="0"/></linearGradient></defs>';
    // 【2026-12-10】纵轴加 25% / 75% 两档（用户要的是纵坐标细一点）
    [0,0.25,0.5,0.75,1].forEach(function(pr){
      var v=Math.round(hmx*pr), y2=yy(v);
      sv+='<line x1="'+PL+'" y1="'+y2.toFixed(1)+'" x2="'+(W-PR)+'" y2="'+y2.toFixed(1)+'" stroke="rgba(128,128,128,.18)" stroke-width="1"/>';
      sv+='<text x="'+(PL-6)+'" y="'+(y2+4).toFixed(1)+'" fill="#6b7686" font-size="9" text-anchor="end">'+v+'</text>';
    });
    sv+='<polygon points="'+pts+' '+(W-PR)+','+(PT+plotH)+' '+PL+','+(PT+plotH)+'" fill="url(#vg)"/>';
    sv+='<polyline points="'+pts+'" fill="none" stroke="#7aa2f7" stroke-width="1.8"/>';
    // 横轴：每 4 小时 + 额外补 1/4 和 3/4 位置
    var _tickSet={};
    // 横轴：每 4 小时一个 + 最后一个（用户确认恢复原样）
    hrow.forEach(function(r,i){ if(i%4===0||i===hrow.length-1) _tickSet[i]=1; });
    Object.keys(_tickSet).map(Number).sort(function(a,b){return a-b;}).forEach(function(i){
      var r=hrow[i]; if(!r) return;
      sv+='<text x="'+xx(i).toFixed(1)+'" y="'+(PT+plotH+14)+'" fill="#6b7686" font-size="9" text-anchor="middle">'+r.hour+'</text>';
    });
    // 悬停提示：每个采样点一个透明圆点 + <title>
    hrow.forEach(function(r,i){
      sv+='<circle cx="'+xx(i).toFixed(1)+'" cy="'+yy(r.n).toFixed(1)+'" r="6" fill="transparent" style="cursor:pointer">'
        +'<title>'+r.hour+'  访问 '+r.n+' 次</title></circle>';
    });
    sv+='</svg>';
    h+='<h2>24h访问曲线 <span style="font-size:12px;font-weight:400;color:var(--text3)">（按小时 · 共 '+htot+' 次请求）</span></h2>'+sv;
  }catch(e){}
h+='<h2>独立 IP（近 7 天，按请求数）</h2><table><thead><tr><th>IP</th><th class="num">请求</th></tr></thead><tbody>';
  (v.by_ip||[]).forEach(function(x){ h+='<tr><td>'+esc(String(x.ip).replace('::ffff:',''))+'</td><td class="num">'+x.n+'</td></tr>'; });
  h+='</tbody></table>';

  // ===== 漏舰长台账（dm_gap）=====
  try{
    var gp=await (await fetch('/admin/api/gaps')).json();
    h+='<h2>漏舰长台账 <span style="font-size:12px;font-weight:400;color:var(--text3)">（真实价丢失 / 红包价异常，按官方标价补）</span></h2>';
    h+='<div class="grid">';
    h+='<div class="card"><div class="k">缺口条数</div><div class="v">'+(gp.total||0)+'</div></div>';
    h+='<div class="card"><div class="k">涉及金额</div><div class="v" style="color:#e0a458">￥'+((gp.sum||0).toFixed(2))+'</div></div>';
    h+='<div class="card"><div class="k">已补账</div><div class="v">'+(gp.applied||0)+'</div></div>';
    h+='</div>';
    if((gp.rows||[]).length){
      h+='<table><thead><tr><th>日期</th><th>场次</th><th>UID</th><th class="num">补账金额</th><th>类型</th><th>状态</th><th>说明</th></tr></thead><tbody>';
      (gp.rows||[]).forEach(function(g){
        h+='<tr><td>'+esc(g.day)+'</td><td style="font-size:11px">'+esc(g.session_id||'-')+'</td><td class="num">'+g.uid+'</td>';
        h+='<td class="num" style="color:#e0a458">￥'+Number(g.official_price).toFixed(2)+'</td>';
        h+='<td>'+esc(g.kind)+'</td>';
        h+='<td>'+(g.applied?'<span style="color:#4caf50">已补</span>':'<span style="color:#e0a458">仅记账</span>')+'</td>';
        h+='<td style="font-size:11px;color:var(--text3)">'+esc(g.note||'')+'</td></tr>';
      });
      h+='</tbody></table>';
    } else {
      h+='<div class="muted" style="font-size:12px;margin:8px 0">暂无缺口（每天 04:20 自动扫描）</div>';
    }
  }catch(e){}

  // ===== 漏录检测（dm_missed）[2026-12-15 新] =====
  try{
    var ms=await (await fetch('/admin/api/missed')).json();
    h+='<h2>漏录检测 <span style="font-size:12px;font-weight:400;color:var(--text3)">（有场次统计但无归档块 · 每天 06:30 扫描）</span></h2>';
    if(!ms.total){
      h+='<div class="muted" style="font-size:12px;margin:8px 0">没有检测到漏录场次</div>';
    } else {
      h+='<div class="grid">';
      h+='<div class="card"><div class="k">漏录场次</div><div class="v" style="color:#e0a458">'+ms.total+'</div></div>';
      h+='<div class="card"><div class="k">未处理</div><div class="v">'+(ms.unresolved||0)+'</div></div>';
      h+='</div>';
      h+='<table><thead><tr><th>日期</th><th>主播</th><th>场次</th><th class="num">弹幕条数</th><th>发现时间</th><th>说明</th></tr></thead><tbody>';
      (ms.rows||[]).forEach(function(m){
        var ft = m.found_ms ? new Date(m.found_ms).toLocaleString('zh-CN',{hour12:false}) : '-';
        h+='<tr><td>'+esc(m.day)+'</td><td>'+esc(m.uname||('UID '+m.uid))+'</td>';
        h+='<td style="font-size:11px">'+esc(m.session_id)+'</td>';
        h+='<td class="num" style="color:#e0a458">'+Number(m.danmaku_count||0).toLocaleString()+'</td>';
        h+='<td style="font-size:11px">'+esc(ft)+'</td>';
        h+='<td style="font-size:11px;color:var(--text3)">'+esc(m.note||'')+'</td></tr>';
      });
      h+='</tbody></table>';
      h+='<div class="muted" style="font-size:12px;margin:8px 0">说明：弹幕原文没进库，无法事后补录；这里只做发现与提醒。预防靠「主播开播前已在监控名单」。</div>';
    }
  }catch(e){}

  // ===== 存储与归档 =====
  try{
  // ===== 【2026-12-14】系统监控（磁盘/内存/网络/负载/进程/服务）=====
  try{
    var sm=await (await fetch('/admin/api/sysmon')).json();
    h+='<h2>系统监控</h2>';
    var card=function(k,v,sub,warn){
      return '<div class="card"><div class="k">'+k+'</div><div class="v" style="font-size:15px'+(warn?';color:#e0a458':'')+'">'+v+
        (sub?'<span style="font-size:11px;color:var(--text3)"> '+sub+'</span>':'')+'</div></div>';
    };
    h+='<div class="grid">';
    if(sm.disk){
      var dp=sm.disk.pct;
      h+=card('磁盘占用',dp+'%','已用 '+sm.disk.usedMB+'MB / 共 '+sm.disk.totalMB+'MB · 剩 '+sm.disk.availMB+'MB', dp>=80);
    }
    if(sm.mem){
      var mp=sm.mem.totalMB?Math.round(sm.mem.usedMB/sm.mem.totalMB*100):0;
      h+=card('内存占用',mp+'%','已用 '+sm.mem.usedMB+'MB / 共 '+sm.mem.totalMB+'MB · 可用 '+sm.mem.availMB+'MB', sm.mem.availMB<200);
    }
    if(sm.load){
      h+=card('系统负载',sm.load.l1.toFixed(2),'1分钟 · 5分钟 '+sm.load.l5.toFixed(2)+' · 15分钟 '+sm.load.l15.toFixed(2), sm.load.l1>2);
    }
    if(sm.uptimeSec){
      var ud=Math.floor(sm.uptimeSec/86400), uh=Math.floor((sm.uptimeSec%86400)/3600);
      h+=card('运行时长', ud+' 天 '+uh+' 小时','',false);
    }
    if(sm.net){
      var rxGB=(sm.net.rxBytes/1073741824).toFixed(2), txGB=(sm.net.txBytes/1073741824).toFixed(2);
      h+=card('网络累计', rxGB+' GB 入', '出 '+txGB+' GB · '+sm.net.iface, false);
    }
    if(sm.sizes){
      h+=card('数据目录', sm.sizes.dbMB+' MB','',false);
      h+=card('备份目录', sm.sizes.backupMB+' MB','',false);
    }
    h+='</div>';

    // [2026-12-15] 服务状态已合并到下方「服务状态」板块（那边有启动时间/重启次数/历史），
    //   这里不再重复输出，只把内存数字交给那边用。
    window._svcMem = {};
    (sm.services||[]).forEach(function(s2){ window._svcMem[s2.name] = s2.memMB; });

    if((sm.procs||[]).length){
      h+='<h2>内存占用 TOP</h2><table><thead><tr><th>用户</th><th class="num">内存</th><th class="num">CPU</th><th>进程</th></tr></thead><tbody>';
      sm.procs.forEach(function(pr){
        h+='<tr><td class="muted">'+esc(pr.user)+'</td><td class="num">'+pr.rssMB+' MB</td><td class="num">'+pr.cpu.toFixed(1)+'%</td><td class="muted" style="font-size:11px">'+esc(pr.cmd)+'</td></tr>';
      });
      h+='</tbody></table>';
    }
  }catch(e){ h+='<h2>系统监控</h2><div class="muted">加载失败: '+esc(e.message)+'</div>'; }

    var st=await (await fetch('/admin/api/storage')).json();
    h+='<h2>存储状态</h2><div class="grid">';
    h+='<div class="card"><div class="k">数据库</div><div class="v" style="font-size:15px">'+(st.dbBytes/1024/1024).toFixed(1)+' MB</div></div>';
    h+='<div class="card"><div class="k">WAL</div><div class="v" style="font-size:15px">'+(st.walBytes/1024/1024).toFixed(1)+' MB</div></div>';
    if (st.mem) h+='<div class="card"><div class="k">进程内存</div><div class="v" style="font-size:15px;color:'+(st.mem.heapUsedMB>st.mem.heapLimitMB*0.7?'#e0a458':'inherit')+'">'+st.mem.rssMB+' MB<span style="font-size:11px;color:var(--text3)"> 堆 '+st.mem.heapUsedMB+'/'+st.mem.heapLimitMB+'</span></div></div>';
    if (st.cache) h+='<div class="card"><div class="k">接口缓存</div><div class="v" style="font-size:15px">'+st.cache.items+' 条<span style="font-size:11px;color:var(--text3)"> ≈'+st.cache.estHeapMB+'MB / '+(st.cache.jsonBytes/1048576).toFixed(1)+'MB JSON</span></div></div>';
    h+='<div class="card"><div class="k">弹幕块</div><div class="v">'+st.blocks+'</div></div>';
    h+='<div class="card"><div class="k">已归档条数</div><div class="v">'+(st.blockItems||0).toLocaleString()+'</div></div>';
    h+='<div class="card"><div class="k">热区未归档</div><div class="v" style="color:'+(st.hot>50000?'#e0a458':'inherit')+'">'+st.hot+'</div></div>';
    h+='<div class="card"><div class="k">场次</div><div class="v">'+st.sessions+'</div></div>';
    h+='<div class="card"><div class="k">有统计</div><div class="v">'+st.withStat+'</div></div>';
    h+='<div class="card"><div class="k">平均块大小</div><div class="v" style="font-size:15px">'+(st.avgBlockBytes/1024).toFixed(0)+' KB</div></div>';
    h+='</div>';
    var bytesPer=(st.blockItems?st.blockBytes/st.blockItems:0);
    h+='<div class="muted" style="font-size:12px;margin-bottom:8px">实测 '+(bytesPer).toFixed(2)+' 字节/条 · 倒排 '+st.posUsers.toLocaleString()+' 用户 / '+st.positions.toLocaleString()+' 位置 · 月度去重用户 '+st.monthUsers.toLocaleString()+'</div>';
    if((st.living||[]).length){
      h+='<h2>正在录制（'+st.living.length+'）</h2><table><thead><tr><th>场次</th><th class="num">弹幕</th><th class="num">互动</th><th class="num">收入</th></tr></thead><tbody>';
      st.living.forEach(function(r){ h+='<tr><td class="muted">'+esc(r.session_id)+'</td><td class="num">'+(r.danmaku_count||0).toLocaleString()+'</td><td class="num">'+(r.interaction_count||0).toLocaleString()+'</td><td class="num">'+(r.total_income||0).toFixed(2)+'</td></tr>'; });
      h+='</tbody></table>';
    }
    h+='<h2>最近归档的场次</h2><table><thead><tr><th>主播</th><th>开播</th><th>下播</th><th class="num">时长</th><th class="num">弹幕</th><th class="num">收入</th></tr></thead><tbody>';
    (st.recent||[]).forEach(function(r){
      var p2=function(x){return String(x).padStart(2,'0')};
      var f=function(ms){ if(!ms) return '-'; var d=new Date(ms); return (d.getMonth()+1)+'-'+p2(d.getDate())+' '+p2(d.getHours())+':'+p2(d.getMinutes()); };
      h+='<tr><td>'+esc(r.uname||'-')+'</td>';
      h+='<td class="muted">'+f(r.start_ms)+'</td>';
      h+='<td class="muted">'+f(r.end_ms)+'</td>';
      h+='<td class="num">'+(r.duration_min?Math.round(r.duration_min)+' 分':'-')+'</td>';
      h+='<td class="num">'+(r.danmaku_count||0).toLocaleString()+'</td>';
      h+='<td class="num">'+(r.total_income||0).toFixed(2)+'</td></tr>';
    });
    h+='</tbody></table>';
  }catch(e){ h+='<h2>存储状态</h2><div class="muted">读取失败: '+esc(e.message)+'</div>'; }

  // ===== 运行日志 =====
  h+='<h2>运行日志</h2><div style="margin-bottom:8px">';
  h+='<select id="logSrc" style="background:#1c2028;border:1px solid #2a2f3a;color:#dfe4ea;padding:5px 10px;border-radius:6px">';
  h+='<option value="rec">录制器</option><option value="web">网站</option><option value="access">访问日志</option></select> ';
  h+='<button id="logReload" style="background:#2a3547;border:1px solid #3d4d66;color:#dfe4ea;padding:5px 14px;border-radius:6px;cursor:pointer">刷新</button> ';
  h+='<span class="muted" style="font-size:11px">录制器/网站日志已过滤 IP 与身份信息</span></div>';
  h+='<pre id="logBody" style="background:#0b0e12;border:1px solid #1e232c;border-radius:8px;padding:12px;max-height:420px;overflow:auto;font-size:11px;line-height:1.6;white-space:pre-wrap;word-break:break-all;margin:0">加载中…</pre>';

  // 访客明细：分页显示，不再一长串往下排
  var _vp = window._vPage || 1, _vsize = 8;
  var _vAll = vd.rows || [];
  var _vPages = Math.max(1, Math.ceil(_vAll.length / _vsize));
  if (_vp > _vPages) _vp = _vPages;
  window._vPage = _vp;
  var _vRows = _vAll.slice((_vp - 1) * _vsize, _vp * _vsize);
  h+='<h2 style="display:flex;align-items:center;gap:12px">今天谁看了什么（可查近7天）'+
     '<select id="vdDays" style="font-size:12px" title="时间范围"><option value="1">今天</option><option value="3">近 3 天</option><option value="7">近 7 天</option></select>'+
     '<span class="muted" style="font-size:12px">共 '+_vAll.length+' 个 IP</span>'+
     '<span style="margin-left:auto;font-size:12px">'+
     '<button onclick="vPage('+(_vp-1)+')" '+(_vp<=1?'disabled':'')+' style="padding:3px 10px">上一页</button>'+
     ' <span class="muted">'+_vp+' / '+_vPages+'</span> '+
     '<button onclick="vPage('+(_vp+1)+')" '+(_vp>=_vPages?'disabled':'')+' style="padding:3px 10px">下一页</button>'+
     '</span></h2>';
  if(!_vAll.length){ h+='<div class="muted">今天还没有访问记录</div>'; }
  else{
    _vRows.forEach(function(r){
      h+='<div class="card" style="margin-bottom:8px">';
      h+='<div style="display:flex;align-items:baseline;gap:10px;margin-bottom:6px">';
      h+='<b style="font-size:13px">'+esc(r.ip)+'</b>';
      h+='<span class="muted" style="font-size:11px">'+r.hits+' 次 · '+esc(String(r.first).slice(11))+' ~ '+esc(String(r.last).slice(11))+'</span>';
      h+='</div>';
      h+='<div style="font-size:12px;color:#9aa4b2;line-height:1.8">';
      h+='<span class="muted">页面：</span>';
      h+=r.pages.map(function(x){return esc(x.name)+'('+x.n+')'}).join(' · ');
      h+='</div>';
      if(r.anchors && r.anchors.length){
        h+='<div style="font-size:12px;color:#e0a458;line-height:1.8">';
        h+='<span class="muted">看过的主播：</span>';
        h+=r.anchors.map(function(x){return esc(x.name)+'('+x.n+')'}).join(' · ');
        h+='</div>';
      }
      h+='</div>';
    });
  }

  h+='<h2>热门路径</h2><table><thead><tr><th>路径</th><th class="num">次数</th></tr></thead><tbody>';
  (v.by_path||[]).forEach(function(x){ h+='<tr><td title="'+esc(x.raw||x.path)+'">'+esc(x.path)+'</td><td class="num">'+x.n+'</td></tr>'; });
  h+='</tbody></table>';

  h+='<h2>收到的意见（'+f.total+' 条）</h2>';
  if(!(f.rows||[]).length){ h+='<div class="muted">还没有</div>'; }
  else{
    h+='<table><thead><tr><th>时间</th><th>来源</th><th>意见</th><th>想录制的主播</th><th>IP</th></tr></thead><tbody>';
    (f.rows||[]).forEach(function(r){
      h+='<tr><td class="muted" style="white-space:nowrap">'+esc(r.ts)+'</td>';
      h+='<td class="muted">'+esc(r.page||'-')+'</td>';
      h+='<td>'+(r.text?esc(r.text):'<span class=\"muted\">（空）</span>')+'</td>';
      h+='<td style="color:#e0a458">'+esc(r.want||'')+'</td>';
      h+='<td class="muted" style="font-size:11px">'+esc(String(r.ip||'').replace('::ffff:',''))+'</td></tr>';
    });
    h+='</tbody></table>';
  }
  // ===== 【2026-12-12】流水差异（独立标签）=====
  try{
    var fd=await (await fetch('/admin/api/flow-diff?limit=200')).json();
    h+='<h2>流水差异</h2>';
    h+='<div class="muted" style="font-size:12px;margin-bottom:8px">共 '+fd.total+' 场，其中 '+fd.changed+' 场有差异。旧值=录制增量，新值=全量重算。</div>';
    if(fd.rows&&fd.rows.length){
      var th='';
      fd.rows.forEach(function(r){
        var dg=r.d_guard,dgf=r.d_gift,ds=r.d_sc,dtot=r.d_total;
        // [2026-12-14 修] 原来只判断舰长/礼物/SC 三项差，漏了「合计差」——
        //   有些记录只有合计变了（下播期间收入调整），三项都是 0 → 被 return 掉，
        //   表现就是「明明有差异却不显示」。现在把合计也纳入判断。
        if(Math.abs(dg)<0.01&&Math.abs(dgf)<0.01&&Math.abs(ds)<0.01&&Math.abs(dtot||0)<0.01) return;
        var col=function(v){ return v>0?'#4a9e6b':(v<0?'#d94a7a':'#7c8aa0'); };
        var t=r.start_ms?new Date(Number(r.start_ms)).toLocaleString('zh-CN',{hour12:false}).slice(5,16):'-';
        th+='<tr><td>'+esc(r.uname)+'</td><td class="muted" style="font-size:11px">'+esc(t)+'</td>';
        th+='<td class="num">'+Math.round(r.old_guard)+' → '+Math.round(r.new_guard)+'</td>';
        th+='<td class="num" style="color:'+col(dgf)+'">'+(Math.abs(dgf)<0.01?'-':(dgf>0?'+':'')+dgf.toFixed(2))+'</td>';
        th+='<td class="num" style="color:'+col(ds)+'">'+(Math.abs(ds)<0.01?'-':(ds>0?'+':'')+ds.toFixed(2))+'</td>';
        // dtot 已在上面声明
        th+='<td class="num" style="color:'+col(dtot)+';font-weight:600">'+(Math.abs(dtot)<0.01?'0':(dtot>0?'+':'')+dtot.toFixed(2))+'</td></tr>';
      });
      h+='<table><thead><tr><th>主播</th><th>开播</th><th class="num">舰长 旧→新</th><th class="num">礼物差</th><th class="num">SC差</th><th class="num">合计差</th></tr></thead><tbody>'+th+'</tbody></table>';
    } else { h+='<div class="muted">暂无记录</div>'; }
  }catch(e){ h+='<h2>流水差异</h2><div class="muted">加载失败: '+esc(e.message)+'</div>'; }

  // ===== 【2026-12-12】服务状态（独立标签）=====
  try{
    var sv=await (await fetch('/admin/api/services-status')).json();
    h+='<h2>服务状态</h2>';
    var upH=Math.floor((sv.system_uptime_sec||0)/3600), upM=Math.floor(((sv.system_uptime_sec||0)%3600)/60);
    h+='<div class="muted" style="font-size:12px;margin-bottom:8px">服务器已运行 '+upH+' 小时 '+upM+' 分</div>';
    var sh='';
    (sv.services||[]).forEach(function(x){
      var okc=x.active==='active'?'#4a9e6b':'#d94a7a';
      // [2026-12-15] 合并 sysmon 的内存数据（原来分两个板块，用户要求合并）
      var _mem = (window._svcMem && window._svcMem[x.name]);
      sh+='<tr><td>'+esc(x.name)+'</td><td style="color:'+okc+'">'+esc(x.active)+'</td>';
      sh+='<td class="num">'+(_mem!=null?_mem+' MB':'-')+'</td>';
      sh+='<td class="muted" style="font-size:11px">'+esc(window._fmtLocalTime ? window._fmtLocalTime(x.since) : (x.since||'-'))+'</td><td class="num">'+x.restarts+'</td>';
      sh+='<td class="muted" style="font-size:11px;cursor:pointer" onclick="toggleHist(this)">展开▼</td></tr>';
      var hh='';
      (x.history||[]).forEach(function(e){
        var cc=e.kind==='start'?'#4a9e6b':(e.kind==='fail'?'#d94a7a':'#7c8aa0');
        hh+='<tr><td class="muted" style="font-size:11px">'+esc(e.ts)+'</td><td style="color:'+cc+'">'+esc(e.kind)+'</td><td class="muted" style="font-size:11px">'+esc(e.msg)+'</td></tr>';
      });
      sh+='<tr style="display:none"><td colspan="6" style="background:#12161c;padding:8px 12px">'+(hh?'<table style="width:100%"><tbody>'+hh+'</tbody></table>':'<span class="muted">暂无记录</span>')+'</td></tr>';
    });
    h+='<table><thead><tr><th>服务</th><th>状态</th><th class="num">内存</th><th>启动时间</th><th class="num">重启次数</th><th></th></tr></thead><tbody>'+sh+'</tbody></table>';
  }catch(e){ h+='<h2>服务状态</h2><div class="muted">加载失败: '+esc(e.message)+'</div>'; }

  document.getElementById('app').innerHTML=h;
  var _vdSel=document.getElementById('vdDays'); if(_vdSel){ _vdSel.value=String(window._vdDays||1); _vdSel.onchange=function(){ window._vdDays=Number(_vdSel.value)||1; load(); }; }

// 把连续内容按 <h2> 分组，变成可切换的标签页
function buildTabs(){
  var app=document.getElementById('app');
  var kids=Array.prototype.slice.call(app.children);
  if(!kids.length) return;
  var groups=[], cur=null;
  kids.forEach(function(el){
    if(el.tagName==='H2'){
      // 标题里如果带按钮（如分页），整块保留在组内
      // 只取标题文字，不把里面的分页按钮也算进去
      var _t = '';
      for (var _i = 0; _i < el.childNodes.length; _i++) {
        if (el.childNodes[_i].nodeType === 3) { _t += el.childNodes[_i].nodeValue; }
        else break;
      }
      cur={title:(_t || el.textContent || '').trim(), els:[el]};
      groups.push(cur);
    } else if(cur){ cur.els.push(el); }
    else { cur={title:'概览', els:[el]}; groups.push(cur); }
  });
  if(groups.length<2) return;
  var bar=document.createElement('div');
  bar.className='m-tabs';
  var panels=[];
  groups.forEach(function(g,i){
    var a=document.createElement('a');
    a.textContent=g.title.replace(/（.*?）/g,'').replace(/\(.*?\)/g,'').trim();
    a.onclick=function(){ show(i); };
    bar.appendChild(a);
    var d=document.createElement('div');
    d.className='m-panel';
    g.els.forEach(function(e){ d.appendChild(e); });
    panels.push(d);
  });
  app.innerHTML='';
  app.appendChild(bar);
  panels.forEach(function(d){ app.appendChild(d); });
  var cur2=Number(sessionStorage.getItem('adminTab')||0);
  if(cur2>=groups.length) cur2=0;
  function show(i){
    panels.forEach(function(d,k){ d.style.display = k===i?'block':'none'; });
    Array.prototype.forEach.call(bar.children,function(a,k){ a.className = k===i?'on':''; });
    sessionStorage.setItem('adminTab',i);
  }
  show(cur2);
  window.__showTab=show;
}

  // 日志区：切换与刷新
  (function(){
    var body=document.getElementById('logBody');
    var sel=document.getElementById('logSrc');
    if(!body||!sel) return;
    async function pull(){
      body.textContent='加载中…';
      try{
        var d=await (await fetch('/admin/api/logs?src='+sel.value+'&n=400')).json();
        body.textContent=(d.rows&&d.rows.length)?d.rows.join(String.fromCharCode(10)):'（暂无日志）';
        body.scrollTop=body.scrollHeight;
      }catch(e){ body.textContent='加载失败: '+e.message; }
    }
    sel.onchange=pull;
    var btn=document.getElementById('logReload');
    if(btn) btn.onclick=pull;
    pull();
  })();
  buildTabs();
}
load();
</script></body></html>`;
}

function adminLoginPage(err) {
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<title>管理后台</title><meta name="viewport" content="width=device-width,initial-scale=1">
<style>
body{background:#0f1115;color:#dfe4ea;font-family:system-ui;display:flex;align-items:center;justify-content:center;height:100vh;margin:0}
.box{background:#161a20;border:1px solid #222833;border-radius:10px;padding:32px 36px;width:300px}
h1{font-size:16px;margin:0 0 18px}
input{width:100%;box-sizing:border-box;background:#0f1216;border:1px solid #2a3038;border-radius:6px;color:#dfe4ea;padding:10px 12px;font-size:14px;outline:none;margin-bottom:14px}
button{width:100%;background:#e0a458;color:#1a1d22;border:0;border-radius:6px;padding:10px;font-size:14px;font-weight:600;cursor:pointer}
.err{color:#f1528f;font-size:12px;margin-bottom:10px}
</style></head><body>
<form class="box" method="POST" action="/admin/login">
<h1>管理后台</h1>
${err ? '<div class="err">' + err + '</div>' : ''}
<input type="password" name="key" placeholder="口令" autofocus autocomplete="current-password">
<button type="submit">进入</button>
</form></body></html>`;
}

// 并发上限：同时在处理的请求数超过这个值就拒绝（返回 503 + Retry-After）
// 0 表示不限
const MAX_CONCURRENT = Number(process.env.MAX_CONCURRENT || 0);
// 单 IP 限速：每 IP 每 10 秒最多 N 次请求，0 表示不限
const RATE_LIMIT = Number(process.env.RATE_LIMIT || 0);

let activeReq = 0;               // 当前正在处理的请求数
const ipHits = new Map();        // ip -> [ts, ts, ...]
let rejected = 0;                // 累计拒绝数
let peakConcurrent = 0;          // 历史最高并发

function rateHit(ip) {
  if (!RATE_LIMIT) return true;
  const now = Date.now();
  const arr = (ipHits.get(ip) || []).filter(t => now - t < 10000);
  if (arr.length >= RATE_LIMIT) { ipHits.set(ip, arr); return false; }
  arr.push(now);
  ipHits.set(ip, arr);
  // 【2026-12-12】ipHits 原来只增不减：每个访问过的 IP 都会留一个 key，
  // 长期运行（或被大量不同 IP 扫描）会无限积累。超过 2 万个 IP 时清掉已经过期的条目。
  if (ipHits.size > 20000) {
    for (const [k, v] of ipHits) {
      if (!v.length || now - v[v.length - 1] > 10000) ipHits.delete(k);
    }
  }
  return true;
}

function isPrivate(ip) {
  const s = String(ip || '').replace(/^::ffff:/, '');
  return s === '::1' || s.startsWith('127.') || s.startsWith('10.')
      || s.startsWith('192.168.') || /^172\.(1[6-9]|2\d|3[01])\./.test(s);
}

// CORS：只回显白名单内的 Origin，不再用 *
function corsHeaders(req) {
  const h = {};
  const origin = req && req.headers ? req.headers.origin : '';
  if (origin && ALLOW_ORIGINS.length && ALLOW_ORIGINS.includes(origin)) {
    h['Access-Control-Allow-Origin'] = origin;
    h['Access-Control-Allow-Methods'] = 'GET, OPTIONS';
    h['Access-Control-Allow-Headers'] = 'Content-Type';
    h['Vary'] = 'Origin';
  }
  return h;
}

const API_LABELS_EXTRA = {
  '/api/user/sessions-detail': '弹幕搜索', '/api/session/replay': '弹幕回放', '/api/session/sc': 'SC 回放',
  '/api/user/danmaku': '用户弹幕', '/api/user/session': '用户场次', '/api/danmaku/window': '跨场弹幕',
  '/api/sessions-detail': '弹幕搜索', '/api/report/monthly': '主播月度明细',
  '/api/setup/channels': '管理·频道', '/api/setup/channels/add': '管理·添加主播', '/api/setup/channels/delete': '管理·删除主播',
  '/api/setup/channels/update': '管理·修改主播', '/api/setup/groups': '管理·分组', '/api/setup/config': '管理·配置',
  '/api/setup/backups': '管理·备份', '/api/setup/backups/create': '管理·创建备份', '/api/setup/backups/download': '管理·下载备份',
  '/api/setup/backups/delete': '管理·删除备份', '/api/setup/data-info': '管理·数据概况', '/api/setup/maintenance': '管理·维护',
  '/api/setup/logs': '管理·日志', '/api/setup/services': '管理·服务状态', '/api/setup/status': '管理·系统状态',
  '/api/setup/admin-key': '管理·口令', '/api/setup/avatars': '管理·头像缓存', '/api/setup/avatars/refresh': '管理·刷新头像',
  '/api/avatar': '主播头像', '/api/channel': '主播信息', '/api/meta': '站点信息', '/api/years': '年份列表',
  '/api/liveboard': '实时看板', '/api/channels': '主播列表', '/api/report/monthly-all': '月度直播',
  '/api/board/unions': '社团列表', '/api/overview/stats': '概览', '/api/report/overview': '流水总览',
  '/api/report/session-full': '场次完整报表', '/api/data-range': '时间范围', '/api/freshness': '数据新鲜度',
  '/api/report/day': '主播日报', '/api/report/days': '按天汇总', '/api/session/insight': '本场洞察',
  '/api/board': '主播总览', '/api/session': '场次数据', '/api/analysis/flow': '流水分析',
  '/api/analysis/payers': '付费人数', '/api/analysis/sc': 'SC 分析', '/api/redpacket': '红包记录',
  '/api/blindbox': '盲盒盈亏', '/api/fans/monitor': '粉丝监控', '/api/user/search': '用户搜索',
  '/api/user/detail': '用户明细', '/api/report/pay': '付费日报', '/api/fans/overlap': '粉丝重合度',
  '/api/rank': '排行榜', '/api/sc/history': 'SC 历史', '/api/stats': '全站统计', '/api/fans/all': '粉丝全景',
  '/api/years': '年份列表', '/api/anchor/history': '主播详情', '/api/liveboard/trend': '同接趋势',
  '/api/living': '在播列表', '/api/stats/live-trend': '同接趋势', '/api/session/buckets': '场次分桶',
  '/api/blindbox/anchor': '盲盒主播明细', '/api/blindbox/session': '盲盒场次明细',
  '/api/feedback': '意见提交', '/api/feedback/list': '意见列表', '/api/fans/all': '粉丝全景',
  '/api/fanmedal/status': '粉丝牌状态', '/api/guard/reconcile': '舰长核对', '/api/anchor/roommap': '房间映射',
  '/api/admin/services': '服务检测', '/api/stats/visitors': '访客统计', '/api/stats/visitor-detail': '访客明细',
  '/api/stats/live-trend': '同接趋势', '/api/__guard': '健康检查', '/setup': '管理设置'
};
function pathLabelCn(p) {
  var raw = String(p || ''); var pth = raw.split('?')[0];
  if (API_LABELS_EXTRA[pth]) return API_LABELS_EXTRA[pth];
  if (pth === '/' || pth === '/index.html') return '首页';
  if (pth === '/admin' || pth.startsWith('/admin/')) return '管理后台';
  if (pth.startsWith('/api/')) return '接口 ' + pth.replace('/api/', '');
  if (/\.(png|jpg|jpeg|svg|ico|css|js|webp|woff2?)$/i.test(pth)) return '静态文件 ' + pth.split('/').pop();
  return pth;
}
function json(res, data, code = 200, req = null) {
  // 头像统一走本站缓存 /avatar/<uid>（前端不再直连 B 站，避免防盗链与重复加载）
  const body = JSON.stringify(data, function (k, v) { if (k === 'face_url' && typeof v === 'string' && /^https?:/i.test(v) && this && this.uid) return '/avatar/' + this.uid; return v; });
  // 缓存分工（2026-12-09）：
  //   小响应 → cacheSet 在服务端缓存（省计算，占内存少）
  //   大响应 → 不占服务端内存，交给浏览器存（Cache-Control）
  // 实时性接口：数据随时在变，浏览器不能存
  const _p = (req && req.url) ? String(req.url).split('?')[0] : '';
  const _realtime =
    _p === '/api/liveboard' ||        // 实时看板（同接/在线随时变）
    _p === '/api/danmaku' ||          // 弹幕流
    _p === '/api/freshness' ||        // 数据新鲜度
    _p === '/api/session/insight' ||  // 本场洞察（直播中会变）
    _p === '/api/stats' ||            // 全站统计
    _p === '/api/liveboard/trend';    // 在线曲线
  const _big = body.length > 50 * 1024;
  // sc/history 的数据半个月才更新一次（cron 1 号/16 号），给长缓存
  const _cc = _realtime ? 'no-store'
            : (_p === '/api/sc/history' ? 'private, max-age=3600'
            : (_big ? 'private, max-age=180' : 'private, max-age=30'));
  const _headers = Object.assign(
    {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': _cc
    },
    corsHeaders(req)
  );
  const _acceptGz = req && req.headers && /gzip/.test(req.headers['accept-encoding'] || '') && body.length > 1024;
  if (_acceptGz) {
    try {
      require('zlib').gzip(Buffer.from(body), { level: 5 }, (err, buf) => {
        if (err) { try { res.writeHead(code, _headers); res.end(body); } catch (e) {} return; }
        const _etag = '"' + require('crypto').createHash('md5').update(body).digest('hex').slice(0, 16) + '"';
        if (!_realtime) _headers['ETag'] = _etag;
        if (!_realtime && req && req.method === 'GET' && req.headers['if-none-match'] === _etag) {
          try { res.writeHead(304, { 'ETag': _etag, 'Cache-Control': _cc }, corsHeaders(req)); res.end(); } catch (e) {}
          return;
        }
        _headers['Content-Encoding'] = 'gzip';
        _headers['Content-Length'] = buf.length;
        try { res.writeHead(code, _headers); res.end(buf); } catch (e) {}
      });
      return;
    } catch (e) {}
  }
  const _etag = '"' + require('crypto').createHash('md5').update(body).digest('hex').slice(0, 16) + '"';
  if (!_realtime) _headers['ETag'] = _etag;
  if (!_realtime && req && req.method === 'GET' && req.headers['if-none-match'] === _etag) {
    try { res.writeHead(304, { 'ETag': _etag, 'Cache-Control': _cc }, corsHeaders(req)); res.end(); } catch (e) {}
    return;
  }
  res.writeHead(code, _headers);
  res.end(body);
}

// 访问闸门：返回 true 表示放行
function accessAllowed(req, p) {
  if (ACCESS_MODE === 'public') return true;
  const ip = req.socket.remoteAddress;
  if (isPrivate(ip)) return true;                     // 本机/内网永远放行
  if (ACCESS_MODE === 'local') return false;          // 对外关闭
  if (ACCESS_MODE === 'key') {
    if (!ACCESS_KEY) return false;
    const u = new URL(req.url, 'http://x');
    if (u.searchParams.get('key') === ACCESS_KEY) return true;
    const cookie = req.headers.cookie || '';
    return cookie.split(';').some(c => c.trim() === 'access_key=' + ACCESS_KEY);
  }
  return true;
}

// ---------- API ----------
// 通用时间区间：优先 from/to（毫秒），否则回退 days
const CACHE = new Map();   // 接口结果缓存（秒级），减少重复统计
// ===== 缓存加固（2026-12-09）=====
// 只缓存「小响应」：大响应交给浏览器缓存（Cache-Control），不占服务端内存
// 实测：付费日报 246KB、fans/all 246KB 这类大对象堆在内存里，300 条能占几百 MB
const CACHE_MAX_ITEM = 50 * 1024;      // 单条 JSON 超过 50KB 不缓存
// 【重要】JSON 字符串长度 ≠ 实际堆占用。
// JS 对象比序列化文本大 3~5 倍（字段名下划线、对象头、Map 桶、堆碎片），
// 实测：JSON 合计约 20MB 时进程 RSS 冲到 483MB。
// 所以这里按 4 倍系数折算，封顶 12MB JSON ≈ 48MB 实际堆。
// 【口径说明】4 倍只覆盖「JSON 字符串 → JS 对象」的膨胀（3~5 倍）。
// 还需要覆盖：
//   · Map 桶与 Entry 开销（每条约 80B，相对可忽略）
//   · 长期持有导致 V8 无法压缩堆 → 碎片累积（1.3~1.6 倍）
// 所以实际系数取 6，比 4 保守。
const CACHE_JSON_CAP = 40 * 1024 * 1024;   // 40MB JSON（激进方案）
const CACHE_OVERHEAD = 6;                  // 实际堆 ≈ JSON × 6 ≈ 120MB 上限
let _cacheBytes = 0;                   // 累计的 JSON 字节
function cacheBytesOf(v) {
  try { return JSON.stringify(v).length; } catch (e) { return 0; }
}
function cacheSet(key, val) {
  // 【关键】只存 JSON 字符串，不存 JS 对象。
  // 对象在 V8 里常驻会让堆无法压缩，实测膨胀 4~6 倍；
  // 字符串是连续内存，膨胀只有 1.2 倍。
  const payload = val && val.v !== undefined ? val.v : val;
  let js;
  try { js = JSON.stringify(payload); } catch (e) { return false; }
  const size = js.length;
  if (size > CACHE_MAX_ITEM) return false;       // 大响应不缓存，交给浏览器
  const old2 = CACHE.get(key);
  if (old2) _cacheBytes -= (old2._s || 0);
  const entry = { t: (val && val.t) || Date.now(), s: js, _s: size };
  CACHE.set(key, entry);
  _cacheBytes += size;
  // 超总量 → 淘汰最旧
  while (_cacheBytes > CACHE_JSON_CAP && CACHE.size > 1) {
    const k0 = CACHE.keys().next().value;
    _cacheBytes -= (CACHE.get(k0)._s || 0);
    CACHE.delete(k0);
  }
  return true;
}
function cacheGet(entry) {
  if (!entry) return undefined;
  try { return JSON.parse(entry.s); } catch (e) { return undefined; }
}
// uid → uname 的全局 LRU（user 表 48.9 万行，避免重复查）
const _unameCache = new Map();
const _UNAME_MAX = 20000;
function unameOf(uid) {
  if (_unameCache.has(uid)) return _unameCache.get(uid);
  let v = null;
  try { const r = db.prepare('SELECT uname FROM user WHERE uid=?').get(uid); v = r ? r.uname : null; } catch (e) {}
  if (_unameCache.size > _UNAME_MAX) { _unameCache.delete(_unameCache.keys().next().value); }
  _unameCache.set(uid, v);
  return v;
}
function cacheStat() { return { items: CACHE.size, jsonBytes: _cacheBytes, estHeapMB: Math.round(_cacheBytes * CACHE_OVERHEAD / 1048576) }; }


// ===== 日报缓存预热（启动后 + 每 10 分钟）=====
// 内存占用：25 主播 × 2 天 × ~4KB ≈ 0.2MB，可忽略
function warmDailyCache() {
  try {
    const d = new Date();
    const days = [];
    for (let i = 0; i < 2; i++) {
      const t = new Date(d.getTime() - i * 86400000);
      days.push(t.getFullYear() + "-" + String(t.getMonth()+1).padStart(2,"0") + "-" + String(t.getDate()).padStart(2,"0"));
    }
    const chans = db.prepare("SELECT uid FROM channel WHERE COALESCE(hidden,0)=0").all();
    let n = 0;
    for (const day of days) {
      // 全平台（uid=0）
      try { api["/api/report/day"](new URLSearchParams("day=" + day)); n++; } catch (e) {}
      // 各主播
      for (const c of chans) {
        try { api["/api/report/day"](new URLSearchParams("day=" + day + "&uid=" + c.uid)); n++; } catch (e) {}
      }
    }
    if (n > 0) console.log("[预热] 日报缓存 " + n + " 条");
  } catch (e) {
    console.log("[预热] 失败: " + e.message);
  }
  // 【2026-12-11】预热 fan_medal_member 的映射（付费日报用）。
  // 原来每次重启后第一次访问要 2.5 秒做 10 万行 GROUP BY，之后才进缓存。
  // 现在启动就后台算好，访客永远不会碰到冷启动。
  try {
    const t0 = Date.now();
    const fm = {};
    for (const x of db.prepare('SELECT target_uid, COUNT(*) n FROM fan_medal_member GROUP BY target_uid').all()) {
      fm[x.target_uid] = x.n;
    }
    cacheSet('fmMap', { t: Date.now(), v: fm });
    console.log("[预热] 粉丝团映射 " + Object.keys(fm).length + " 个主播（" + (Date.now() - t0) + "ms）");
  } catch (e) {
    console.log("[预热] 粉丝团映射失败: " + e.message);
  }
}

// 时间戳 → 本地日期字符串（YYYY-MM-DD）
// 绝不能用 toISOString()：服务器 CST 是 UTC+8，凌晨 0-8 点会算成前一天
// 数据分界点：2026-12-10 00:00
// 【2026-12-12 改】原为 12-07。用户决定：12-10 之前的场次统一用外部数据（外部数据源/外部数据），
// 因为本地录制在 12-07~12-09 仍有 12~16% 的流水缺口（12-07 缺口几乎全来自 某主播 -￥…）。
// 【2026-12-12 续】切点抽到 lib/cutover.js 作为单一来源：
//   之前 server.js 与 lib/active.js 各写一份，server.js 改了 active.js 没改，
//   导致 12-07~09 被外部+本地重复计算（某主播多 ￥101,411）。
// 回滚：改 lib/cutover.js 里的 2026, 11, 10（两处调用方自动跟随）。
const { CUTOVER_MS } = require('./lib/cutover');
const CUTOVER_STR = '2026-12-07 00:00:00';

// 外部数据源的历史名字（主播改过名）
// external_stats.live_duration 是 'HH:MM:SS' 字符串，转成小时数
function durToHours(v) {
  if (v == null) return 0;
  if (typeof v === 'number') return v / 60;
  const m = String(v).match(/^(\d+):(\d{1,2}):(\d{1,2})$/);
  if (m) return Number(m[1]) + Number(m[2]) / 60 + Number(m[3]) / 3600;
  const n = Number(v);
  return isFinite(n) ? n / 60 : 0;
}

const NAME_ALIAS = (OPEN_CFG.nameAlias && typeof OPEN_CFG.nameAlias === 'object') ? OPEN_CFG.nameAlias : {};

// ===================== 统一数据层 =====================
// 所有报表都通过这里取数，避免「每个接口写一遍、改一处漏三处」
//
// 规则：
//   month < 2026-12  → 外部数据源 external_stats（本地已归档）
//   month >= 2026-12 → 本地 live_session
//
// 返回统一结构：{ uid, uname, sessions, danmaku, gift, guard, sc, revenue,
//                 hours, fans, payers, src }

function isExtMonth(month) { return !!month && month < '2026-12'; }

// 本地时间戳 → 'YYYY-MM-DD HH:mm:ss'（查外部数据源表的字符串比较用）
function localStampStr(ms) {
  const d = new Date(ms);
  const p = n => String(n).padStart(2, '0');
  return d.getFullYear() + '-' + p(d.getMonth()+1) + '-' + p(d.getDate()) + ' ' +
         p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds());
}

// 外部数据源月表（按月全站）
function extMonthRows(month) {
  const ym = month.replace('-', '');
  const aliases = {};
  for (const [cur, old] of Object.entries(NAME_ALIAS)) aliases[old] = cur;

  // 【2026-12-11 修】原来这里只用精确匹配 byName.get(c.uname)，导致
  //   示例主播 / 示例主播（大小写）、示例主播 / 示例主播（后缀）
  // 这类名字差异全部匹配不上，整月数据丢失（实测示例主播 302 场没并进来）。
  // 和 monthBoard 用同一套归一化规则。
  const norm = (t) => String(t || '').trim().toLowerCase()
    .replace(/[_\-\s]*(channel|official|offical)$/g, '')
    .replace(/[_\-\s]+$/g, '');

  const chans = db.prepare("SELECT uid, uname, face_url, group_name, fans_count FROM channel WHERE COALESCE(hidden,0)=0").all();
  const byName = new Map();
  for (const e of db.prepare("SELECT anchor_name, revenue, danmaku_total, gift, guard, super_chat, " +
      "effective_days, live_duration, attention, guard_3, danmaku_user_count, payer_count " +
      "FROM external_stats WHERE month=?").all(ym)) {
    const nm = aliases[e.anchor_name] || e.anchor_name;
    const old = byName.get(nm);
    // 同名多行时：付费人数取非零的那个（外部数据源缺时用外部数据补）
    if (old && !old.payer_count && e.payer_count) {
      e.revenue = old.revenue || e.revenue;
      e.danmaku_total = old.danmaku_total || e.danmaku_total;
    } else if (old && old.payer_count && !e.payer_count) {
      e.payer_count = old.payer_count;
    }
    byName.set(nm, e);
    // 同时按归一化名字建索引，供大小写/后缀不同的情况兜底
    const nk = norm(nm);
    if (!byName.has('#' + nk)) byName.set('#' + nk, e);
  }

  const out = [];
  for (const c of chans) {
    // 先精确匹配，再按归一化名字兜底
    const e = byName.get(c.uname) || byName.get('#' + norm(c.uname));
    if (!e) continue;
    out.push({
      uid: c.uid, uname: c.uname, face_url: c.face_url, group_name: c.group_name,
      sessions: e.effective_days || 0,
      danmaku: e.danmaku_total || 0,
      gift: e.gift || 0, guard: e.guard || 0, sc: e.super_chat || 0,
      revenue: e.revenue || 0,
      hours: Math.round(durToHours(e.live_duration) * 10) / 10,
      fans: e.attention || c.fans_count || 0,
      payers: e.payer_count || 0,
      guardTotal: e.guard_3 || 0,
      active_days: e.effective_days || 0,
      valid_days: e.effective_days || 0,
      avg_online: 0,          // 外部数据源月表没有同接均值
      fansGrowth: null,
      src: 'ext'
    });
  }
  return out;
}

// 本地月表
function localMonthRows(month) {
  const from = new Date(month + '-01T00:00:00').getTime();
  const d = new Date(from); d.setMonth(d.getMonth() + 1);
  const monthEnd = d.getTime();
  // 【2026-12-11 修】原来把上界截到「今天零点」，导致今天 0 点后开播的场次
  // （包括正在直播的）完全不进统计，月度直播/主播总览永远看不到实时数据。
  // 改成「本月底」和「明天零点」取小 —— 既包含今天已开播的场次，又不越界到下个月。
  // 未结束场次的持续时长在 SQL 里用 strftime('now') 动态算，会随直播推进而增长。
  const tomorrowStart = new Date(); tomorrowStart.setHours(0,0,0,0); tomorrowStart.setDate(tomorrowStart.getDate()+1);
  const to = Math.min(monthEnd, tomorrowStart.getTime());

  const rows = db.prepare(`
    SELECT c.uid, c.uname, c.face_url, c.group_name, c.fans_count,
      SUM(CASE WHEN COALESCE(l.status,'')='offline' OR l.session_id LIKE 'off-%' THEN 0 ELSE 1 END) AS sessions,
      COALESCE(SUM(l.danmaku_count),0) AS danmaku,
      -- 【2026-12-10】优先用 dm_session_stat（去重后的准确口径），
      -- live_session 的金额字段是旧口径（含舰长重复计数），只做兜底
      COALESCE(SUM(COALESCE(st.gift_income,  l.gift_income ,0)),0) AS gift,
      COALESCE(SUM(COALESCE(st.guard_income, l.guard_income,0)),0) AS guard,
      COALESCE(SUM(COALESCE(st.sc_income,    l.sc_income   ,0)),0) AS sc,
      COALESCE(SUM(COALESCE(st.total_income, l.total_income,0)),0) AS revenue,
      -- 【2026-12-17】直播时长包含违规场次（口径对齐千秋：live_duration 含违规时长）
      COALESCE(SUM(CASE WHEN l.session_id LIKE 'off-%' THEN 0
        ELSE COALESCE(l.duration_min,(strftime('%s','now')*1000-l.start_ms)/60000.0)
        END),0)/60.0 AS hours,
      COALESCE(SUM(l.pay_user_count),0) AS payers,
      -- 【2026-12-17】有效天改在 JS 里按自然日切分累加（见下方 vd 计算）
      0 AS valid_days
    FROM channel c
    LEFT JOIN live_session l ON l.uid=c.uid AND l.start_ms>=? AND l.start_ms<?
      AND l.start_ms>=${CUTOVER_MS}
    LEFT JOIN session_map sm ON sm.session_id=l.session_id
    LEFT JOIN dm_session_stat st ON st.skey=sm.skey
    WHERE COALESCE(c.hidden,0)=0
      -- 【2026-12-13 修】「全 0 假场次」的排除条件原来写在 JOIN ON 里，只能用 live_session 字段。
      --   但 off- 场次的 live_session 三个字段常是 0（金额还没回写），
      --   而 dm_session_stat 里其实有钱 → 被误排除。
      --   实测：示例主播 off-10000001-20261212 live 全 0、stat 金额被丢掉。
      --   挪到 WHERE 后可以同时看 st，只要有金额就保留。
      AND ( l.session_id IS NULL
            OR NOT (COALESCE(l.total_income,0)=0 AND COALESCE(l.danmaku_count,0)=0 AND COALESCE(l.interaction_count,0)=0)
            OR COALESCE(st.total_income,0) <> 0
            OR COALESCE(st.gift_income,0) <> 0 OR COALESCE(st.guard_income,0) <> 0 OR COALESCE(st.sc_income,0) <> 0 )
    GROUP BY c.uid`).all(from, to);

  // [2026-12-17] 有效天（对齐千秋 / B站口径）：按自然日（00:00 切分）累计「正常」场次时长，
  //   满 7200 秒（120 分钟）= 1 个有效天；跨日场次按时间分摊；duration_valid=0 的违规场次不计有效天。
  const vd = new Map();   // uid -> Map('YYYY-MM-DD' -> minutes)
  try {
    const sessRows = db.prepare(`SELECT uid, start_ms,
        COALESCE(end_ms, strftime('%s','now')*1000) AS e_ms,
        COALESCE(duration_min, (COALESCE(end_ms, strftime('%s','now')*1000) - start_ms)/60000.0) AS dur,
        COALESCE(duration_invalid_ms,0) AS inv_ms
      FROM live_session
      WHERE session_id NOT LIKE 'off-%'
        AND start_ms < ? AND COALESCE(end_ms, strftime('%s','now')*1000) > ?
        AND NOT (COALESCE(total_income,0)=0 AND COALESCE(danmaku_count,0)=0 AND COALESCE(interaction_count,0)=0)
    `).all(to, from);
    for (const s of sessRows) {
      const st = Math.max(s.start_ms, from), en = Math.min(s.e_ms, to);
      const span = s.e_ms - s.start_ms;
      if (en <= st || span <= 0) continue;
      // [2026-12-17] 违规片段作废：有效时长 = 总时长 - duration_invalid_ms
      const durValid = Math.max(0, Number(s.dur) - (Number(s.inv_ms) || 0) / 60000);
      if (durValid <= 0) continue;
      let cur = st;
      let m = vd.get(s.uid); if (!m) { m = new Map(); vd.set(s.uid, m); }
      while (cur < en) {
        const d0 = new Date(cur); d0.setHours(0,0,0,0);
        const dayEnd = d0.getTime() + 86400000;
        const segEnd = Math.min(en, dayEnd);
        const mins = durValid * (segEnd - cur) / span;
        const key = d0.getFullYear() + '-' + String(d0.getMonth()+1).padStart(2,'0') + '-' + String(d0.getDate()).padStart(2,'0');
        m.set(key, (m.get(key) || 0) + mins);
        cur = segEnd;
      }
    }
  } catch (e) {}
  const vdayCount = (uid) => { const m = vd.get(uid); if (!m) return 0; let n = 0; for (const v of m.values()) if (v >= 120) n++; return n; };

  const out = [];
  for (const r of rows) {
    if (!r.sessions && !r.revenue && !r.danmaku) continue;
    out.push({
      uid: r.uid, uname: r.uname, face_url: r.face_url, group_name: r.group_name,
      sessions: r.sessions || 0, danmaku: r.danmaku || 0,
      gift: r.gift || 0, guard: r.guard || 0, sc: r.sc || 0,
      revenue: r.revenue || 0,
      hours: Math.round((r.hours || 0) * 10) / 10,
      fans: r.fans_count || 0, payers: r.payers || 0,
      active_days: r.sessions || 0,
      valid_days: vdayCount(r.uid),     // [2026-12-17] 自然日正常时长累计 >=7200s 的天数
      avg_online: 0,
      fansGrowth: null,
      src: 'local'
    });
  }
  return out;
}

// 最新粉丝数：优先 fans_daily 最新一条，其次 channel.fans_count
function latestFans(uid, fallback) {
  try {
    const r = db.prepare('SELECT fans_count FROM fans_daily WHERE uid=? ORDER BY date DESC LIMIT 1').get(uid);
    if (r && r.fans_count > 0) return r.fans_count;
  } catch (e) {}
  return fallback || 0;
}

// 按月表累加任意区间（月表 = 场次总和 + 下播流水，最全）
// 12-07 之后用本地精确明细；12-07 之前用月表按天比例折算
function monthRangeAcc(from, to) {
  const acc = new Map();
  if (!(from > 0)) from = new Date(2025, 0, 1).getTime();
  if (!(to > from)) to = Date.now() + 86400000;

  const monA = new Date(from), monB = new Date(to - 1);
  const curM = new Date(monA.getFullYear(), monA.getMonth(), 1);
  const lastM = new Date(monB.getFullYear(), monB.getMonth(), 1);
  const months = [];
  while (curM <= lastM && months.length < 48) {
    months.push(curM.getFullYear() + '-' + String(curM.getMonth() + 1).padStart(2, '0'));
    curM.setMonth(curM.getMonth() + 1);
  }

  const bump = (r, ratio, useLocal) => {
    let o = acc.get(r.uid);
    if (!o) {
      o = { uid: r.uid, uname: r.uname, face_url: r.face_url,
            fans_count: useLocal ? r.fans_count : r.fans,
            group_name: r.group_name,
            sessions: 0, danmaku: 0, minutes: 0, gift: 0, guard: 0, sc: 0,
            revenue: 0, payers: 0, active_days: 0, src: useLocal ? 'local' : (r.src || 'ext') };
      acc.set(r.uid, o);
    } else if (useLocal && o.src !== 'local') { o.src = 'mixed'; }
    o.sessions += Math.round((r.sessions || 0) * ratio);
    o.danmaku += Math.round((useLocal ? r.danmaku : r.danmaku || 0) * ratio);
    o.minutes += Math.round((useLocal ? r.minutes : (r.hours || 0) * 60) * ratio);
    o.gift += (r.gift || 0) * ratio;
    o.guard += (r.guard || 0) * ratio;
    o.sc += (r.sc || 0) * ratio;
    o.revenue += (useLocal ? r.revenue : r.revenue || 0) * ratio;
    o.payers += Math.round((r.payers || 0) * ratio);
    o.active_days += Math.round((useLocal ? r.active_days : (r.valid_days || r.active_days || r.sessions) || 0) * ratio);
  };

  for (const mm of months) {
    const [yy, mo] = mm.split('-').map(Number);
    const mStart = new Date(yy, mo - 1, 1).getTime();
    const mEnd = new Date(yy, mo, 1).getTime();
    const coverFrom = Math.max(from, mStart);
    const coverTo = Math.min(to, mEnd);
    const isFull = (coverFrom <= mStart && coverTo >= mEnd);
    const ratio = isFull ? 1 : Math.max(0, (coverTo - coverFrom) / (mEnd - mStart));

    // 【单日或短区间】整月都用得到：直接用本地/外部数据源明细，别用月表折算
    const spanDays = (coverTo - coverFrom) / 86400000;
    if (spanDays <= 31 && !isFull) {
      // 本地精确（12-07 之后）
      if (coverTo > CUTOVER_MS) {
        for (const r of rangeBoard(Math.max(coverFrom, CUTOVER_MS), coverTo)) bump(r, 1, true);
      }
      // 【2026-12-16】切点前外部：2026-12 的 12/1-10 改读 bwatch_daily（含下播）；更早月份仍走 ext_session
      const preTo = Math.min(coverTo, CUTOVER_MS);
      if (preTo > coverFrom) {
        const aliases2 = {};
        for (const [c2, o2] of Object.entries(NAME_ALIAS)) aliases2[o2] = c2;
        const decStart = new Date(2026, 11, 1).getTime();
        const pushRow = (r) => {
          const nm = aliases2[r.anchor_name] || r.anchor_name;
          const ch = db.prepare('SELECT uid, uname, face_url, group_name, fans_count FROM channel WHERE uname=?').get(nm);
          if (!ch) return;
          bump({ uid: ch.uid, uname: ch.uname, face_url: ch.face_url, fans_count: ch.fans_count,
            group_name: ch.group_name, sessions: r.n, danmaku: r.dm, hours: r.mins / 60,
            minutes: r.mins, gift: r.gift, guard: r.guard, sc: r.sc, revenue: r.inc,
            payers: 0, active_days: r.days, src: 'ext' }, 1, false);
        };
        if (coverFrom < decStart) {
          const preEnd = Math.min(preTo, decStart);
          if (preEnd > coverFrom) {
            const rowsE = db.prepare(`SELECT anchor_name, COUNT(*) n, COALESCE(SUM(danmaku_count),0) dm,
                COALESCE(SUM(duration_min),0) mins, COALESCE(SUM(gift),0) gift,
                COALESCE(SUM(guard),0) guard, COALESCE(SUM(super_chat),0) sc,
                COALESCE(SUM(total_revenue),0) inc, COUNT(DISTINCT date(start_time)) days
              FROM ext_session WHERE start_time>=? AND start_time<?
              GROUP BY anchor_name`).all(localStampStr(coverFrom), localStampStr(preEnd));
            for (const r of rowsE) pushRow(r);
          }
        }
        if (preTo > decStart) {
          const rowsB = db.prepare(`SELECT c.uname AS anchor_name, COUNT(*) n, 0 dm,
              CAST(COALESCE(SUM(b.duration_ms),0)/60000 AS INTEGER) mins,
              COALESCE(SUM(b.gift),0) gift, COALESCE(SUM(b.guard),0) guard, COALESCE(SUM(b.sc),0) sc,
              COALESCE(SUM(b.total),0) inc, COUNT(DISTINCT b.day) days
            FROM bwatch_daily b LEFT JOIN channel c ON c.uid=b.uid
            WHERE b.day>=? AND b.day<?
            GROUP BY c.uname`).all(localStampStr(Math.max(coverFrom, decStart)).slice(0,10), localStampStr(preTo).slice(0,10));
          for (const r of rowsB) pushRow(r);
        }
      }
      continue;
    }

    // 跨分界的月（12月）：monthBoard 已内含「12-07 前外部数据源 + 12-07 后本地」
    // 直接整月用，不能再分段叠加
    const crossMonth = (mStart < CUTOVER_MS && mEnd > CUTOVER_MS);
    if (crossMonth) {
      // 整月查询 → 原样；部分区间 → 按天比例
      for (const r of monthBoard(mm)) bump(r, ratio, false);
      continue;
    }
    // 纯本地月（12-07 之后）
    if (mStart >= CUTOVER_MS) {
      for (const r of rangeBoard(coverFrom, coverTo)) bump(r, 1, true);
      continue;
    }
    // 纯外部数据源月（12-07 之前）：月表按比例
    for (const r of monthBoard(mm)) bump(r, ratio, false);
  }
  return [...acc.values()];
}

// 按任意时间范围聚合主播数据（rank / overview 共用）
// 数据源：本地 live_session（12-07 起） + 外部数据源 ext_session（12-07 前）
function rangeBoard(from, to) {
  const acc = new Map();
  const CUT = CUTOVER_MS;
  // from=0 或过小 → 用最早数据时间（否则 localStampStr(0) 会变成 1970，SQL 范围异常）
  const MAXF = 4000000000000;   // 2096
  if (!(from > 0)) from = new Date(2025, 0, 1).getTime();
  if (!(to > from)) to = Date.now() + 86400000;
  if (to > MAXF) to = MAXF;

  // 1) 本地
  if (to > CUT) {
    const lf = Math.max(from, CUT);
    const rows = db.prepare(`SELECT c.uid, c.uname, c.face_url, c.fans_count, c.group_name,
        SUM(CASE WHEN l.session_id LIKE 'off-%' THEN 0 ELSE 1 END) AS sessions,
        COALESCE(SUM(l.danmaku_count),0) AS dm,
        -- 【2026-12-17】直播时长含违规场次
        COALESCE(SUM(COALESCE(l.duration_min,
          CASE WHEN l.status='live' THEN (strftime('%s','now')*1000 - l.start_ms)/60000.0 ELSE 0 END)),0) AS mins,
        -- 【2026-12-12】和 823 行统一：优先 dm_session_stat（盲盒+舰长修正后的口径），live 只兜底
        COALESCE(SUM(COALESCE(st.gift_income,  l.gift_income ,0)),0) AS gift,
        COALESCE(SUM(COALESCE(st.guard_income, l.guard_income,0)),0) AS guard,
        COALESCE(SUM(COALESCE(st.sc_income,    l.sc_income   ,0)),0) AS sc,
        COALESCE(SUM(COALESCE(st.total_income, l.total_income,0)),0) AS inc,
        COUNT(DISTINCT CASE WHEN l.session_id NOT LIKE 'off-%'
          THEN date(l.start_ms/1000,'unixepoch','localtime') END) AS days
      FROM channel c JOIN live_session l ON l.uid=c.uid
        LEFT JOIN session_map m ON m.session_id=l.session_id
        LEFT JOIN dm_session_stat st ON st.skey=m.skey
      WHERE COALESCE(c.hidden,0)=0 AND l.start_ms>=? AND l.start_ms<?
      GROUP BY c.uid`).all(lf, to);
    for (const r of rows) {
      if (!r.sessions && !r.inc) continue;
      acc.set(r.uid, {
        uid: r.uid, uname: r.uname, face_url: r.face_url, fans_count: r.fans_count,
        group_name: r.group_name,
        sessions: r.sessions || 0, danmaku: r.dm || 0, minutes: r.mins || 0,
        gift: r.gift || 0, guard: r.guard || 0, sc: r.sc || 0,
        revenue: r.inc || 0, payers: r.payers || 0, active_days: r.days || 0,
        src: 'local'
      });
    }
  }

  // 【2026-12-16】外部（切点前）：2026-12 的 12/1-10 改读 bwatch_daily（含下播）；更早月份仍走 ext_session
  if (from < CUT) {
    const aliases = {};
    for (const [cur2, old] of Object.entries(NAME_ALIAS)) aliases[old] = cur2;
    const pushExt = (r) => {
      const nm = aliases[r.anchor_name] || r.anchor_name;
      const ch = db.prepare('SELECT uid, uname, face_url, group_name, fans_count FROM channel WHERE uname=?').get(nm);
      if (!ch) return;
      let o = acc.get(ch.uid);
      if (!o) {
        o = { uid: ch.uid, uname: ch.uname, face_url: ch.face_url, fans_count: ch.fans_count,
              group_name: ch.group_name, sessions: 0, danmaku: 0, minutes: 0,
              gift: 0, guard: 0, sc: 0, revenue: 0, payers: 0, active_days: 0, src: 'ext' };
        acc.set(ch.uid, o);
      }
      o.sessions += r.sessions || 0;
      o.danmaku += r.dm || 0;
      o.minutes += r.mins || 0;
      o.gift += r.gift || 0;
      o.guard += r.guard || 0;
      o.sc += r.sc || 0;
      o.revenue += r.inc || 0;
      o.active_days += r.days || 0;
      if (o.src === 'local') o.src = 'mixed';
    };
    const decStart = new Date(2026, 11, 1).getTime();
    if (from < decStart) {
      const preEnd = Math.min(to, CUT, decStart);
      if (preEnd > from) {
        const rows = db.prepare(`SELECT anchor_name,
            COUNT(*) AS sessions,
            COALESCE(SUM(danmaku_count),0) AS dm,
            COALESCE(SUM(duration_min),0) AS mins,
            COALESCE(SUM(gift),0) AS gift,
            COALESCE(SUM(guard),0) AS guard,
            COALESCE(SUM(super_chat),0) AS sc,
            COALESCE(SUM(total_revenue),0) AS inc,
            COUNT(DISTINCT date(start_time)) AS days
          FROM ext_session WHERE start_time>=? AND start_time<?
          GROUP BY anchor_name`).all(localStampStr(from), localStampStr(preEnd));
        for (const r of rows) pushExt(r);
      }
    }
    if (to > decStart && CUT > decStart) {
      const fromB = Math.max(from, decStart);
      const toB = Math.min(to, CUT);
      if (toB > fromB) {
        const rowsB = db.prepare(`SELECT c.uname AS anchor_name, COUNT(*) AS sessions, 0 AS dm,
            CAST(COALESCE(SUM(b.duration_ms),0)/60000 AS INTEGER) AS mins,
            COALESCE(SUM(b.gift),0) AS gift, COALESCE(SUM(b.guard),0) AS guard, COALESCE(SUM(b.sc),0) AS sc,
            COALESCE(SUM(b.total),0) AS inc, COUNT(DISTINCT b.day) AS days
          FROM bwatch_daily b LEFT JOIN channel c ON c.uid=b.uid
          WHERE b.day>=? AND b.day<?
          GROUP BY c.uname`).all(localStampStr(fromB).slice(0,10), localStampStr(toB).slice(0,10));
        for (const r of rowsB) pushExt(r);
      }
    }
  }

  return [...acc.values()];
}

// 统一入口：按月取全站主播数据
// 跨分界月的处理（如 2026-12）：前半段用外部数据源，后半段用本地，按主播合并
// 社团筛选：'__other__' = 无分组；其余为精确匹配
function _unionMatch(group, union) { return union === '__other__' ? !group : (group || '') === union; }
function _unionUids(union) {
  try {
    if (union === '__other__') return db.prepare("SELECT uid FROM channel WHERE COALESCE(group_name,'')=''").all().map(function (r) { return r.uid; });
    return db.prepare("SELECT uid FROM channel WHERE COALESCE(group_name,'')=?").all(union).map(function (r) { return r.uid; });
  } catch (e) { return []; }
}
function monthBoard(month) {
  if (isExtMonth(month)) return extMonthRows(month);

  // 12 月这种「跨分界」的月份：本地缺的天数用外部数据源补
  const local = localMonthRows(month);
  const covered = new Set();   // 本地有数据的日期
  const from = new Date(month + '-01T00:00:00').getTime();
  const d = new Date(from); d.setMonth(d.getMonth() + 1);
  const to = d.getTime();
  // 【2026-12-12 修】covered 必须也遵守 CUTOVER，否则 12-07~09 会被「双边排除」：
  //   本地数据被 localMonthRows 的 l.start_ms>=CUTOVER 排除，
  //   外部数据被这里的 covered 排除 → 那几天的流水凭空消失。
  // 实测某主播 12-07~12-09 约 ￥…因此消失，月度直播只剩 ￥…。
  for (const x of db.prepare(`SELECT DISTINCT date(start_ms/1000,'unixepoch','localtime') d
      FROM live_session WHERE start_ms>=? AND start_ms<? AND start_ms>=${CUTOVER_MS}`).all(from, to)) covered.add(x.d);

  // 计算本地没覆盖的日期里，外部数据源的数据
  // 【2026-12-16】12 月切点前（12/1-10）的外部金额改读 bwatch_daily（含下播）
  let extParts;
  if (month === '2026-12') {
    const dFrom = localStampStr(from).slice(0,10);
    const dTo = localStampStr(Math.min(to, CUTOVER_MS)).slice(0,10);
    extParts = db.prepare(`SELECT c.uname AS anchor_name, b.day AS d,
        0 AS dm, b.gift, b.guard, b.sc, b.total AS rev,
        CAST(COALESCE(b.duration_ms,0)/60000 AS INTEGER) AS dur, 1 AS n,
        CAST(COALESCE(b.duration_ms,0)/60000 AS INTEGER) AS maxdur
      FROM bwatch_daily b LEFT JOIN channel c ON c.uid=b.uid
      WHERE b.day>=? AND b.day<?
      ORDER BY b.day`).all(dFrom, dTo);
  } else {
    extParts = db.prepare(`SELECT anchor_name, date(start_time) d,
      COALESCE(SUM(danmaku_count),0) dm, COALESCE(SUM(gift),0) gift, COALESCE(SUM(guard),0) guard,
      COALESCE(SUM(super_chat),0) sc, COALESCE(SUM(total_revenue),0) rev,
      COALESCE(SUM(duration_min),0) dur, COUNT(*) n,
      MAX(COALESCE(duration_min,0)) maxdur
    FROM ext_session
    WHERE start_time>=? AND start_time<?
    GROUP BY anchor_name, d`).all(localStampStr(from), localStampStr(to));
  }

  const aliases = {};
  for (const [cur, old] of Object.entries(NAME_ALIAS)) aliases[old] = cur;

  // 【名字归一化 2026-12-09】外部的写法和我们库里的可能不同：
  //   示例主播 / 示例主播（大小写）、示例主播 / 示例主播（后缀）
  // 只靠精确匹配会漏人（实测示例主播的 302 场外部数据全部没并进来）
  const norm = (t) => String(t || '').trim().toLowerCase()
    .replace(/[_\-\s]*(channel|official|offical)$/g, '')
    .replace(/[_\-\s]+$/g, '');

  const byUid = new Map(local.map(r => [r.uid, r]));
  const byName = new Map(local.map(r => [r.uname, r]));
  const byNorm = new Map();
  for (const r of local.values ? local : local) byNorm.set(norm(r.uname), r);
  // channel 也建一份归一化索引，供兜底用
  const chByNorm = new Map();
  for (const c of db.prepare('SELECT uid, uname, face_url, group_name, fans_count FROM channel').all()) {
    chByNorm.set(norm(c.uname), c);
  }

  // 【2026-12-13】记录「本地真实直播时长」—— 必须在 extParts 合并之前取。
  //   extParts 会给 hours 加分，之后再用 hours 判断「有没有真实直播」就失效了。
  //   （踩过：某主播 外部 64 分钟让 hours=1.1，某主播 外部 421 分钟让 hours=7，
  //     于是「hours===0 就用月表兜底」的判断永远不成立，月表 ￥…/ ￥…用不上）
  const localRealHours = new Map();
  for (const r of byUid.values()) localRealHours.set(r.uid, Number(r.hours || 0));

  for (const e of extParts) {
    if (covered.has(e.d)) continue;   // 本地已覆盖这天，不重复算
    const rawName = aliases[e.anchor_name] || e.anchor_name;
    let r = byName.get(rawName) || byNorm.get(norm(rawName));
    if (!r) {
      const ch = chByNorm.get(norm(rawName));
      if (!ch) continue;
      r = { uid: ch.uid, uname: ch.uname, face_url: ch.face_url, group_name: ch.group_name,
            sessions: 0, danmaku: 0, gift: 0, guard: 0, sc: 0, revenue: 0, hours: 0,
            valid_days: 0, fans: ch.fans_count || 0, payers: 0, src: 'mixed' };
      byName.set(ch.uname, r);
      byNorm.set(norm(ch.uname), r);
      byUid.set(ch.uid, r);
    }
    r.sessions += e.n || 0;
    r.danmaku += e.dm || 0;
    r.gift += e.gift || 0; r.guard += e.guard || 0; r.sc += e.sc || 0;
    r.revenue += e.rev || 0;
    r.hours += Math.round((e.dur || 0) / 60 * 10) / 10;
    // 有效天：外部数据源这段里，某天任一场 >= 120 分钟的也算
    if ((e.maxdur || 0) >= 120) r.valid_days = (r.valid_days || 0) + 1;
    if (r.src === 'local') r.src = 'mixed';
  }

  // 【2026-12-13 修】月表兜底：有些主播整月没直播，但下播期间仍收到舰长续费/礼物，
  //   这类人只有 external_stats（月表）里有数，ext_session（场次明细）里一场都没有。
  //   实测 2026-12 有数位这样的主播，
  //   他们原来在月度直播和排行榜里完全不显示 → 与流水总览对不上。
  //   【口径依据】用户确认：外部数据本来就含下播流水
  //   （佐证：月表里 effective_days=0 却有 revenue>0 的，12 月就有 8 位、合计 ￥…）。
  //   所以这里用月表补，不会重复计算——这些人本地本来就没有直播场次。
  const monthKey = month.replace('-', '');
  // 切点之前的月表占比（用于避免 12-10 之后重复计算）
  const _mS = new Date(month + '-01T00:00:00').getTime();
  const _mE = new Date(new Date(_mS).setMonth(new Date(_mS).getMonth() + 1)).getTime();
  const _preEnd = Math.min(_mE, CUTOVER_MS);
  const preRatio = (_mE > _mS) ? Math.max(0, Math.min(1, (_preEnd - _mS) / (_mE - _mS))) : 0;

  const byNormCur = new Map();
  for (const r of byUid.values()) byNormCur.set(norm(r.uname), r);

  try {
    for (const e of db.prepare(
      'SELECT anchor_name, revenue, gift, guard, super_chat, live_duration, effective_days,' +
      ' danmaku_total, payer_count FROM external_stats WHERE month=?').all(monthKey)) {
      const nm = aliases[e.anchor_name] || e.anchor_name;
      const k = norm(nm);
      const ch = chByNorm.get(k);
      if (!ch) continue;
      const cur = byNormCur.get(k);

      // 情形一：明细和本地都没这个人 → 整条补（但只补切点前那部分，避免与本地 off- 重复）
      if (!cur) {
        if (!(Number(e.revenue) > 0 || Number(e.effective_days) > 0)) continue;
        if (preRatio <= 0) continue;
        const rec = { uid: ch.uid, uname: ch.uname, face_url: ch.face_url, group_name: ch.group_name,
          sessions: Math.round((Number(e.effective_days) || 0) * preRatio),
          danmaku: Math.round((Number(e.danmaku_total) || 0) * preRatio),
          gift: (Number(e.gift) || 0) * preRatio,
          guard: (Number(e.guard) || 0) * preRatio,
          sc: (Number(e.super_chat) || 0) * preRatio,
          revenue: (Number(e.revenue) || 0) * preRatio,
          hours: Math.round(durToHours(e.live_duration) * preRatio * 10) / 10,
          valid_days: Math.round((Number(e.effective_days) || 0) * preRatio),
          fans: ch.fans_count || 0, payers: 0, avg_online: 0, fansGrowth: null, src: 'ext' };
        byUid.set(ch.uid, rec);
        byNormCur.set(k, rec);
        continue;
      }

      // 情形二：没有真实直播时长 → 月表明显更全，用月表
      //   【2026-12-13 修】原来要求 cur.src === 'local'，太严：
      //     被 extParts 补过的主播 src 会变成 'mixed'，于是走不到这里，
      //     月表明明更全却不用。
      //     实测 某主播 月表 ￥…、实际只算出 ￥…（ext ￥…+ off ￥…）；
      //         某主播 月表 ￥…、实际只算出 ￥…。
      //   现在改成只看「有没有真实直播时长」：
      //     hours === 0 说明本月没有一场真正的直播（只有下播收入/外部数据），
      //     这时月表一定更全，直接用。有真实直播的场次不会命中这个条件。
      if (process.env.MB_DEBUG && /某主播|某主播/.test(nm)) {
        console.log('[MB_DEBUG] ' + nm + ' cur.hours=' + cur.hours + ' cur.sessions=' + cur.sessions +
          ' cur.revenue=' + cur.revenue + ' cur.src=' + cur.src + ' | 月表 revenue=' + e.revenue);
      }
      const _lrh = localRealHours.has(ch.uid) ? localRealHours.get(ch.uid) : 0;
      if (_lrh === 0 && Number(e.revenue) > cur.revenue) {
        cur.revenue = Number(e.revenue);
        cur.gift = Number(e.gift) || 0;
        cur.guard = Number(e.guard) || 0;
        cur.sc = Number(e.super_chat) || 0;
        cur.danmaku = Number(e.danmaku_total) || cur.danmaku || 0;
        cur.hours = Math.round(durToHours(e.live_duration) * 10) / 10;
        cur.src = 'ext';
      }
    }
  } catch (e) {}

  // 跨分界月（12月）：付费人数口径混用（外部数据源全月去重 + 本地逐场累加）会失真
  // 置 0 让前端显示「-」，等 2027-01 起纯本地就准确了
  for (const r of byUid.values()) r.payers = 0;

  // 【2026-12-16】12 月一次性补正（按主播分摊）：bwatch 12/1-10 + 本地 12/11+ vs 外部月表的差
  if (month === '2026-12') {
    try {
      for (const f of db.prepare("SELECT uid, delta FROM month_fix WHERE month='202612'").all()) {
        const r = byUid.get(f.uid);
        if (r) r.revenue = (r.revenue || 0) + f.delta;
      }
    } catch (e) {}
  }

  return [...byUid.values()];
}

// 弹幕分层 + 集中度（只有本地有）
const _dmStatCache = new Map();
function getDmStat(uid, month) {
  const key = uid + ':' + month;
  if (_dmStatCache.has(key)) return _dmStatCache.get(key);

  const from = new Date(month + '-01T00:00:00').getTime();
  const d = new Date(from); d.setMonth(d.getMonth() + 1);
  const to = d.getTime();
  const d1 = toLocalDay(from);
  const d2 = toLocalDay(to - 1);

  let out = { dm_captain: 0, dm_admiral: 0, dm_governor: 0, dm_normal: 0, dm_medal_only: 0, speakers: 0, top1: 0, top5: 0, top10: 0, top1pct: 0, dependency: 'unknown' };
  try {
    const st = db.prepare(`SELECT SUM(total) AS total, SUM(captain) AS captain, SUM(admiral) AS admiral,
        SUM(governor) AS governor, SUM(normal) AS normal, SUM(medal_only) AS medal_only, MAX(speakers) AS speakers
      FROM dm_daily_stat WHERE uid=? AND COALESCE(owner_day, day) >= ? AND COALESCE(owner_day, day) <= ?`).get(uid, d1, d2) || {};
    const arr = db.prepare(`SELECT SUM(n) AS n FROM dm_top_daily WHERE auid=? AND day>=? AND day<=? GROUP BY u ORDER BY n DESC`).all(uid, d1, d2).map(x => x.n || 0);
    const tot = st.total || 1;
    const sumN = a => a.reduce((x, y) => x + y, 0);
    out = {
      dm_captain: st.captain || 0, dm_admiral: st.admiral || 0, dm_governor: st.governor || 0,
      dm_normal: st.normal || 0, dm_medal_only: st.medal_only || 0, speakers: st.speakers || 0,
      top1: sumN(arr.slice(0, 1)) / tot,
      top5: sumN(arr.slice(0, 5)) / tot,
      top10: sumN(arr.slice(0, 10)) / tot,
      top1pct: sumN(arr.slice(0, Math.max(1, Math.ceil(arr.length * 0.01)))) / tot,
      dependency: 'low'
    };
    out.dependency = out.top10 > 0.6 ? 'high' : out.top10 > 0.35 ? 'partial' : 'low';
  } catch (e) {}
  _dmStatCache.set(key, out);
  return out;
}

// 给定 channel 名，返回所有可能的历史名（用于查询外部数据源表）
function nameVariants(uname) {
  const out = [uname];
  for (const [cur, old] of Object.entries(NAME_ALIAS)) {
    if (cur === uname) out.push(old);
  }
  return out;
}

function localMonth(ms) {
  const d = ms ? new Date(ms) : new Date();
  return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0');
}

function toLocalDay(ms) {
  const d = new Date(ms);
  return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
}

function parseRange(q, defaultDays) {
  const f = Number(q.get("from"));
  const t = Number(q.get("to"));
  if (f > 0 && t > f) return { from: f, to: t, custom: true };
  const days = Math.min(Number(q.get("days")) || defaultDays || 30, 4000);
  const now = Date.now();
  return { from: now - days * 86400000, to: now, days, custom: false };
}

// ===== 意见反馈 =====
// 限制：单条 ≤ 500 字，总共 ≤ 1000 条，文件 ≤ 1MB
const FB_DIR = path.join(__dirname, 'feedback');
const FB_MAX_LEN = 500;        // 单条字数上限
const FB_MAX_ITEMS = 1000;     // 总条数上限
const FB_MAX_FILE = 1024 * 1024; // 单文件 1MB 上限（超了自动滚存）

function fbFile() {
  const d = new Date();
  const ym = d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0');
  return path.join(FB_DIR, 'feedback-' + ym + '.jsonl');
}
function fbEnsureDir() {
  try { fs.mkdirSync(FB_DIR, { recursive: true }); } catch (e) {}
}
// 落盘前检查：目录文件总大小超 1MB 就滚动归档
function fbRotateIfNeeded(fp) {
  try {
    const st = fs.statSync(fp);
    if (st.size < FB_MAX_FILE) return;
    fs.renameSync(fp, fp.replace('.jsonl', '-' + Date.now() + '.jsonl'));
  } catch (e) {}
}

const api = {
  // 访客明细：按 IP 分组，还原每个人的访问轨迹
  '/api/stats/visitor-detail': (q) => {
    const days = Math.min(Number(q.get('days')) || 1, 7);
    const day = q.get('day') || '';
    const ipMap = {};

    // 主播 uid → 名字（翻译成中文名）
    let chMap = {};
    try {
      for (const c of db.prepare('SELECT uid, uname, room_id FROM channel').all()) {
        chMap[c.uid] = c.uname;
        if (c.room_id) chMap['r' + c.room_id] = c.uname;
      }
    } catch (e) {}

    const files = [];
    for (let i = 0; i < days; i++) {
      const d = day ? new Date(day) : new Date(Date.now() - i * 86400000);
      if (day && i > 0) break;
      const fn = 'access-' + d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0') + '.log';
      files.push(path.join(LOG_DIR, fn));
    }

    for (const fp of files) {
      let txt = '';
      try { txt = fs.readFileSync(fp, 'utf8'); } catch (e) { continue; }
      for (const line of txt.split('\n')) {
        if (!line) continue;
        const m = /^(\S+ \S+) (\S+) (\S+) (\S+) (\S+) (\S+)$/.exec(line);
        if (!m) continue;
        const ts = m[1], ip = m[2].replace('::ffff:', ''), path2 = m[4];
        // 跳过管理后台（自己用的，不算访客）
        if (path2.split('?')[0].startsWith('/admin')) continue;
        if (path2.split('?')[0].startsWith('/avatar/')) continue;   // 头像图片请求不算页面访问

        if (!ipMap[ip]) ipMap[ip] = { ip, hits: 0, first: ts, last: ts, pages: {}, anchors: {}, days: {} };
        const cur = ipMap[ip];
        cur.hits++;
        if (ts < cur.first) cur.first = ts;
        if (ts > cur.last) cur.last = ts;
        cur.days[ts.slice(0, 10)] = (cur.days[ts.slice(0, 10)] || 0) + 1;

        // 归类页面
        const pth = path2.split('?')[0];
        let label = '';
        if (pth === '/') label = '首页';
        else if (pth.startsWith('/api/')) {
          // 提取主播
          const um = /[?&]uid=(\d+)/.exec(path2);
          const rm = /[?&]room_id=(\d+)/.exec(path2);
          if (um && chMap[um[1]]) cur.anchors[chMap[um[1]]] = (cur.anchors[chMap[um[1]]] || 0) + 1;
          else if (rm && chMap['r' + rm[1]]) cur.anchors[chMap['r' + rm[1]]] = (cur.anchors[chMap['r' + rm[1]]] || 0) + 1;

          // [2026-12-15 补全] 原来只有 22 个映射，未覆盖的直接显示原始路径
          //   （用户反馈「有些路径我看不懂」）。现在覆盖全部接口。
          const NAMES = {
            // 页面主数据
            '/api/channels': '主播列表', '/api/overview/stats': '概览',
            '/api/rank': '排行榜', '/api/board': '主播总览',
            '/api/report/monthly-all': '月度直播', '/api/report/monthly': '主播月度明细',
            '/api/report/overview': '流水总览', '/api/report/pay': '付费日报',
            '/api/blindbox': '盲盒盈亏', '/api/sc/history': 'SC 历史',
            '/api/anchor/history': '主播详情', '/api/liveboard': '实时看板',
            '/api/fans/monitor': '粉丝监控', '/api/fans/overlap': '粉丝重合度',
            '/api/stats': '全站统计', '/api/data-range': '时间范围',
            '/api/board/unions': '社团列表', '/api/report/day': '主播日报',
            '/api/report/month-days': '月度按天', '/api/search': '搜索',
            '/api/danmaku': '弹幕流',
            // 实时/看板
            '/api/living': '在播列表', '/api/liveboard/trend': '同接趋势',
            '/api/freshness': '数据新鲜度', '/api/meta': '站点信息',
            '/api/years': '年份列表',
            // 场次明细
            '/api/session': '场次数据', '/api/session/detail': '场次详情',
            '/api/session/buckets': '场次分桶', '/api/session/insight': '本场洞察',
            '/api/session/sc': '本场 SC',
            // 分析
            '/api/analysis/flow': '流水分析', '/api/analysis/payers': '付费人数',
            '/api/analysis/sc': 'SC 分析',
            // 盲盒
            '/api/blindbox/anchor': '盲盒主播排行', '/api/blindbox/session': '盲盒场次明细',
            // 粉丝
            '/api/fans/trend': '粉丝趋势', '/api/report/fans': '粉丝报表',
            '/api/report/fans/all': '粉丝全景', '/api/fanmedal/status': '粉丝牌状态',
            // 红包
            '/api/redpacket': '红包记录', '/api/redpacket/winner': '红包中奖名单',
            '/api/flow/diff': '流水差异',
            // 报表生成
            '/api/report/days': '按天汇总', '/api/report/table': '报表数据',
            '/api/report/live': '开播报表', '/api/report/yearly': '年度汇总',
            '/api/report/session-full': '场次完整报表',
            // 用户搜索
            '/api/user/search': '用户搜索', '/api/user/detail': '用户明细',
            '/api/user/find': '昵称反查', '/api/user/pick': '用户候选',
            // 其他
            '/api/feedback': '意见提交', '/api/feedback/list': '意见列表',
            '/api/guard/reconcile': '舰长核对', '/api/anchor/roommap': '房间映射',
            '/api/admin/services': '服务检测', '/api/stats/visitors': '访客统计',
            '/api/stats/visitor-detail': '访客明细', '/api/stats/live-trend': '同接趋势',
            '/api/__guard': '健康检查'
          };
          label = NAMES[pth] || API_LABELS_EXTRA[pth] || ('其他接口 ' + pth.replace('/api/', ''));
        } else if (pth.startsWith('/admin')) label = '管理后台';
        else label = pth;

        cur.pages[label] = (cur.pages[label] || 0) + 1;
      }
    }

    // 排除「自己人和测试」的 IP，只留真实访客
    // 规则：内网/本机/回环 + 管理后台访问过的 + 环境变量 ADMIN_IPS 里列的
    // isSelf 已在模块级定义（见 adminSelfIps），这里直接复用
    const rows = Object.values(ipMap).filter(r => !isSelfIp(r.ip)).sort((a, b) => b.hits - a.hits).map(r => ({
      ip: r.ip, hits: r.hits, first: r.first, last: r.last,
      pages: Object.keys(r.pages).map(k => ({ name: k, n: r.pages[k] })).sort((a, b) => b.n - a.n),
      anchors: Object.keys(r.anchors).map(k => ({ name: k, n: r.anchors[k] })).sort((a, b) => b.n - a.n).slice(0, 10),
      days: r.days
    }));

    // 分页（管理页用）
    const page = Math.max(1, Number(q.get('page')) || 1);
    const size = Math.min(200, Math.max(10, Number(q.get('size')) || 30));
    const total = rows.length;
    const pageRows = rows.slice((page - 1) * size, page * size);
    return { days, rows: pageRows, total, page, size, pages: Math.max(1, Math.ceil(total / size)) };
  },

  // 访客统计（读访问日志汇总）
  '/api/stats/visitors': (q) => {
    const days = Number(q.get('days')) || 1;
    const out = { days: [], total: 0, uniq_ips: 0, by_path: [], by_ip: [], crawlers: 0 };
    const ipSet = new Set();
    const pathCnt = {};
    const ipCnt = {};
    const dayCnt = {};
    const uaCrawler = /bot|spider|crawl|slurp|baidu|google|bing|yandex|curl|wget|python|scrapy/i;

    for (let i = 0; i < days; i++) {
      const d = new Date(Date.now() - i * 86400000);
      const fn = 'access-' + d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0') + '.log';
      const fp = path.join(LOG_DIR, fn);
      let txt = '';
      try { txt = fs.readFileSync(fp, 'utf8'); } catch (e) { continue; }

      const lines = txt.split('\n').filter(Boolean);
      const dayKey = fn.slice(7, 17);
      let dayHits = 0;          // 只算「外人」的请求数
      dayCnt[dayKey] = 0;

      for (const l of lines) {
        const parts = l.split(' ');
        if (parts.length < 5) continue;
        const ip = parts[2];
        const pth = parts[4];
        if (pth.split('?')[0].startsWith('/admin')) continue;   // 后台请求不算访客
        if (pth.split('?')[0].startsWith('/avatar/')) continue;  // 头像图片请求不算访客
        if (isSelfIp(ip)) continue;                              // 自己人的也不算了
        dayHits++;
        ipSet.add(ip);
        ipCnt[ip] = (ipCnt[ip] || 0) + 1;
        const _p0 = pth.split('?')[0];
        pathCnt[_p0] = (pathCnt[_p0] || 0) + 1;
      }
      dayCnt[dayKey] = dayHits;
      out.total += dayHits;
    }

    out.uniq_ips = ipSet.size;   // ipSet 里只有外人（上面已过滤）
    out.days = Object.keys(dayCnt).sort().map(k => ({ date: k, hits: dayCnt[k] }));
    out.by_path = Object.keys(pathCnt).map(k => ({ path: pathLabelCn(k), raw: k.split('?')[0], n: pathCnt[k] })).sort((a, b) => b.n - a.n).slice(0, 20);
    out.by_ip = Object.keys(ipCnt).map(k => ({ ip: k, n: ipCnt[k] })).sort((a, b) => b.n - a.n).slice(0, 30);
    return out;
  },

  // 提交意见（POST /api/feedback）
  '/api/feedback': (q, body) => {
    fbEnsureDir();
    const txt = String((body && body.text) || q.get('text') || '').trim();
    const want = String((body && body.want) || q.get('want') || '').trim().slice(0, 120);
    if (!txt && !want) return { error: '请写点意见，或填一个想录制的主播' };
    if (txt.length > FB_MAX_LEN) return { error: '最多 ' + FB_MAX_LEN + ' 字，当前 ' + txt.length + ' 字' };

    const fp = fbFile();
    // 总条数限制
    let count = 0;
    try {
      const all = fs.readFileSync(fp, 'utf8').split('\n').filter(Boolean);
      count = all.length;
    } catch (e) {}
    if (count >= FB_MAX_ITEMS) return { error: '本月意见已满 ' + FB_MAX_ITEMS + ' 条，感谢参与' };

    fbRotateIfNeeded(fp);

    const _now = new Date();
    const _p2 = (x) => String(x).padStart(2, '0');
    const _ts = _now.getFullYear() + '-' + _p2(_now.getMonth() + 1) + '-' + _p2(_now.getDate())
      + ' ' + _p2(_now.getHours()) + ':' + _p2(_now.getMinutes()) + ':' + _p2(_now.getSeconds());
    const rec = {
      t: Date.now(),
      ts: _ts,
      text: txt,
      want: want,
      page: String((body && body.page) || q.get('page') || '').slice(0, 60),
      ip: String((body && body.ip) || '').slice(0, 40)
    };
    try {
      fs.appendFileSync(fp, JSON.stringify(rec) + '\n', 'utf8');
    } catch (e) { return { error: '保存失败：' + e.message }; }

    return { ok: true, count: count + 1, max: FB_MAX_ITEMS, maxLen: FB_MAX_LEN };
  },

  // 读取意见（仅本机）
  '/api/feedback/list': () => {
    try {
      const files = fs.readdirSync(FB_DIR).filter(f => f.startsWith('feedback-')).sort();
      const out = [];
      for (const f of files) {
        const lines = fs.readFileSync(path.join(FB_DIR, f), 'utf8').split('\n').filter(Boolean);
        for (const l of lines) { try { out.push(JSON.parse(l)); } catch (e) {} }
      }
      out.sort((a, b) => b.t - a.t);
      return { total: out.length, rows: out.slice(0, 200) };
    } catch (e) { return { total: 0, rows: [] }; }
  },

  // 主播列表 + 实时状态
  // 有直播数据的年份（供时间筛选下拉）
  // 粉丝团抓取状态
  '/api/fanmedal/status': () => {
    const rows = db.prepare(`
      SELECT s.target_uid, c.uname, s.total, s.fetched, s.started_at, s.finished_at, s.status
      FROM fan_medal_sync s LEFT JOIN channel c ON c.uid=s.target_uid
      ORDER BY s.finished_at DESC`).all();
    const lastRun = st.getMeta.get('fanmedal_last_run');
    const totalRows = db.prepare('SELECT COUNT(*) n FROM fan_medal_member').get().n;
    return { rows, lastRun: lastRun ? Number(lastRun.v) : 0, totalRows };
  },

  // 采集时间等元信息
  '/api/meta': () => {
    const out = {};
    try {
      for (const k of ['fans_collected_at', 'fans_collected_count', 'fans_collected_secs']) {
        const r = st.getMeta.get(k);
        if (r) out[k] = r.v;
      }
    } catch (e) {}
    return out;
  },

  '/api/years': () => {
    const rows = db.prepare(`SELECT DISTINCT CAST(strftime('%Y', start_ms/1000, 'unixepoch', 'localtime') AS INTEGER) AS y
      FROM live_session ORDER BY y DESC`).all();
    return rows.map(r => r.y);
  },

  '/api/channels': () => db.prepare(`
    SELECT c.*,
      -- 【2026-12-13 二次修】fans_count 改成取「实时快照」，与 /api/fans/monitor 对齐。
      --   上一版取 fans_daily（每天 06:10 采集一次的当天基准值），导致主播列表显示 2,219,878、
      --   粉丝监控显示 2,220,420，同一主播两个页面差 542（差的是当天 06:10 之后的增长）。
      --   现在改为：显示用 fans_snapshot 最新值（每 30 分钟一采），
      --   排序仍用 channel.fans_count（见下方 ORDER BY），保证名次不会实时跳动。
      --   注意别名必须写在 c.* 之后，这样它会覆盖前面 c.fans_count。
      COALESCE((SELECT fs.fans FROM fans_snapshot fs
                 WHERE fs.uid=c.uid AND COALESCE(fs.fans,0)>0
                 ORDER BY fs.ts_ms DESC LIMIT 1),
               (SELECT fd.fans_count FROM fans_daily fd
                 WHERE fd.uid=c.uid AND COALESCE(fd.fans_count,0)>0
                 ORDER BY fd.date DESC LIMIT 1),
               c.fans_count, 0) AS fans_count,
      -- 【2026-12-10 修】online 列存的是「人气值」（批量接口 info.online），
      -- 真同接在 online_count（WS 实时上报）。概览页原来读错列，
      -- 导致小主播偶尔显示十几万（人气值 61 万这种）。
      (SELECT online_count FROM snapshot s WHERE s.uid=c.uid AND online_count>0 ORDER BY ts_ms DESC LIMIT 1) AS online,
      (SELECT title FROM snapshot s WHERE s.uid=c.uid ORDER BY ts_ms DESC LIMIT 1) AS live_title,
      -- 场次数：排除 off- 下播容器 + 假场次（容器不是一个「场次」）
      (SELECT COUNT(*) FROM live_session l
        WHERE l.uid=c.uid AND l.start_ms>=${CUTOVER_MS}
          AND l.session_id NOT LIKE 'off-%'
          AND NOT (l.danmaku_count=0 AND l.interaction_count=0)) AS session_count,
      -- 弹幕：off- 容器的弹幕数是 0（不计），只统计正常场次
      (SELECT SUM(danmaku_count) FROM live_session l
        WHERE l.uid=c.uid AND l.start_ms>=${CUTOVER_MS} AND l.session_id NOT LIKE 'off-%'
          AND NOT (l.danmaku_count=0 AND l.interaction_count=0)) AS total_danmaku,
      -- 收入：off- 的下播流水也算（是真实收到的钱）
      (SELECT SUM(COALESCE(st.total_income, l.total_income, 0)) FROM live_session l
        LEFT JOIN session_map m ON m.session_id=l.session_id
        LEFT JOIN dm_session_stat st ON st.skey=m.skey
        WHERE l.uid=c.uid AND l.start_ms>=${CUTOVER_MS}
          AND NOT (COALESCE(l.danmaku_count,0)=0 AND COALESCE(l.interaction_count,0)=0 AND COALESCE(l.total_income,0)=0)) AS total_income,
      CASE WHEN EXISTS(SELECT 1 FROM live_session l WHERE l.uid=c.uid AND l.status='live') THEN 1 ELSE 0 END AS recording
    FROM channel c WHERE COALESCE(c.hidden,0)=0
    ORDER BY
      -- [开源] 分组排序取 config.json 的 groupOrder（可选；不填则非空组同级）
      CASE COALESCE(NULLIF(c.group_name,''),'')
        ${_groupOrderSql()}WHEN '' THEN 999
        ELSE 100
      END ASC,
      -- 组内按粉丝数降序。用 channel.fans_count（每日基准值）而不是实时值，
      -- 保证名次稳定不跳动；显示字段则是实时值（见上方 SELECT 的 fans_count 别名）。
      COALESCE(c.fans_count,0) DESC,
      c.uid ASC`).all(),

  // 正在直播
  '/api/living': () => db.prepare(`
    SELECT c.uid, c.uname, c.room_id, c.face_url, l.session_id, l.start_ms,
      l.danmaku_count, l.interaction_count, l.total_income, l.pay_user_count,
      (SELECT online_count FROM snapshot s WHERE s.uid=c.uid AND online_count>0 ORDER BY ts_ms DESC LIMIT 1) AS online,
      (SELECT title FROM snapshot s WHERE s.uid=c.uid ORDER BY ts_ms DESC LIMIT 1) AS title
    FROM live_session l JOIN channel c ON c.uid=l.uid
    WHERE l.status='live' ORDER BY l.start_ms DESC`).all(),

  // 单场详情
  '/api/session': (q) => {
    const id = q.get('id');
    const s = db.prepare(`SELECT * FROM live_session WHERE session_id=?`).get(id);
    if (!s) return null;
    // v2 没有 danmaku 明细表，类型分布从紧凑块里解，Top 用户从单场统计里取
    s.by_type = [];
    s.top_users = [];
    try {
      const sm = db.prepare('SELECT skey FROM session_map WHERE session_id=?').get(id);
      if (sm) {
        const cnt = {};
        const zlib = require('zlib');
        const { decodeEvents } = require('../lib/codec-decode');
        for (const b of db.prepare('SELECT payload FROM dm_blob WHERE skey=? ORDER BY seq_from').all(sm.skey)) {
          let evs;
          try { evs = decodeEvents(JSON.parse(zlib.gunzipSync(b.payload))); } catch (e) { continue; }
          for (const e of evs) {
            // decodeEvent 返回的 type 已经是库内类型（1弹幕 2礼物 3舰长 4SC 5进房 6点赞）
            cnt[e.type] = (cnt[e.type] || 0) + 1;
          }
        }
        s.by_type = Object.keys(cnt).map(k => ({ type: Number(k), n: cnt[k] })).sort((a, b) => b.n - a.n);
        // Top 用户优先用单场统计里的发言排行
        const st = db.prepare('SELECT top_speakers, top_payers FROM dm_session_stat WHERE skey=?').get(sm.skey);
        if (st && st.top_speakers) {
          let arr = [];
          try { arr = JSON.parse(st.top_speakers); } catch (e) {}
          if (Array.isArray(arr)) {
            s.top_users = arr.slice(0, 10).map(x => {
              const uid = Array.isArray(x) ? x[0] : (x.uid || 0);
              const n = Array.isArray(x) ? x[1] : (x.n || 0);
              const u = db.prepare('SELECT uname FROM user WHERE uid=?').get(uid);
              return { uid, uname: u ? u.uname : '', n };
            });
          }
        }
      }
    } catch (e) { /* 保底：返回空数组，不让接口 500 */ }
    return s;
  },

  // 【2026-12-13 已删除 5 个 v1 死接口】这里原本是：
  //   /api/danmaku（弹幕列表）、/api/session/sc（SC 回放）——
  //   以及下面的 /api/session/replay、/api/user/session、/api/user/danmaku。
  //
  // 为什么是死代码：这 5 个实现在文件末尾第 ~5020 行被
  //   "/api/danmaku": (q) => compat.stream(db, q),  等 v2 实现覆盖，
  // 后加的路由覆盖先加的，所以上面这些**永远不会执行**。
  //
  // 为什么必须删：它们查的是 danmaku 表 —— 那张表在 v2 里根本不存在。
  // 留着只会让人误以为「这里有实现」，改了也不生效（典型的空接口坑）。
  //
  // 完整记录：docs/V1缺陷清理清单.md；原文件在 backups_manual/server.js.before-v1clean-*。

  // ===== 舰队快照 =====
  // 分级数据只在「下播时」和「每天00:30」采，其余整点只采总数
  // 只展示数量，不做金额估算（估算不准且无意义）
  '/api/guard/reconcile': (q) => {
    const rg = parseRange(q, 30);
    const days = Math.round((rg.to - rg.from) / 86400000);
    const since = rg.from;

    const chans = db.prepare('SELECT uid, uname, room_id FROM channel WHERE COALESCE(hidden,0)=0').all();
    const rows = [];
    for (const ch of chans) {
      // 总数取最新一条；分级取最近一条「有分级」的（周期采集写0会覆盖）
      const latest = db.prepare(
        'SELECT ts_ms, total FROM guard_snapshot WHERE uid=? AND ts_ms>=? ORDER BY ts_ms DESC LIMIT 1'
      ).get(ch.uid, since);
      const withLv = db.prepare(
        'SELECT ts_ms, g1, g2, g3 FROM guard_snapshot WHERE uid=? AND ts_ms>=? AND g1>=0 AND g2>=0 AND g3>=0 AND (g1+g2+g3)>0 ORDER BY ts_ms DESC LIMIT 1'
      ).get(ch.uid, since);
      if (!latest && !withLv) continue;
      rows.push({
        uid: ch.uid, uname: ch.uname, room_id: ch.room_id,
        total: latest ? (latest.total || 0) : 0,
        g1: withLv ? (withLv.g1 || 0) : 0,
        g2: withLv ? (withLv.g2 || 0) : 0,
        g3: withLv ? (withLv.g3 || 0) : 0,
        has_levels: !!withLv,
        ts_ms: latest ? latest.ts_ms : (withLv ? withLv.ts_ms : 0)
      });
    }
    rows.sort((x, y) => y.total - x.total);
    return { days, rows };
  },

  // ===== 粉丝重合度（外部接口 + 24 小时缓存）=====
  // 数据新鲜度：各数据源最后更新时间（给页面显示真实数据时间）
  '/api/freshness': () => {
    const out = {};
    const get = (k) => { try { const r = st.getMeta.get(k); return r ? r.v : null; } catch (e) { return null; } };
    const maxOf = (sql) => { try { const r = db.prepare(sql).get(); return r ? r.t : null; } catch (e) { return null; } };

    // 采集标记
    out.overlap_date   = get('overlap_ext_ok_date');     // 重合度（每天 03:00）
    out.fanmedal_run   = get('fanmedal_last_run');       // 粉丝团成员（每天 02:00）
    out.fans_run       = get('fans_monitor_at');         // 粉丝数（每 30 分钟）
    out.fans_collected = get('fans_collected_at');
    out.overlap_computed = get('overlap_computed_at');

    // 表内最新时间
    out.snapshot_ms = maxOf('SELECT MAX(ts_ms) t FROM snapshot');            // 实时快照
    out.session_ms  = maxOf('SELECT MAX(start_ms) t FROM live_session');     // 最新场次
    // 【2026-12-10】v1 的 danmaku 表在 v2 里是空的，改读热区
    out.danmaku_ms  = maxOf('SELECT MAX(ts_ms) t FROM dm_hot')              // 最新弹幕（热区）
                   || maxOf('SELECT MAX(l.start_ms) t FROM live_session l WHERE l.session_id NOT LIKE \'off-%\'');
    out.blindbox_ms = maxOf('SELECT MAX(ts_ms) t FROM blind_box');           // 盲盒
    out.ext_sc_ms   = maxOf('SELECT MAX(send_ts_ms) t FROM ext_sc');         // 外部 SC

    // 日期型
    out.fans_day = maxOf('SELECT MAX(date) t FROM fans_daily');              // 日粉丝
    out.pay_day  = maxOf('SELECT MAX(day) t FROM pay_daily_stat');           // 付费日报
    out.ext_start = maxOf('SELECT MAX(start_time) t FROM ext_session');      // 外部数据源场次
    out.ext_month = maxOf('SELECT MAX(month) t FROM external_stats');        // 外部数据源月表
    return out;
  },

  '/api/fans/overlap': async (q) => {
    const a = Number(q.get('a'));
    const b = Number(q.get('b'));
    const auid = Number(q.get('auid')) || 0;
    const buid = Number(q.get('buid')) || 0;
    // 支持两种传参：room_id 对（a/b）或 主播 uid 对（auid/buid）
    if (!(a && b) && !(auid && buid)) return { error: 'need a&b (room_id) or auid&buid (主播uid)' };
    if ((a && b && a === b) || (auid && buid && auid === buid)) return { error: 'same' };

    // ===== 第一优先：读本地预计算缓存（抓完粉丝团就算好，查询零开销）=====
    try {
      const uidA = Number(q.get('auid')) || 0;   // 主播 uid（可选，优先用这个）
      const uidB = Number(q.get('buid')) || 0;
      if (uidA && uidB) {
        const K = uidA < uidB ? [uidA, uidB] : [uidB, uidA];
        const row = db.prepare('SELECT * FROM overlap_cache_local WHERE a_uid=? AND b_uid=?').get(K[0], K[1]);
        if (row) {
          const flip = (K[0] !== uidA);
          const pick = (x, y) => flip ? y : x;
          const ca = db.prepare('SELECT uname FROM channel WHERE uid=?').get(uidA);
          const cb = db.prepare('SELECT uname FROM channel WHERE uid=?').get(uidB);
          return {
            a_uid: uidA, b_uid: uidB,
            a_name: ca ? ca.uname : '', b_name: cb ? cb.uname : '',
            a_total: pick(row.a_total, row.b_total),
            b_total: pick(row.b_total, row.a_total),
            intersection: row.intersection,
            shared_guard: row.shared_guard,
            a_in_b_percent: pick(row.a_in_b, row.b_in_a),
            b_in_a_percent: pick(row.b_in_a, row.a_in_b),
            a_levels: JSON.parse(pick(row.a_levels, row.b_levels) || '[]'),
            b_levels: JSON.parse(pick(row.b_levels, row.a_levels) || '[]'),
            a_guard: JSON.parse(pick(row.a_guard, row.b_guard) || '[]'),
            b_guard: JSON.parse(pick(row.b_guard, row.a_guard) || '[]'),
            computed_at: row.computed_at,
            source: 'local_computed'
          };
        }
      }
    } catch (e) {}

    // ===== 优先读本地每日快照（每天 03:00 抓一次外部数据源全量）=====
    // 好处：查询不再消耗外站请求，无限次查也不会有风控风险
    try {
      const KEY = a < b ? [a, b] : [b, a];
      const row = db.prepare(`SELECT * FROM fans_overlap_daily
        WHERE a_room=? AND b_room=? ORDER BY snapshot_date DESC, fetched_at DESC LIMIT 1`)
        .get(KEY[0], KEY[1]);
      if (row) {
        const flipped = (KEY[0] !== a);   // 请求的 a 是本地的大 id
        const pick = (x, y) => flipped ? y : x;
        return {
          a_room: a, b_room: b,
          a_total: pick(row.a_total, row.b_total),
          b_total: pick(row.b_total, row.a_total),
          intersection: row.intersection,
          shared_guard: row.shared_guard,
          a_in_b_percent: pick(row.a_in_b, row.b_in_a),
          b_in_a_percent: pick(row.b_in_a, row.a_in_b),
          a_levels: JSON.parse(pick(row.a_levels, row.b_levels) || '[]'),
          b_levels: JSON.parse(pick(row.b_levels, row.a_levels) || '[]'),
          a_guard: JSON.parse(pick(row.a_guard, row.b_guard) || '[]'),
          b_guard: JSON.parse(pick(row.b_guard, row.a_guard) || '[]'),
          snapshot_date: row.snapshot_date,
          fetched_ms: row.fetched_at,
          source: 'local_snapshot'
        };
      }
    } catch (e) {}

    // 外部数据源接口已完全关闭（2026-12-07）
    // 理由：本地抓取的 B站 官方数据更准确（实测梨安不迷路：B站 1007 vs 外部数据源 1185）
    // 本地快照没有的组合，直接返回空，不再请求外部
    return { error: '该组合暂无数据（本地快照尚未覆盖）', a_room: a, b_room: b };
  },

  // SC 历史（本地 + 外部补录）
  // [2026-12-14] 统一用户搜索：一次查三张表（SC发送人 / 红包中奖者 / 盲盒发送人）
  //   实测：三表合计 2.3 万行，全表 LIKE 扫描 0.4ms/次，内存增量约 4MB，压力可忽略。
  //   限制：关键词最长 50 字，每类最多返回 50 条。
  // [2026-12-14] 用户明细：点开某个用户，看他具体的记录
  //   type: sc | rp | box
  // [2026-12-14] 昵称 → UID 反查（用于弹幕搜索页支持昵称输入）
  //   数据源 user 表（71.8 万行），实测模糊搜 4~28ms。
  // [2026-12-14] 昵称 → 用户候选列表（先选人再查明细，避免一次返回大量数据）
  //   数据源：user 表（71.8 万行）+ 三张业务表的有记录用户去重
  '/api/user/pick': (q) => {
    const kw = String(q.get('q') || '').trim().slice(0, 50);
    if (!kw) return { q: '', rows: [] };
    const like = '%' + kw + '%';
    const LIM = 60;
    let rows = [];
    try {
      // 用 UNION 合并：在 user 表里出现的 + 三张业务表里有记录的
      // [2026-12-14 修] 原来用 ?1 编号占位符，但 node:sqlite 的 all() 只绑一个参数会失败
      //   改成四个 ? 依次传参
      rows = db.prepare(
        'SELECT uid, uname, MAX(t) AS last_t, SUM(c) AS cnt FROM (' +
        '  SELECT uid, uname, last_seen_ms AS t, 0 AS c FROM user WHERE uname LIKE ? ' +
        '  UNION ALL SELECT uid, uname, MAX(ts_ms) AS t, COUNT(*) AS c FROM sc_index WHERE uname LIKE ? GROUP BY uid ' +
        '  UNION ALL SELECT uid, uname, MAX(win_ts) AS t, COUNT(*) AS c FROM dm_rp_winner WHERE uname LIKE ? GROUP BY uid ' +
        '  UNION ALL SELECT uid, uname, MAX(ts_ms) AS t, COUNT(*) AS c FROM blind_box WHERE uname LIKE ? GROUP BY uid ' +
        ') GROUP BY uid, uname ORDER BY cnt DESC, last_t DESC LIMIT ' + LIM
      ).all(like, like, like, like);
    } catch (e) { console.error('[user/pick]', e.message); }
    return { q: kw, rows: rows };
  },

  '/api/user/find': (q) => {
    const kw = String(q.get('q') || '').trim().slice(0, 50);
    if (!kw) return { q: '', rows: [] };
    let rows = [];
    try {
      // 纯数字直接当 uid 查
      if (/^\d+$/.test(kw)) {
        rows = db.prepare('SELECT uid, uname, last_seen_ms FROM user WHERE uid=? LIMIT 5').all(Number(kw));
        if (!rows.length) rows = [{ uid: Number(kw), uname: '', last_seen_ms: 0 }];
      } else {
        rows = db.prepare(
          'SELECT uid, uname, last_seen_ms FROM user WHERE uname LIKE ? ' +
          'ORDER BY last_seen_ms DESC LIMIT 50'
        ).all('%' + kw + '%');
      }
    } catch (e) { console.error('[user/find]', e.message); }
    return { q: kw, rows: rows };
  },

  '/api/user/detail': (q) => {
    const uid = Number(q.get('uid')) || 0;
    const name = String(q.get('name') || '');
    const type = String(q.get('type') || 'sc');
    if (!uid && !name) return { rows: [] };
    const LIM = 200;

    let rows = [];
    try {
      if (type === 'sc') {
        rows = db.prepare(
          'SELECT ts_ms AS t, price, message, anchor_uid ' +
          'FROM sc_index WHERE ' + (uid ? 'uid=?' : 'uname=?') +
          ' ORDER BY ts_ms DESC LIMIT ' + LIM
        ).all(uid || name);
      } else if (type === 'rp') {
        // [2026-12-14 修] 三类红包的「获得内容」规则不同：
        //   battery：amount 是金瓜子，÷100 得电池
        //   gift   ：gift_name 就是具体物品（棒棒糖/小花花/人气票…），每人可能不同
        //   guard  ：gift_name 是「0.1折上舰」这类舰长优惠
        rows = db.prepare(
          'SELECT w.win_ts AS t, w.gift_name, w.amount, w.gift_coin, w.gift_id, ' +
          '  r.kind, r.price AS lot_price, r.anchor_name ' +
          'FROM dm_rp_winner w LEFT JOIN dm_redpacket r ON r.lot_id = w.lot_id ' +
          'WHERE w.' + (uid ? 'uid=?' : 'uname=?') +
          ' ORDER BY w.win_ts DESC LIMIT ' + LIM
        ).all(uid || name);

        const KIND_NAME = { battery: '电池红包', gift: '礼物红包', guard: '上舰红包' };
        rows = rows.map(function (r) {
          var kind = r.kind || '';
          var got = '';
          if (kind === 'battery') {
            got = Math.round((r.amount || 0) / 100) + ' 电池';
          } else if (kind === 'guard') {
            got = r.gift_name || '舰长优惠';
          } else {
            // 礼物红包：直接显示获得的物品名
            got = r.gift_name || '礼物';
          }
          // 礼物红包额外标出金瓜子价值（如果有）
          var coin = Number(r.gift_coin) || 0;
          return {
            t: r.t,
            kind: kind,
            kind_name: KIND_NAME[kind] || kind || '-',
            lot_price: r.lot_price || 0,
            got: got,
            coin: coin,
            anchor_name: r.anchor_name
          };
        });
      } else if (type === 'box') {
        rows = db.prepare(
          'SELECT ts_ms AS t, box_name, box_price, cost_yuan, ' +
          '  revealed_gift, revealed_coin, revealed_yuan, profit_yuan, box_num ' +
          'FROM blind_box WHERE ' + (uid ? 'uid=?' : 'uname=?') +
          ' ORDER BY ts_ms DESC LIMIT ' + LIM
        ).all(uid || name);
      }
    } catch (e) { console.error('[user/detail]', e.message); }

    // SC 补上主播名
    if (type === 'sc' && rows.length) {
      try {
        const umap = {};
        db.prepare('SELECT uid, uname FROM channel').all().forEach(function (c) { umap[c.uid] = c.uname; });
        rows = rows.map(function (r) {
          return Object.assign({}, r, { anchor_name: umap[r.anchor_uid] || ('UID ' + r.anchor_uid) });
        });
      } catch (e) {}
    }

    return { uid: uid, name: name, type: type, rows: rows };
  },

  '/api/user/search': (q) => {
    const kw = String(q.get('q') || '').trim().slice(0, 50);
    const by = String(q.get('by') || 'nick');   // nick = 昵称模糊 / uid = UID 精确
    if (!kw) return { q: '', empty: true, sc: [], rp: [], box: [] };
    const isUid = (by === 'uid' && /^\d+$/.test(kw));
    const like = isUid ? null : ('%' + kw + '%');
    const uidVal = isUid ? Number(kw) : 0;
    const LIM = 50;

    // [2026-12-14] UID 模式下用 uid 精确匹配，昵称模式用 uname LIKE
    const W = function (col) { return isUid ? ('uid=' + uidVal) : (col + ' LIKE ?'); };
    const A = function () { return isUid ? [] : [like]; };

    let sc = [], rp = [], box = [];
    try {
      sc = db.prepare(
        'SELECT uid, uname, COUNT(*) AS cnt, SUM(price) AS amt, MAX(ts_ms) AS last_ts ' +
        'FROM sc_index WHERE ' + W('uname') + ' GROUP BY uid, uname ' +
        'ORDER BY cnt DESC LIMIT ' + LIM
      ).all(...A());
    } catch (e) {}
    // [2026-12-14 修] 电池红包的 amount 存的是「金瓜子」，不是电池数。
    //   实测：面额 20 电池 × 10 份 = amount 合计 2000 → 2000/100 = 20 ✓
    //   所以电池数 = amount / 100。之前直接显示 amount，放大了 100 倍。
    try {
      rp = db.prepare(
        'SELECT uid, uname, COUNT(*) AS cnt, ' +
        '  SUM(CASE WHEN gift_name = ? THEN amount / 100.0 ELSE 0 END) AS battery, ' +
        '  SUM(CASE WHEN gift_name <> ? THEN 1 ELSE 0 END) AS gift_cnt, ' +
        '  MAX(win_ts) AS last_ts ' +
        'FROM dm_rp_winner WHERE ' + W('uname') + ' GROUP BY uid, uname ' +
        'ORDER BY cnt DESC LIMIT ' + LIM
      ).all('电池红包', '电池红包', ...A());
    } catch (e) {}
    try {
      box = db.prepare(
        'SELECT uid, uname, COUNT(*) AS cnt, SUM(cost_yuan) AS cost, SUM(profit_yuan) AS profit ' +
        'FROM blind_box WHERE ' + W('uname') + ' GROUP BY uid, uname ' +
        'ORDER BY cnt DESC LIMIT ' + LIM
      ).all(...A());
    } catch (e) {}

    return { q: kw, empty: false, sc: sc, rp: rp, box: box };
  },

  '/api/sc/history': (q) => {
    const uid = Number(q.get('uid')) || 0;
    // 【2026-12-11】加分页：原来一次返回全部（135KB / 900ms），
    // 现在默认 200 条，配合 total/hasMore 让前端按需加载。
    // 【2026-12-11】默认一页 50 条（前端分页控件配合）
    const SC_LIMIT = Math.min(2000, Math.max(10, Number(q.get('limit')) || 50));
    const SC_OFFSET = Math.max(0, Number(q.get('offset')) || 0);
    const rg = parseRange(q, 30);
    const days = Math.round((rg.to - rg.from) / 86400000);
    const since = rg.from;

    const ch = uid ? db.prepare('SELECT room_id, uname FROM channel WHERE uid=?').get(uid) : null;
    const cfgCh = CONFIG_CACHE[uid] || null;
    const roomId = ch ? Number(ch.room_id) : (cfgCh ? Number(cfgCh.room_id) : 0);
    const displayName = (ch && ch.uname) || (cfgCh && cfgCh.uname) || '';

    // 本站记录：v2 没有 danmaku 表，从紧凑块 + 热区解码取 type=4
    let local = [];
    if (true) {   // [2026-12-14] uid=0 也查（全部主播视角）
      // 优先读 sc_index 索引表（快 20 倍）；没有索引就退回解压块
      try {
        // [2026-12-14] uid=0 = 全部主播，不加 anchor_uid 条件
        const _w = uid ? ' WHERE anchor_uid=? AND ts_ms>=? AND ts_ms<?' : ' WHERE ts_ms>=? AND ts_ms<?';
        const _args = uid ? [uid, since, rg.to] : [since, rg.to];
        const cnt = db.prepare('SELECT COUNT(*) n FROM sc_index' + _w).get(..._args);
        if (cnt && cnt.n > 0) {
          const rows2 = db.prepare(
            'SELECT ts_ms, uid, uname, price, message FROM sc_index' + _w + ' ORDER BY ts_ms DESC LIMIT 2000'
          ).all(..._args);
          for (const r2 of rows2) {
            local.push({ ts_ms: r2.ts_ms, uid: r2.uid, uname: r2.uname || ('UID ' + r2.uid),
              price: r2.price, message: r2.message || '', source: 'local', duration: 0 });
          }
        }
      } catch (e2) { console.log('[sc/history] 索引读取失败:', e2.message); }
      // 索引表没有覆盖到的场次，才走解码
      try {
        const { loadEvents } = require('./lib/sessiondetail');
        // 只扫区间内、该主播的场次，最多 50 场（防止一次扫太多块）
        // 【2026-12-11 修】原来这里无条件解码 12 场，即使 sc_index 已经覆盖了这些场次。
        // 实测 uid=某 uid 的 SC 历史要 1.1 秒，几乎全花在重复解码上。
        // 现在先查 sc_index 已覆盖的场次，只解码没覆盖的。
        const coveredSids = new Set(
          db.prepare('SELECT DISTINCT session_id FROM sc_index' +
            ' WHERE anchor_uid=? AND ts_ms>=? AND ts_ms<?')
            .all(uid, since, rg.to)
            .map(function (x) { return x.session_id; })
        );
        const ses = db.prepare(
          "SELECT session_id FROM live_session WHERE uid=? AND status<>'offline'" +
          " AND session_id NOT LIKE 'off-%' AND start_ms < ? AND (end_ms IS NULL OR end_ms > ?)" +
          " ORDER BY start_ms DESC LIMIT 12"
        ).all(uid, rg.to, since).filter(function (se) { return !coveredSids.has(se.session_id); });
        // user 表 48.9 万行，单条查询也要走索引；这里用全局 LRU 缓存
        const nameStmt = db.prepare('SELECT uname FROM user WHERE uid=?');
        const nameCache = _unameCache;
        for (const se of ses) {
          // 只解 type=4（SC），不构造全量事件数组 —— 内存从 +62MB 降到 +5MB
          for (const e of loadEvents(db, se.session_id, 0, 4)) {
            if (!e.ts || e.ts < since || e.ts >= rg.to) continue;
            let nm = e.uname;
            if (!nm && e.uid) {
              nm = unameOf(e.uid);
            }
            local.push({
              ts_ms: e.ts, uid: e.uid, uname: nm || ('UID ' + e.uid),
              price: Number(e.price) || 0, message: e.text || '',
              source: 'local', duration: 0, session_id: se.session_id
            });
          }
        }
        local.sort((a, b) => b.ts_ms - a.ts_ms);
      } catch (err) { console.log('[sc/history] 本地解码失败:', err.message); }

      // 【2026-12-10 修】sc_index 和解码是两条独立路径，同一场会被读到两次。
      // 原来只对 ext 去重，没对 local 内部去重 → SC 历史里出现两条一模一样的记录。
      {
        const seen = new Set();
        const uniq = [];
        for (const r of local) {
          const k = r.uid + '|' + r.ts_ms + '|' + Math.round((r.price || 0) * 100) + '|' + (r.message || '').slice(0, 60);
          if (seen.has(k)) continue;
          seen.add(k); uniq.push(r);
        }
        local = uniq;
      }
    }

    // 外部补录（下播期间漏掉的）
    let ext = [];
    if (roomId) {
      ext = db.prepare(`SELECT send_ts_ms AS ts_ms, uid, uname, price, message
        FROM ext_sc WHERE room_id = ? AND send_ts_ms >= ? AND send_ts_ms < ?
        ORDER BY send_ts_ms DESC`).all(roomId, since, rg.to);
      ext = ext.map(r => ({ ...r, source: 'ext', duration: 0 }));
    }

    // 合并去重：同 uid 且时间差 < 90 秒，视为同一条
    const merged = [];
    for (const r of local) merged.push(r);
    for (const e of ext) {
      const dup = local.some(l => l.uid === e.uid && Math.abs(l.ts_ms - e.ts_ms) < 90000);
      if (!dup) merged.push(e);
    }
    merged.sort((a, b) => b.ts_ms - a.ts_ms);

    const sum = k => merged.reduce((s, r) => s + (Number(r[k]) || 0), 0);
    // 【2026-12-11】分页：amount 仍按全量算（总额要看全部），rows 只返回当前页
    const scTotal = merged.length;
    const scPage = merged.slice(SC_OFFSET, SC_OFFSET + SC_LIMIT);
    return {
      uid, uname: displayName, days,
      total: scTotal,
      local_count: local.length,
      ext_count: ext.length,
      amount: Math.round(sum('price') * 100) / 100,
      limit: SC_LIMIT, offset: SC_OFFSET,
      hasMore: SC_OFFSET + SC_LIMIT < scTotal,
      rows: scPage
    };
  },

  // 搜索
  '/api/search': (q) => {
    // v2 搜索：三个维度（主播 / 场次 / 用户），全部走现成索引，毫秒级
    // 弹幕全文搜索已废弃（danmaku_fts 删了），改为在场次详情页内做单场搜索
    const kw = (q.get('q') || '').trim();
    const kind = q.get('kind') || 'all';
    const limit = Math.min(Number(q.get('limit')) || 30, 200);
    if (!kw) return { q: kw, anchors: [], sessions: [], users: [], total: 0 };

    const like = '%' + kw.replace(/[%_]/g, '') + '%';
    const out = { q: kw, anchors: [], sessions: [], users: [], total: 0 };

    // 1) 主播
    if (kind === 'all' || kind === 'anchor') {
      try {
        out.anchors = db.prepare(
          'SELECT uid, uname, face_url, fans_count, group_name, is_living, room_id' +
          ' FROM channel WHERE COALESCE(hidden,0)=0 AND (uname LIKE ? OR CAST(uid AS TEXT)=?)' +
          " ORDER BY fans_count DESC LIMIT ?").all(like, kw, limit)
          .map(r => ({ ...r, sessions_total: (db.prepare(
            "SELECT COUNT(*) n FROM live_session WHERE uid=? AND session_id NOT LIKE 'off-%'").get(r.uid) || {}).n || 0 }));
      } catch (e) {}
    }

    // 2) 场次（按标题或主播名）
    if (kind === 'all' || kind === 'session') {
      try {
        out.sessions = db.prepare(
          'SELECT l.session_id, l.uid, c.uname, c.face_url, l.title, l.start_ms, l.end_ms,' +
          ' l.duration_min, l.danmaku_count, l.total_income, l.status' +
          ' FROM live_session l LEFT JOIN channel c ON c.uid=l.uid' +
          " WHERE l.session_id NOT LIKE 'off-%' AND (l.title LIKE ? OR c.uname LIKE ?)" +
          ' ORDER BY l.start_ms DESC LIMIT ?').all(like, like, limit);
      } catch (e) {}
    }

    // 3) 用户（用 dm_user_pos 倒排索引：查某人出现在哪些场次，O(1)）
    if (kind === 'all' || kind === 'user') {
      try {
        // 支持按 uid 精确查，或按 user 表里的名字查
        let uid = Number(kw) || 0;
        if (!uid) {
          const u = db.prepare('SELECT uid FROM user WHERE uname LIKE ? ORDER BY uid LIMIT 1').get(like);
          if (u) uid = u.uid;
        }
        if (uid) {
          const info = db.prepare('SELECT uid, uname, guard_level, medal_name, medal_level FROM user WHERE uid=?').get(uid) || { uid };
          // 倒排索引在 dm_user_pos（6字节/位置），按 uid 找 skey
          // dm_user_pos(uid, pos BLOB 6字节, gz, n)
          // pos = skey(3字节大端) + (seq<<3)|type，解码 skey 统计出现过的场次
          let stat = { sessions: 0, msgs: 0 };
          try {
            const rowsPos = db.prepare('SELECT pos, n FROM dm_user_pos WHERE uid=? LIMIT 50000').all(uid);
            const skeys = new Set();
            let msgs = 0;
            for (const r of rowsPos) {
              msgs += Number(r.n) || 0;
              if (r.pos && r.pos.length >= 3) {
                skeys.add((r.pos[0] << 16) | (r.pos[1] << 8) | r.pos[2]);
              }
            }
            stat.sessions = skeys.size;
            stat.msgs = msgs;
          } catch (e) {}
          // 和 v1 一样：把该用户在各场直播的发言/事件全量拉出来
          let msgs = [], sessList = [];
          try {
            const r2 = compat.userDanmaku(db, new URLSearchParams({ uid: String(uid), limit: '300' }));
            msgs = (r2 && r2.rows) || [];
            const r3 = compat.userSession(db, new URLSearchParams({ uid: String(uid) }));
            sessList = (r3 && r3.rows) || [];
          } catch (e) {}
          out.users.push({ ...info, ...stat, msgs, sessList });
        }
      } catch (e) {}
    }

    out.total = out.anchors.length + out.sessions.length + out.users.length;
    return out;
  },

  // 月度汇总（对应图1）
// 排行榜（支持时间维度：today / 7d / 30d / month / all）
  '/api/rank': (q) => {
    const by = q.get('by') || 'income';
    const dirAsc = (q.get('dir') || 'desc') === 'asc';
    // 缓存 60 秒（rank 要跑 monthBoard 聚合，贵）
    const rkCk = 'rank:' + (q.get('month') || '') + ':' + (q.get('from') || '') + ':' + (q.get('to') || '') + ':' + by + ':' + (dirAsc ? 'a' : 'd');
    const rkHit = CACHE.get(rkCk);
    if (rkHit && Date.now() - rkHit.t < 60000) return cacheGet(rkHit);

    // 查询区间：month 优先，否则 from/to
    const mq = q.get('month') || '';
    let qFrom = 0, qTo = 0;
    if (mq) {
      const [y, m] = mq.split('-').map(Number);
      qFrom = new Date(y, m - 1, 1).getTime();
      qTo = new Date(y, m, 1).getTime();
    } else {
      qFrom = Number(q.get('from')) || 0;
      qTo = Number(q.get('to')) || 0;
      if (!(qFrom > 0)) qFrom = new Date(2024, 0, 1).getTime();
      if (!(qTo > qFrom)) qTo = Date.now() + 86400000;
    }

    // 整月 → monthBoard（含外部数据源月表 / 12月混合 / 本地）
    // 其他任意区间 → monthRangeAcc（自动按天/按月选择精确或折算）
    let list;
    const wholeMonth = mq && qFrom === new Date(new Date(qFrom).getFullYear(), new Date(qFrom).getMonth(), 1).getTime();
    if (wholeMonth) {
      list = monthBoard(mq).map(r => ({
        uid: r.uid, uname: r.uname, face_url: r.face_url, fans_count: r.fans,
        is_living: 0, group_name: r.group_name,
        sessions: r.sessions, total_danmaku: r.danmaku,
        total_duration: (r.hours || 0) * 60,
        gift_income: r.gift, guard_income: r.guard, sc_income: r.sc,
        total_income: r.revenue, payers: r.payers,
        active_days: r.valid_days || r.active_days || r.sessions,
        fans_growth: null, fans_growth_date: null,
        _hourly: r.hours > 0 ? r.revenue / r.hours : 0,
        src: r.src
      }));
    } else {
      // v2：改用 overviewActive（含本地 + 外部历史），monthRangeAcc 读空的 danmaku 表会全 0
      list = overviewActive(db, qFrom, qTo).map(r => ({
        uid: r.uid, uname: r.uname, face_url: r.face_url, fans_count: r.fans_count,
        is_living: 0, group_name: r.group_name,
        sessions: r.sessions, total_danmaku: r.danmaku, total_duration: r.minutes,
        gift_income: r.gift, guard_income: r.guard, sc_income: r.sc,
        total_income: r.total || 0, payers: r.payers,
        total_duration: r.hours ? r.hours * 60 : (r.minutes || 0),
        active_days: r.active_days,
        fans_growth: null, fans_growth_date: null,
        _hourly: r.hourly || 0,
        src: r.src
      }));
    }

    // 名字归一化索引（外部数据里主播名写法可能不同：示例主播 / 示例主播）
    // 【2026-12-13】norm 在 monthBoard / localMonthRows 里是各自的局部函数，
    //   rank 这里拿不到（报 "norm is not defined"），必须自己定义一个同规则的。
    const _normRank = (t) => String(t || '').trim().toLowerCase()
      .replace(/[_\-\s]*(channel|official|offical)$/g, '')
      .replace(/[_\-\s]+$/g, '');
    const chByNormRank = new Map();
    try {
      for (const c of db.prepare('SELECT uid, uname FROM channel').all()) chByNormRank.set(_normRank(c.uname), c);
    } catch (e) {}

    // 粉丝数统一用最新值；增长按【所选时间区间】首尾差算
    const gFrom = new Date(qFrom), gTo = new Date(Math.min(qTo, Date.now()));
    const dFrom = gFrom.getFullYear() + '-' + String(gFrom.getMonth()+1).padStart(2,'0') + '-' + String(gFrom.getDate()).padStart(2,'0');
    const dTo = gTo.getFullYear() + '-' + String(gTo.getMonth()+1).padStart(2,'0') + '-' + String(gTo.getDate()).padStart(2,'0');
    for (const r of list) {
      r.fans_count = latestFans(r.uid, r.fans_count);
      try {
        // 区间末：<= dTo 的最后一条；区间初：>= dFrom 的第一条
        const a = db.prepare('SELECT fans_count, date FROM fans_daily WHERE uid=? AND date<=? ORDER BY date DESC LIMIT 1').get(r.uid, dTo);
        const b = db.prepare('SELECT fans_count, date FROM fans_daily WHERE uid=? AND date>=? ORDER BY date ASC LIMIT 1').get(r.uid, dFrom);
        if (a && b && a.date !== b.date) {
          r.fans_growth = (a.fans_count || 0) - (b.fans_count || 0);
          r.fans_growth_date = a.date;
        } else { r.fans_growth = null; }
      } catch (e) { r.fans_growth = null; }
    }

    // 【2026-12-13 新增】盲盒统计（盒数 + 观众盈亏），按切点合并外部 + 本地
    //   · 切点前（< CUTOVER_MS）：用 ext_session.blind_box_count / blind_box_profit
    //   · 切点后（>= CUTOVER_MS）：用本地 blind_box（box_num 是展开后的盒数）
    //   外部数据覆盖 2026-08 起，之前的月份就是空的（有到哪算哪）。
    //   ⚠️ blind_box.uid 是「送礼观众」，必须经 session_id → live_session.uid 归到主播。
    try {
      const bbMap = new Map();
      const bump = (uid, boxes, profit) => {
        if (!uid) return;
        const o = bbMap.get(uid) || { boxes: 0, profit: 0 };
        o.boxes += boxes || 0;
        o.profit += profit || 0;
        bbMap.set(uid, o);
      };
      // 1) 外部部分：只取切点之前（且落在查询区间内）
      const extTo = Math.min(qTo, CUTOVER_MS);
      if (extTo > qFrom) {
        const d0 = new Date(Math.max(qFrom, 0));
        const d1 = new Date(extTo);
        const fmtD = (dt) => dt.getFullYear() + '-' + String(dt.getMonth() + 1).padStart(2, '0') + '-' + String(dt.getDate()).padStart(2, '0');
        for (const b of db.prepare(
          'SELECT e.anchor_name, SUM(e.blind_box_count) boxes, SUM(e.blind_box_profit) profit' +
          ' FROM ext_session e WHERE e.blind_box_count>0 AND e.start_time>=? AND e.start_time<?' +
          ' GROUP BY e.anchor_name').all(fmtD(d0), fmtD(d1))) {
          const k = _normRank(b.anchor_name);
          const ch = chByNormRank.get(k);
          bump(ch ? ch.uid : 0, b.boxes, b.profit);
        }
      }
      // 2) 本地部分：只取切点之后
      const locFrom = Math.max(qFrom, CUTOVER_MS);
      if (qTo > locFrom) {
        for (const b of db.prepare(
          'SELECT l.uid, SUM(bb.box_num) boxes, SUM(bb.profit_yuan) profit' +
          ' FROM blind_box bb JOIN live_session l ON l.session_id = bb.session_id' +
          ' WHERE bb.ts_ms>=? AND bb.ts_ms<? GROUP BY l.uid').all(locFrom, qTo)) {
          bump(b.uid, b.boxes, b.profit);
        }
      }
      for (const r of list) {
        const b = bbMap.get(r.uid);
        r.box_count = b ? b.boxes : 0;
        r.box_profit = b ? Math.round(b.profit * 100) / 100 : 0;
      }
    } catch (e) { console.warn('[rank] 盲盒统计失败:', e.message); }

    // 排序（必须在粉丝/增长都算完之后）
    const keyOf = {
      income: r => r.total_income, hourly: r => r._hourly, danmaku: r => r.total_danmaku,
      duration: r => r.total_duration, sessions: r => r.sessions, active_days: r => r.active_days,
      payers: r => r.payers, fans: r => r.fans_count,
      growth: r => (r.fans_growth === null || r.fans_growth === undefined) ? -1e15 : r.fans_growth,
      gift: r => r.gift_income, guard: r => r.guard_income, sc: r => r.sc_income,
      // 【2026-12-13】盲盒排序
      box_count: r => r.box_count || 0, box_profit: r => r.box_profit || 0
    };
    const kf = keyOf[by] || keyOf.income;
    list.sort((a, b) => dirAsc ? (kf(a) || 0) - (kf(b) || 0) : (kf(b) || 0) - (kf(a) || 0));
    cacheSet(rkCk, { t: Date.now(), v: list });
    return list;
  },


  // ===== 图表：时间序列（给 Canvas 画图用）=====
  // metric: income | guard | sc | danmaku | sessions | fans
  // ===== 图表：主播横向对比 =====
  // ===== 图表：按月（口径与「主播总览/月度直播」一致：外部数据 + 本地）=====
  // ===== 图表：按月主播对比 =====
  // ===== 报表：统一出图数据 =====
  // type: overview(全站流水) | rank(排行榜) | summary(下播总结)
  // 【2026-12-11】红包记录
  '/api/redpacket': (q) => {
    const limit = Math.min(500, Math.max(10, Number(q.get('limit')) || 50));
    const offset = Math.max(0, Number(q.get('offset')) || 0);
    const uid = Number(q.get('uid')) || 0;
    const kind = q.get('kind') || '';
    const day = q.get('day') || '';
    const month = q.get('month') || '';   // [2026-12-14] 按月筛选
    const union = q.get('union') || '';
    const qq = String(q.get('q') || '').trim();
    const w = [], a = [];
    // 【2026-12-11 修】r.uid 是「送出者」的 uid，主播要用 anchor_uid —— 之前选主播查不到结果就是这个原因
    if (uid) { w.push('r.anchor_uid=?'); a.push(uid); }
    if (kind) { w.push('r.kind=?'); a.push(kind); }
    if (day) { w.push("date(r.ts_send/1000,'unixepoch','+8 hours')=?"); a.push(day); }
    if (month) { w.push("strftime('%Y-%m', r.ts_send/1000, 'unixepoch', '+8 hours')=?"); a.push(month); }
    const aq = String(q.get('anchor_q') || '').trim();
    const sq = String(q.get('sender_q') || '').trim();
    if (aq) { w.push('r.anchor_name LIKE ?'); a.push('%'+aq+'%'); }
    if (sq) { w.push('r.uname LIKE ?'); a.push('%'+sq+'%'); }
    if (union) { w.push('r.group_name=?'); a.push(union); }
    const base = ' FROM dm_redpacket r';
    const where = w.length ? (' WHERE ' + w.join(' AND ')) : '';
    const total = db.prepare('SELECT COUNT(*) n' + base + where).get(...a).n;
    const rows = db.prepare('SELECT r.*,' +
      " (SELECT COUNT(*) FROM dm_rp_winner w WHERE w.lot_id=r.lot_id) AS winner_n" +
      base + where + ' ORDER BY r.ts_send DESC LIMIT ? OFFSET ?').all(...a, limit, offset);
    const agg = db.prepare('SELECT COALESCE(SUM(r.price),0) p, COALESCE(SUM(r.price_gold),0) pg' + base + where).get(...a);
    return { total, limit, offset, hasMore: offset + rows.length < total, amount: agg.p, amount_gold: agg.pg, rows };
  },

  // 【2026-12-11】红包中奖名单
  '/api/redpacket/winner': (q) => {
    const lot = Number(q.get('lot')) || 0;
    if (!lot) return { rows: [] };
    // 排序：电池红包按中奖金额降序；礼物红包按礼物价值降序（同价按昵称）
    const rows = db.prepare(
      'SELECT uid, uname, gift_id, gift_name, amount, gift_coin, win_ts FROM dm_rp_winner WHERE lot_id=? ' +
      'ORDER BY amount DESC, gift_coin DESC, uname COLLATE NOCASE, uid LIMIT 2000').all(lot);
    const rp = db.prepare('SELECT kind, price, total_num FROM dm_redpacket WHERE lot_id=?').get(lot) || {};
    return { lot, kind: rp.kind || '', price: rp.price || 0, total: rp.total_num || 0, rows };
  },

  // 【2026-12-12】流水差异列表：读 live_session_guard_bak（下播校正时留的快照）
  '/api/flow/diff': (q) => {
    const limit = Math.min(500, Number(q.get('limit')) || 200);
    const rows = db.prepare(`SELECT b.session_id, b.old_guard, b.new_guard,
        b.old_gift, b.new_gift, b.old_sc, b.new_sc,
        b.old_total, b.new_total, b.replaced_ms,
        l.start_ms, l.uid, c.uname
      FROM live_session_guard_bak b
      LEFT JOIN live_session l ON l.session_id = b.session_id
      LEFT JOIN channel c ON c.uid = l.uid
      ORDER BY ABS(COALESCE(b.new_total,0)-COALESCE(b.old_total,0)) DESC
      LIMIT ?`).all(limit);
    const list = rows.map(function (r) {
      return {
        session_id: r.session_id, uid: r.uid, uname: r.uname || ('UID ' + r.uid),
        start_ms: r.start_ms, replaced_ms: r.replaced_ms,
        old_guard: r.old_guard || 0, new_guard: r.new_guard || 0,
        d_guard: Math.round(((r.new_guard || 0) - (r.old_guard || 0)) * 100) / 100,
        old_gift: r.old_gift || 0, new_gift: r.new_gift || 0,
        d_gift: Math.round(((r.new_gift || 0) - (r.old_gift || 0)) * 100) / 100,
        old_sc: r.old_sc || 0, new_sc: r.new_sc || 0,
        d_sc: Math.round(((r.new_sc || 0) - (r.old_sc || 0)) * 100) / 100,
        old_total: r.old_total || 0, new_total: r.new_total || 0,
        d_total: Math.round(((r.new_total || 0) - (r.old_total || 0)) * 100) / 100
      };
    });
    const n = list.filter(function (x) {
      return Math.abs(x.d_guard) >= 0.01 || Math.abs(x.d_gift) >= 0.01 || Math.abs(x.d_sc) >= 0.01;
    }).length;
    return { total: list.length, changed: n, rows: list };
  },

  // 服务状态（仅 Linux systemd 环境；本地部署返回空）
  '/api/admin/services': () => {
    if (process.platform !== 'linux') return { services: [], system_uptime_sec: 0 };
    const { execSync } = require('child_process');
    const out = [];
    for (const svc of ['danmaku-v2-web', 'danmaku-v2-recorder']) {
      let active = 'unknown', since = '', restarts = '';
      try { active = execSync('systemctl is-active ' + svc, { encoding: 'utf8', timeout: 4000 }).trim(); } catch (e) { active = 'inactive'; }
      try { since = execSync('systemctl show ' + svc + ' -p ActiveEnterTimestamp --value', { encoding: 'utf8', timeout: 4000 }).trim(); } catch (e) {}
      try { restarts = execSync('systemctl show ' + svc + ' -p NRestarts --value', { encoding: 'utf8', timeout: 4000 }).trim(); } catch (e) {}
      out.push({ name: svc, active: active, since: since, restarts: Number(restarts) || 0 });
    }
    let uptime = '';
    try { uptime = require('fs').readFileSync('/proc/uptime', 'utf8').split(' ')[0]; } catch (e) {}
    return { services: out, system_uptime_sec: Number(uptime) || 0 };
  },

  '/api/report/table': (q) => {
    const type = q.get('type') || 'overview';
    let month = q.get('month') || localMonth();
    // month=2026-ALL 表示整年：用 yearBoard 汇总 12 个月
    const yearAll = /^(\d{4})-ALL$/.test(month) ? month.slice(0, 4) : '';
    // 【2026-12-11 修】原来这里直接把 month 改成 yearAll+'-12'，
    // 导致 mFrom/mTo 变成 12 月区间，按年时 rank/summary 等分支全按 12 月算。
    // 现在只在 overview 分支内部用占位值，mFrom/mTo 按整年计算。
    const union = q.get('union') || '';
    const [yy, mm] = (yearAll ? (yearAll + '-01') : month).split('-').map(Number);
    const mFrom = new Date(yy, yearAll ? 0 : mm - 1, 1).getTime();
    const mTo = new Date(yearAll ? yy + 1 : yy, yearAll ? 0 : mm, 1).getTime();

    const C_TEXT2 = 0, _ = 0;

    if (type === 'overview') {
      // 外部口径：monthBoard（外部外部数据 + 本地录制）
      // 注意 monthBoard 返回的金额字段是 revenue，不是 total
      let rows = [];
      try {
        if (yearAll) {
          // 整年：把 12 个月合并（同 uid 累加）
          const acc = new Map();
          for (let mo = 1; mo <= 12; mo++) {
            let part = [];
            try { part = monthBoard(yearAll + '-' + String(mo).padStart(2, '0')); } catch (e) {}
            for (const r of part) {
              const k = r.uid;
              let o = acc.get(k);
              if (!o) { o = Object.assign({}, r); acc.set(k, o); }
              else {
                o.revenue = (o.revenue||0) + (r.revenue||0);
                o.gift = (o.gift||0) + (r.gift||0);
                o.guard = (o.guard||0) + (r.guard||0);
                o.sc = (o.sc||0) + (r.sc||0);
                o.danmaku = (o.danmaku||0) + (r.danmaku||0);
                o.sessions = (o.sessions||0) + (r.sessions||0);
                o.hours = (o.hours||0) + (r.hours||0);
                o.valid_days = (o.valid_days||0) + (r.valid_days||0);
                o.payers = (o.payers||0) + (r.payers||0);
              }
            }
          }
          rows = Array.from(acc.values());
        } else {
          rows = monthBoard(month);
        }
      } catch (e) {
        console.error('[report/table overview]', e.message);
      }
      if (union) rows = rows.filter(r => _unionMatch(r.group_name, union));
      // 【2026-12-11】原来汇总里没有 danmaku，表头「弹幕」永远是 0
      const sm = { revenue: 0, hours: 0, sessions: 0, gift: 0, guard: 0, sc: 0, hourly: 0, danmaku: 0, box_count: 0, box_profit: 0 };
      for (const r of rows) {
        sm.revenue += Number(r.revenue || 0);
        sm.hours += Number(r.hours || 0);
        sm.sessions += Number(r.sessions || 0);
        sm.gift += Number(r.gift || 0);
        sm.guard += Number(r.guard || 0);
        sm.sc += Number(r.sc || 0);
        sm.danmaku += Number(r.danmaku || 0);
      }
      // 时薪 = 该月总收入 / 时长
      for (const r of rows) {
        const h2 = Number(r.hours || 0);
        r.hourly = h2 > 0 ? (Number(r.revenue || 0) / h2) : 0;
      }
      sm.hourly = sm.hours > 0 ? sm.revenue / sm.hours : 0;

      // 【2026-12-11】补盲盒数与盲盒盈亏（按 uid 在该区间内聚合 blind_box）
      try {
        // 【2026-12-11 修】盲盒数据有两个来源，和盲盒盈亏页同口径：
        //   ① 本地 blind_box 表（2026-12-04 起，解析弹幕得到）
        //   ② 外部 ext_session 表（blind_box_count / blind_box_profit，历史数据）
        // 规则：本地有数据的日期优先，外部只补本地没覆盖的日期，避免重复计算。
        const bxFromMs = Math.max(mFrom, new Date('2026-12-04T00:00:00').getTime());
        // ① 本地
        const localBox = db.prepare(
          'SELECT l.uid AS anchor_uid,' +
          ' COALESCE(SUM(COALESCE(b.box_num,1)),0) cnt,' +
          ' COALESCE(SUM(COALESCE(b.profit_yuan,0)),0) profit' +
          ' FROM blind_box b JOIN live_session l ON l.session_id = b.session_id' +
          ' WHERE b.ts_ms>=? AND b.ts_ms<? GROUP BY l.uid'
        ).all(bxFromMs, mTo);
        const bmap = new Map(localBox.map(x => [Number(x.anchor_uid), { cnt: x.cnt, profit: x.profit }]));

        // ② 外部：先拿到本地已覆盖的日期，避免重复
        const localDays = new Set(
          db.prepare("SELECT DISTINCT date(ts_ms/1000,'unixepoch','localtime') d FROM blind_box WHERE ts_ms>=? AND ts_ms<?")
            .all(bxFromMs, mTo).map(x => x.d)
        );
        const extBox = db.prepare(
          'SELECT anchor_name, substr(start_time,1,10) d,' +
          ' COALESCE(SUM(blind_box_count),0) cnt,' +
          ' COALESCE(SUM(blind_box_profit),0) profit' +
          " FROM ext_session WHERE start_time>=? AND start_time<? AND blind_box_count>0 GROUP BY anchor_name, d"
        ).all(localStampStr(mFrom), localStampStr(mTo));
        // 【2026-12-11】ext_session 里的 anchor_name 有两种写法（示例主播 / 示例主播、
        // 示例主播 / 示例主播），必须归一化后再匹配，否则整个月的盲盒数据全丢。
        const nrm = (t) => String(t || '').trim().toLowerCase()
          .replace(/[_\-\s]*(channel|official|offical)$/g, '')
          .replace(/[_\-\s]+$/g, '');
        const name2uid = new Map();
        for (const r of rows) {
          name2uid.set(String(r.uname || ''), Number(r.uid));
          name2uid.set('#' + nrm(r.uname), Number(r.uid));
        }
        for (const e of extBox) {
          if (localDays.has(e.d)) continue;             // 本地已有这天，跳过
          const nm = String(e.anchor_name || '');
          const uid = name2uid.get(nm) || name2uid.get('#' + nrm(nm));
          if (!uid) continue;
          let o2 = bmap.get(uid);
          if (!o2) { o2 = { cnt: 0, profit: 0 }; bmap.set(uid, o2); }
          o2.cnt += Number(e.cnt) || 0;
          o2.profit += Number(e.profit) || 0;
        }

        for (const r of rows) {
          const b = bmap.get(Number(r.uid));
          r.box_count = b ? b.cnt : 0;
          r.box_profit = b ? Math.round(b.profit * 100) / 100 : 0;
          // 汇总累加必须在赋值之后（原来放在前面的循环里，那时还是 0）
          sm.box_count += r.box_count;
          sm.box_profit += r.box_profit;
        }
      } catch (e) { console.error('[report/table 盲盒聚合]', e.message); }

      // 【2026-12-11】粉丝增长：按所选区间「首尾差」算，和粉丝监控页同口径
      // monthBoard 给的 fans_growth 是 null（它不做区间计算），这里补上。
      try {
        const gFrom = new Date(mFrom), gTo = new Date(Math.min(mTo, Date.now()));
        const dFrom = gFrom.getFullYear() + '-' + String(gFrom.getMonth()+1).padStart(2,'0') + '-' + String(gFrom.getDate()).padStart(2,'0');
        const dTo = gTo.getFullYear() + '-' + String(gTo.getMonth()+1).padStart(2,'0') + '-' + String(gTo.getDate()).padStart(2,'0');
        const qA = db.prepare('SELECT fans_count FROM fans_daily WHERE uid=? AND date<=? ORDER BY date DESC LIMIT 1');
        const qB = db.prepare('SELECT fans_count FROM fans_daily WHERE uid=? AND date>=? ORDER BY date ASC LIMIT 1');
        for (const r of rows) {
          r.fans_growth = null;
          const a = qA.get(r.uid, dTo);   // 区间末
          const b = qB.get(r.uid, dFrom); // 区间初
          // 两头都有数据才算，否则留空（不硬编 0，避免「其实没数据」被当成「没变化」）
          if (a && b && a.fans_count != null && b.fans_count != null) {
            r.fans_growth = Number(a.fans_count) - Number(b.fans_count);
          }
        }
      } catch (e) { console.error('[report/table 粉丝增长]', e.message); }

      rows.sort((a, b) => (b.revenue || 0) - (a.revenue || 0));
      return {
        type, title: union ? ((union === '__other__' ? '其他' : union) + ' 流水（月度）') : '月度总览 · 全站流水',
        range: (yearAll ? (yearAll + ' 年') : month),
        // 【2026-12-11】把数据覆盖期提示放在「共 N 位主播有数据」后面
        subtitle: '共 ' + rows.length + ' 位主播有数据' + (function () {
          const t = [];
          if (/^\d{4}-ALL$/.test(q.get('month') || '') || (yy && mm && mm <= 9)) {
            t.push('弹幕仅 2026-09 起有数据');
          }
          if (/^\d{4}-ALL$/.test(q.get('month') || '') || (yy && mm && mm <= 7)) {
            t.push('盲盒仅 2026-08 起有数据');
          }
          if (/^\d{4}-ALL$/.test(q.get('month') || '')) {
            t.push('粉丝增长仅 2026-03 起有数据');
          }
          return t.length ? '　⚠️ ' + t.join('；') : '';
        })(),
        sum: sm,
        cols: [
          // 【2026-12-11】按用户要求排序：
          // 总计、时薪、礼物、SC、舰长、盲盒数、盲盒盈亏、时长、有效天、粉丝、粉丝增长
          // 【2026-12-11】列宽收紧，给「粉丝增长」留够空间不被截断
          // 【2026-12-11】列宽重新分配，总宽铺满 INNER（1152px），消除右侧空白
          // 20+126+94+76+80+76+88+62+88+58+58+82+82+90 = 1080，间距 6×13 = 78，合计 1158 ≈ INNER
          { k: 'idx',        t: '#',        w: 20,  a: 'l' },
          { k: 'uname',      t: '主播',      w: 126, a: 'l' },
          { k: 'revenue',    t: '总计',      w: 94,  a: 'r', money: 1, main: 1 },
          { k: 'hourly',     t: '时薪',      w: 76,  a: 'r', money: 1 },
          { k: 'gift',       t: '礼物',      w: 80,  a: 'r', money: 1 },
          { k: 'sc',         t: 'SC',        w: 76,  a: 'r', money: 1 },
          { k: 'guard',      t: '舰长',      w: 88,  a: 'r', money: 1 },
          { k: 'box_count',  t: '盲盒数',    w: 62,  a: 'r', num: 1 },
          { k: 'box_profit', t: '盲盒盈亏',  w: 88,  a: 'r', money: 1, sign: 1 },
          { k: 'hours',      t: '时长',      w: 58,  a: 'r', hours: 1 },
          { k: 'valid_days', t: '有效天',    w: 58,  a: 'r', num: 1 },
          { k: 'danmaku',    t: '弹幕',      w: 82,  a: 'r', num: 1 },
          { k: 'fans',       t: '粉丝',      w: 82,  a: 'r', num: 1 },
          { k: 'fans_growth', t: '粉丝增长', w: 90,  a: 'r', num: 1, sign: 1 }
        ],
        // 【2026-12-11】原来只显示前 40 名，用户要求显示全部
        rows: rows.map((r, i) => Object.assign({}, r, { idx: i + 1 }))
      };
    }

    if (type === 'rank') {
      const metric = q.get('metric') || 'income';
      let rows = [];
      try { rows = monthBoard(month); } catch (e) {}
      if (union) rows = rows.filter(r => _unionMatch(r.group_name, union));
      const get = r => metric === 'danmaku' ? (r.danmaku || 0)
                     : metric === 'sessions' ? (r.sessions || 0)
                     : (r.total || r.revenue || 0);
      const isMoney = metric === 'income';
      const titles = { income: '总收入', danmaku: '弹幕数', sessions: '场次数' };
      rows = rows.map(r => ({ uid: r.uid, uname: r.uname, fans: r.fans || 0, v: Math.round(get(r)) }))
                 .sort((a, b) => b.v - a.v).slice(0, 20);
      return {
        type, title: '排行榜', subtitle: titles[metric] || '总收入',
        range: month,
        is_money: isMoney,
        cols: [
          { k: 'rank',  t: '#',    w: 34,  a: 'l' },
          { k: 'uname', t: '主播',  w: 220, a: 'l' },
          { k: 'fans',  t: '粉丝',  w: 90,  a: 'r', num: 1 },
          { k: 'v',     t: titles[metric] || '数值', w: 110, a: 'r', money: isMoney ? 1 : 0, num: isMoney ? 0 : 1, main: 1 }
        ],
        rows: rows.map((r, i) => ({ rank: i + 1, uname: r.uname, fans: r.fans, v: r.v || 0 }))
      };
    }

    // summary：下播总结（单场）
    const sid = q.get('sid') || '';
    // 可选场次列表（只看 12-07 之后有本地数据的）
    // 支持 quick 时间范围：today / yesterday / 7d / month
    const _qk = q.get('quick') || 'today';
    const _now2 = new Date();
    const _d0 = new Date(_now2.getFullYear(), _now2.getMonth(), _now2.getDate()).getTime();
    let _sessFrom = new Date('2026-12-07T00:00:00').getTime();
    if (_qk === 'today') _sessFrom = Math.max(_sessFrom, _d0);
    else if (_qk === 'yesterday') _sessFrom = Math.max(_sessFrom, _d0 - 86400000);
    else if (_qk === '7d') _sessFrom = Math.max(_sessFrom, _d0 - 6 * 86400000);
    else if (_qk === 'month') _sessFrom = Math.max(_sessFrom, new Date(_now2.getFullYear(), _now2.getMonth(), 1).getTime());
    // 【下播总结专用】只列「本地确实录到并归档」的场次（dm_session_stat 有记录）
    // 注意：这里的「按日/按月」只是把场次按天或月归组，不是用外部数据
    const _anchor = Number(q.get('anchor')) || 0;
    const _union = q.get('union') || '';
    const _byMod = q.get('byMod') || 'day';
    let sessList = db.prepare(
      "SELECT l.session_id, l.uid, COALESCE(c.uname, CAST(l.uid AS TEXT)) uname," +
      " l.start_ms, l.danmaku_count, COALESCE(c.group_name,'') gname" +
      " FROM live_session l" +
      " JOIN session_map sm ON sm.session_id=l.session_id" +
      " JOIN dm_session_stat st ON st.skey=sm.skey" +
      " LEFT JOIN channel c ON c.uid=l.uid" +
      " WHERE l.status='ended' AND l.session_id NOT LIKE 'off-%' AND l.start_ms >= ?" +
      (_anchor ? " AND l.uid=" + _anchor : '') +
      (_union === '__other__' ? " AND COALESCE(c.group_name,'')=''" : (_union ? " AND c.group_name=?" : '')) +
      " ORDER BY l.start_ms DESC LIMIT 200").all(...(_union && _union !== '__other__' ? [_sessFrom, _union] : [_sessFrom]));
    // 【按你的要求 2026-12-10】按日/按月 = 该时间范围内的【全部场次】，不再去重
    // byMod 只影响标签展示（按日显示 12/9，按月显示 2026-12）
    sessList = sessList.slice(0, 120);
    if (!sid) return { type, need_session: 1, sessions: sessList.map(x => ({
      id: x.session_id, uname: x.uname, ts: x.start_ms, n: x.danmaku_count,
      label: (x.uname || x.uid) + ' · ' + new Date(x.start_ms).toLocaleString('zh-CN', { hour12: false }).slice(5, 16)
    })) };
    const sm2 = db.prepare('SELECT skey, uid FROM session_map WHERE session_id=?').get(sid);
    if (!sm2) return { type, error: '场次不存在' };
    const st2 = db.prepare('SELECT * FROM dm_session_stat WHERE skey=?').get(sm2.skey) || {};
    const l2 = db.prepare('SELECT start_ms, end_ms, duration_min FROM live_session WHERE session_id=?').get(sid) || {};
    const ch2 = db.prepare('SELECT uname, face_url, fans_count FROM channel WHERE uid=?').get(sm2.uid) || {};
    let topPay = [], topSpeak = [];
    try { topPay = JSON.parse(st2.top_payers || '[]'); } catch (e) {}
    try { topSpeak = JSON.parse(st2.top_speakers || '[]'); } catch (e) {}
    // 【名字补全】dm_session_stat 里只存了 uid，必须补 uname，否则报表显示 UID
    const _nm = db.prepare('SELECT uname FROM user WHERE uid=?');
    const _fillName = (arr) => {
      for (const it of arr) {
        if (it.uname) continue;
        try { const r2 = _nm.get(it.uid); if (r2 && r2.uname) it.uname = r2.uname; } catch (e) {}
        if (!it.uname) it.uname = '匿名用户';
      }
    };
    _fillName(topPay); _fillName(topSpeak);
    return {
      type, title: '下播总结', subtitle: ch2.uname || String(sm2.uid),
      range: (l2.start_ms ? new Date(l2.start_ms).toLocaleString('zh-CN', { hour12: false }) : '') +
             (l2.end_ms ? ' → ' + new Date(l2.end_ms).toLocaleString('zh-CN', { hour12: false }) : ''),
      session_id: sid,
      cards: [
        { k: '总流水', v: '￥' + Math.round(st2.total_income || 0).toLocaleString(), main: 1 },
        { k: '弹幕',   v: (st2.danmaku_count || 0).toLocaleString() },
        { k: '互动',   v: (st2.interact_count || 0).toLocaleString() },
        { k: '付费人数', v: (st2.payer_count || 0).toLocaleString() },
        { k: '发言人数', v: (st2.speaker_count || 0).toLocaleString() },
        { k: '时长',   v: (l2.duration_min || 0) + ' 分' },
        { k: '礼物',   v: '￥' + Math.round(st2.gift_income || 0).toLocaleString() },
        { k: '舰长',   v: '￥' + Math.round(st2.guard_income || 0).toLocaleString() },
        { k: 'SC',     v: '￥' + Math.round(st2.sc_income || 0).toLocaleString() }
      ],
      top_payers: topPay.slice(0, 8),
      top_speakers: topSpeak.slice(0, 8)
    };
  },


  // ===== 报表：单场完整报告（对齐参考图）=====
  '/api/report/session-full': (q) => {
    const sid = q.get('sid') || '';
    const sm = sid ? db.prepare('SELECT skey, uid FROM session_map WHERE session_id=?').get(sid) : null;
    if (!sm) return { error: '场次不存在' };
    const st0 = db.prepare('SELECT * FROM dm_session_stat WHERE skey=?').get(sm.skey) || {};
    const lv = db.prepare('SELECT start_ms, end_ms, duration_min FROM live_session WHERE session_id=?').get(sid) || {};
    const ch = db.prepare('SELECT uname, group_name, fans_count, room_id, face_url FROM channel WHERE uid=?').get(sm.uid) || {};

    let evs = [];
    try { evs = require('./lib/sessiondetail').loadEvents(db, sid); } catch (e) {}

    const startMs = lv.start_ms || (evs[0] && evs[0].ts) || Date.now();
    const endMs = lv.end_ms || (evs.length ? evs[evs.length-1].ts : startMs);
    const nMin = Math.max(1, Math.ceil((endMs - startMs) / 60000));

    // 每分钟弹幕数
    const perMin = new Array(nMin).fill(0);
    // 【2026-12-11】每分钟收入：礼物 / 舰长 / SC（累计值，画流水曲线用）
    const revGift = new Array(nMin).fill(0);
    const revGuard = new Array(nMin).fill(0);
    const revSc = new Array(nMin).fill(0);
    let totalChars = 0, withMedal = 0, guardDm = 0, allEv = 0;
    const texts = new Map();        // 文本 → {n, first, last}
    const speakers = new Map();     // uid → {n, first, last, medal, guard}
    const evTypes = {};
    const nameStmt = db.prepare('SELECT uname FROM user WHERE uid=?');
    const nameC = new Map();
    const nm = (uid) => {
      if (!uid) return '匿名';
      if (nameC.has(uid)) return nameC.get(uid);
      let v = null;
      try { const r = nameStmt.get(uid); v = r ? r.uname : null; } catch (e) {}
      if (!v) v = '匿名用户';
      nameC.set(uid, v);
      return v;
    };

    for (const e of evs) {
      allEv++;
      const t = e.type;
      const key = t === 1 ? '弹幕' : t === 2 ? '礼物' : t === 3 ? '上舰' : t === 4 ? 'SC'
                : t === 5 ? '标题' : t === 6 ? '分区' : t === 9 ? '封禁' : t === 14 ? '点赞' : '其他';
      evTypes[key] = (evTypes[key] || 0) + 1;

      // 【2026-12-11】按分钟累加收入（礼物2 / 舰长3 / SC4），画流水曲线用
      if (t === 2 || t === 3 || t === 4) {
        const mi2 = Math.min(nMin - 1, Math.max(0, Math.floor(((e.ts || startMs) - startMs) / 60000)));
        const pr = Number(e.price) || 0;
        const cnt = t === 2 ? Math.max(1, Number(e.count) || 1) : 1;
        let amt = pr * cnt;
        // 【2026-12-11】舰长去重：B站 每次开通会推两条事件（官方标价 + 真实价），
        // 不去重会让流水曲线翻倍（实测 ￥…vs 报表 ￥…）。
        // 规则和 lib/archive.js 一致：丢弃「开通了X长」这种纯固定文案的那条。
        if (t === 3 && /^开通了(舰长|提督|总督)$/.test(String(e.text || ''))) amt = 0;
        if (amt > 0) {
          if (t === 2) revGift[mi2] += amt;
          else if (t === 3) revGuard[mi2] += amt;
          else revSc[mi2] += amt;
        }
      }

      if (t !== 1) continue;
      const mi = Math.min(nMin - 1, Math.max(0, Math.floor(((e.ts || startMs) - startMs) / 60000)));
      perMin[mi]++;
      const tx = String(e.text || '');
      totalChars += tx.length;
      if (e.medalName) withMedal++;
      if (e.guardLevel > 0) guardDm++;
      if (tx) {
        const o = texts.get(tx) || { n: 0, first: e.ts, last: e.ts };
        o.n++; if (e.ts < o.first) o.first = e.ts; if (e.ts > o.last) o.last = e.ts;
        texts.set(tx, o);
      }
      if (e.uid) {
        const o = speakers.get(e.uid) || { n: 0, first: e.ts, last: e.ts, medal: '', mlv: 0, guard: 0 };
        o.n++; if (e.ts < o.first) o.first = e.ts; if (e.ts > o.last) o.last = e.ts;
        if (e.medalName) { o.medal = e.medalName; o.mlv = e.medalLevel || 0; }
        if (e.guardLevel > 0) o.guard = e.guardLevel;
        speakers.set(e.uid, o);
      }
    }

    // 发言人 TOP20
    const topSpeakers = Array.from(speakers.entries())
      .map(([uid, o]) => ({ uid, uname: nm(uid), n: o.n, first: o.first, last: o.last, medal: o.medal, mlv: o.mlv, guard: o.guard }))
      .sort((a, b) => b.n - a.n).slice(0, 20);
    const dmTotal = st0.danmaku_count || perMin.reduce((a, b) => a + b, 0);
    for (const sp of topSpeakers) sp.pct = dmTotal ? (sp.n / dmTotal * 100) : 0;

    // 内容 TOP20
    const topTexts = Array.from(texts.entries())
      .map(([t, o]) => ({ text: t, n: o.n, first: o.first, last: o.last }))
      .sort((a, b) => b.n - a.n).slice(0, 20);

    // 高能分钟 TOP8
    const hotMin = perMin.map((n, i) => ({ i, n })).sort((a, b) => b.n - a.n).slice(0, 8)
      .sort((a, b) => a.i - b.i);

    // 同接曲线（该场次时间范围内）
    let online = [];
    try {
      online = db.prepare("SELECT ts_ms, online_count FROM snapshot WHERE uid=? AND ts_ms>=? AND ts_ms<=? AND online_count>0 ORDER BY ts_ms")
        .all(sm.uid, startMs, endMs).map(r => ({ t: r.ts_ms, v: r.online_count }));
    } catch (e) {}
    const onlineMax = online.length ? Math.max(...online.map(x => x.v)) : 0;

    // SC Top5 / 礼物 Top5 / 用户结构
    const fillNm = (arr) => {
      for (const it of arr) {
        if (it.uname) continue;
        try { const r2 = nameStmt.get(it.uid); if (r2 && r2.uname) it.uname = r2.uname; } catch (e) {}
        if (!it.uname) it.uname = '匿名用户';
      }
      return arr;
    };
    let topSc = [], topGift = [], userStruct = [], dmCompose = [];
    try { topSc = fillNm(JSON.parse(st0.top_sc || '[]')); } catch (e) {}
    try { topGift = fillNm(JSON.parse(st0.top_payers || '[]')); } catch (e) {}
    // 弹幕构成 + 用户结构（口径同单场详情：按牌子/舰长分级）
    // 分类：总督(1) / 提督(2) / 舰长(3) / 仅灯牌(有牌子无舰队) / 无灯牌(都没有)
    {
      const cls = (o) => o.guard === 1 ? '总督' : o.guard === 2 ? '提督' : o.guard === 3 ? '舰长'
                     : o.medal ? '仅灯牌' : '无灯牌';
      const dmN = { '总督': 0, '提督': 0, '舰长': 0, '仅灯牌': 0, '无灯牌': 0 };
      const usN = { '总督': 0, '提督': 0, '舰长': 0, '仅灯牌': 0, '无灯牌': 0 };
      for (const e of evs) {
        if (e.type !== 1) continue;
        const k = cls({ guard: e.guardLevel || 0, medal: e.medalName || '' });
        dmN[k]++;
      }
      for (const [uid, o] of speakers) usN[cls(o)]++;
      const dmTot = Object.values(dmN).reduce((a, b) => a + b, 0) || 1;
      const usTot = Object.values(usN).reduce((a, b) => a + b, 0) || 1;
      const order = ['无灯牌', '仅灯牌', '舰长', '提督', '总督'];
      dmCompose = order.map(k => ({ k, n: dmN[k], pct: dmN[k] / dmTot * 100 }));
      userStruct = order.map(k => ({ k, n: usN[k], user_pct: usN[k] / usTot * 100, dm_pct: dmN[k] / dmTot * 100 }));
    }

    return {
      type: 'session', session_id: sid,
      title: (ch.uname || String(sm.uid)) + ' · 直播完整报告',
      subtitle: '房间 ' + (ch.room_id || '-') + ' · ' +
        new Date(startMs).toLocaleString('zh-CN', { hour12: false }) + ' → ' +
        new Date(endMs).toLocaleString('zh-CN', { hour12: false }) +
        '（' + (lv.duration_min || Math.round((endMs-startMs)/60000)) + ' 分钟）',
      union: ch.group_name || '',
      cards: [
        { k: '弹幕', v: (st0.danmaku_count || 0).toLocaleString() },
        { k: '独立发言人', v: (st0.speaker_count || 0).toLocaleString() },
        { k: '全部事件', v: allEv.toLocaleString() },
        { k: '弹幕总字数', v: totalChars.toLocaleString() },
        { k: '带勋章比例', v: (dmTotal ? (withMedal / dmTotal * 100).toFixed(1) : '0') + '%' },
        { k: '舰长弹幕', v: guardDm.toLocaleString() },
        { k: 'SC', v: '￥' + Math.round(st0.sc_income || 0).toLocaleString() },
        { k: '礼物', v: '￥' + Math.round(st0.gift_income || 0).toLocaleString() },
        // 【2026-12-11】上舰改成「舰长/提督/总督」三段，一眼看出各级新增数量
        // 顺序按用户要求：舰长/提督/总督（guard_cap / guard_adm / guard_gov）
        { k: '上舰', v: (st0.guard_cap||0) + '/' + (st0.guard_adm||0) + '/' + (st0.guard_gov||0),
          note: '舰长/提督/总督' },
        { k: '同接峰值', v: onlineMax.toLocaleString() },
        { k: '付费人数', v: (st0.payer_count || 0).toLocaleString() },
        { k: '不同文本', v: texts.size.toLocaleString() },
        { k: '互动', v: (st0.interact_count || 0).toLocaleString() },
        { k: '总流水', v: '￥' + Math.round(st0.total_income || 0).toLocaleString(), main: 1 }
      ],
      per_min: { start: startMs, n: nMin, values: perMin },
      // 【2026-12-11】流水曲线：四条累计线（收入随时间只增不减）
      rev_min: (function () {
        const cg = [], cgu = [], cs = [], ct = [];
        let ag = 0, agu = 0, as = 0;
        for (let i = 0; i < nMin; i++) {
          ag += revGift[i]; agu += revGuard[i]; as += revSc[i];
          cg.push(Math.round(ag * 100) / 100);
          cgu.push(Math.round(agu * 100) / 100);
          cs.push(Math.round(as * 100) / 100);
          ct.push(Math.round((ag + agu + as) * 100) / 100);
        }
        return { start: startMs, n: nMin, gift: cg, guard: cgu, sc: cs, total: ct };
      })(),
      online,
      room_id: ch.room_id || 0,
      top_speakers: topSpeakers,
      top_texts: topTexts,
      top_payers: topGift,   // 【2026-12-10】原来直接 JSON.parse，没补 uname → 报表里显示空
      top_sc: topSc,
      top_gift: topGift,
      user_struct: userStruct,
      dm_compose: dmCompose,
      hot_min: hotMin,
      ev_types: Object.keys(evTypes).map(k => ({ k, n: evTypes[k] })).sort((a, b) => b.n - a.n)
    };
  },


  // ===== 报表：当前开播（对齐实时看板）=====
  '/api/report/live': () => {
    let rows = [];
    try {
      const lb = api['/api/liveboard'](new URLSearchParams());
      rows = lb.living || lb.rows || [];
    } catch (e) { rows = []; }
    const fmt = (ms) => {
      const d = new Date(ms);
      const p2 = (n) => String(n).padStart(2, '0');
      return d.getFullYear() + '-' + p2(d.getMonth()+1) + '-' + p2(d.getDate()) + ' ' +
             p2(d.getHours()) + ':' + p2(d.getMinutes()) + ':' + p2(d.getSeconds());
    };
    const list = rows.map(r => ({
      start_str: r.start_ms ? fmt(r.start_ms) : '-',
      uname: r.uname || String(r.uid),
      title: r.title || '-',
      played: r.duration_min ? (Math.floor(r.duration_min/60) + 'h' + (r.duration_min%60) + 'm') : '-',
      online: r.online_count || 0,
      peak: r.peak_online || r.max_online || 0,
      avg: r.avg_online || 0,
      danmaku: r.danmaku_count || 0,
      income: r.income || r.total_income || 0
    })).sort((a, b) => b.online - a.online);

    const sumOnline = list.reduce((a, x) => a + x.online, 0);
    const sumDm = list.reduce((a, x) => a + x.danmaku, 0);
    const sumIncome = list.reduce((a, x) => a + x.income, 0);
    return {
      type: 'live',
      title: '当前开播',
      range: '更新于 ' + fmt(Date.now()),
      subtitle: '共 ' + list.length + ' 个频道在播',
      sum: { channels: list.length, online: sumOnline, danmaku: sumDm, income: sumIncome },
      cols: [
        { k: 'start_str', t: '开播时间', w: 150, a: 'l' },
        { k: 'uname',     t: '主播',     w: 130, a: 'l' },
        { k: 'title',     t: '标题',     w: 240, a: 'l' },
        { k: 'played',    t: '已播',     w: 62,  a: 'r' },
        { k: 'online',    t: '当前同接', w: 82,  a: 'r', num: 1, main: 1 },
        { k: 'peak',      t: '峰值',     w: 62,  a: 'r', num: 1 },
        { k: 'avg',       t: '平均',     w: 62,  a: 'r', num: 1 },
        { k: 'danmaku',   t: '弹幕',     w: 70,  a: 'r', num: 1 },
        { k: 'income',    t: '收入',     w: 90,  a: 'r', money: 1 }
      ],
      rows: list
    };
  },


  // ===== 报表：全站同接趋势（近 N 小时）=====
  '/api/stats/live-trend': (q) => {
    const hours = Math.min(24, Number(q.get('hours')) || 6);
    const since = Date.now() - hours * 3600000;
    // 每 10 分钟一个桶，取每桶内各主播的最大同接之和
    // [2026-12-14 修] 原来只过滤 online_count>0，没过滤 is_living。
    //   snapshot 里主播下播后 online_count 仍有残留值（实测有一行 is_living=0 但 online_count=68），
    //   导致「没人在播」时段曲线也压在几千下不来。
    //   现在必须 is_living=1 才算在播。
    const rows = db.prepare(
      'SELECT CAST(ts_ms/600000 AS INTEGER) b, uid, MAX(online_count) v' +
      ' FROM snapshot WHERE ts_ms>=? AND is_living=1 AND online_count>0' +
      ' GROUP BY b, uid ORDER BY b'
    ).all(since);
    const byBucket = new Map();
    for (const r of rows) byBucket.set(r.b, (byBucket.get(r.b) || 0) + (r.v || 0));
    // 补齐空桶：没有任何人在播的 10 分钟，就是 0，不能跳过
    const keys = [];
    const step = 600000;
    const startB = Math.floor(since / step);
    const endB = Math.floor(Date.now() / step);
    for (let b = startB; b <= endB; b++) keys.push(b);
    return {
      hours,
      rows: keys.map(k => ({ t: k * step, total_online: byBucket.get(k) || 0 }))
    };
  },

  // ===== 看板 API =====

  // 主播月度直播情况（对应图1）

  // ===== [2026-12-13] 付费分析：三个折线图的数据源 =====
  // 图1 流水 / 图2 舰长存量：都按天聚合，一个接口出
  '/api/analysis/flow': (q) => {
    const month = q.get('month') || localMonth();
    const uid = Number(q.get('uid')) || 0;
    const union = q.get('union') || '';
    const from = new Date(month + '-01T00:00:00').getTime();
    const _nd = new Date(from); _nd.setMonth(_nd.getMonth() + 1);
    const to = _nd.getTime();

    // 主播过滤：先把 uid 列表算出来，用参数绑定，避免在 SQL 里拼引号
    let uids = null;
    if (uid) uids = [uid];
    else if (union) {
      uids = _unionUids(union);
      if (!uids.length) uids = [-1];
    }
    const inSql = uids ? (' AND l.uid IN (' + uids.map(function () { return '?'; }).join(',') + ')') : '';
    const inArgs = uids || [];

    let flow = [];
    try {
      flow = db.prepare(
        'SELECT date(l.start_ms/1000,\'unixepoch\',\'+8 hours\') AS day,' +
        '  SUM(COALESCE(st.total_income, l.total_income, 0)) AS total,' +
        '  SUM(COALESCE(st.gift_income,  l.gift_income,  0)) AS gift,' +
        '  SUM(COALESCE(st.guard_income, l.guard_income, 0)) AS guard,' +
        '  SUM(COALESCE(st.sc_income,    l.sc_income,    0)) AS sc,' +
        '  SUM(CASE WHEN l.session_id LIKE \'off-%\' THEN COALESCE(st.total_income, l.total_income, 0) ELSE 0 END) AS offline' +
        ' FROM live_session l JOIN session_map m ON m.session_id = l.session_id' +
        ' LEFT JOIN dm_session_stat st ON st.skey = m.skey' +
        ' WHERE l.start_ms >= ? AND l.start_ms < ?' + inSql +
        ' GROUP BY day ORDER BY day'
      ).all(from, to, ...inArgs);
    } catch (e) { console.error('[analysis/flow] 流水失败:', e.message); }

    // 图2 舰长存量：每天每主播取最后一次 g1>=0 的快照（-1 表示本次未采分级）
    let guard = [];
    try {
      const gInSql = uids ? (' AND g.uid IN (' + uids.map(function () { return '?'; }).join(',') + ')') : '';
      guard = db.prepare(
        'SELECT day, SUM(g1) AS g1, SUM(g2) AS g2, SUM(g3) AS g3, SUM(total) AS total FROM (' +
        '  SELECT date(g.ts_ms/1000,\'unixepoch\',\'+8 hours\') AS day, g.uid, g.g1, g.g2, g.g3, g.total,' +
        '    ROW_NUMBER() OVER (PARTITION BY g.uid, date(g.ts_ms/1000,\'unixepoch\',\'+8 hours\') ORDER BY g.ts_ms DESC) AS rn' +
        '  FROM guard_snapshot g' +
        '  WHERE g.g1 >= 0 AND g.ts_ms >= ? AND g.ts_ms < ?' + gInSql +
        ') WHERE rn = 1 GROUP BY day ORDER BY day'
      ).all(from, to, ...inArgs);
    } catch (e) { console.error('[analysis/flow] 舰长失败:', e.message); }

    const r2 = function (v) { return Math.round((v || 0) * 100) / 100; };
    // [2026-12-14 二次改] 归档率改成看【昨天】，不是今天。
    //   原因：凌晨时今天还没开播，按今天算永远是 0 场 → 不报警；
    //         而昨天可能还有场次在播没归档，数据其实不全。
    //   消失条件（用户定）：
    //     1) 昨天已 100% 归档（没有在播的），或
    //     2) 当前时间已过 08:00（08:00 那次强制聚合已跑过，该收的都收了）
    var _arch = { total: 0, ended: 0, living: 0, rate: 1, day: '', dismissed: true };
    try {
      var _y = new Date();
      _y.setDate(_y.getDate() - 1);
      var _yd = _y.getFullYear() + '-' + String(_y.getMonth() + 1).padStart(2, '0') + '-' + String(_y.getDate()).padStart(2, '0');
      var _ar = db.prepare(
        "SELECT " +
        "  SUM(CASE WHEN session_id NOT LIKE 'off-%' THEN 1 ELSE 0 END) AS real, " +
        "  SUM(CASE WHEN session_id NOT LIKE 'off-%' AND status='ended' AND end_ms>0 THEN 1 ELSE 0 END) AS ended, " +
        "  SUM(CASE WHEN session_id NOT LIKE 'off-%' AND status='live' THEN 1 ELSE 0 END) AS living " +
        "FROM live_session WHERE date(start_ms/1000,'unixepoch','+8 hours') = ?"
      ).get(_yd);
      var _ended = (_ar && _ar.ended) || 0;
      var _living = (_ar && _ar.living) || 0;
      var _real = (_ar && _ar.real) || 0;
      var _denom = _ended + _living;
      var _nowHour = new Date().getHours();
      _arch = {
        day: _yd,
        total: _real,
        ended: _ended,
        living: _living,
        rate: _denom > 0 ? (_ended / _denom) : 1,
        // dismissed = 不需要提示：没有在播的，或已过 8 点
        dismissed: (_living === 0) || (_nowHour >= 8)
      };
    } catch (e) {}
    return {
      arch: _arch,
      month: month, uid: uid, union: union, from: from, to: to,
      flow: flow.map(function (r) {
        return { day: r.day, total: r2(r.total), gift: r2(r.gift), guard: r2(r.guard), sc: r2(r.sc), offline: r2(r.offline) };
      }),
      guard: guard.map(function (r) {
        return { day: r.day, total: r.total || 0, g1: r.g1 || 0, g2: r.g2 || 0, g3: r.g3 || 0 };
      })
    };
  },

  // 图3 付费人数：按天去重。口径：一人当天多种付费 → 总数算 1，各分类各算 1
  // [2026-12-14] SC 分析：按天返回各等级 SC 条数 + 发 SC 人数
  //   档位（金额是范围）：
  //     钢镚 2-29 / 30-49 / 50-99 / 100-499 / 500-999 / 1000-1999 / 2000+
  //   数据源：sc_index（12-07 起才有本站数据）
  '/api/analysis/sc': (q) => {
    const month = q.get('month') || localMonth();
    const uid = Number(q.get('uid')) || 0;
    const union = q.get('union') || '';
    // 月份 → 毫秒区间（和 payers 接口一致）
    const d1 = month + '-01';
    const _nd = new Date(month + '-01T00:00:00'); _nd.setMonth(_nd.getMonth() + 1);
    const d2 = _nd.toLocaleDateString('sv-SE');
    const fromMs = new Date(d1 + 'T00:00:00+08:00').getTime();
    const toMs = new Date(d2 + 'T00:00:00+08:00').getTime();

    // 社团过滤：先把 uid 列表取出来，用参数绑定查
    let uidList = null;
      if (union && !uid) {
      try {
        uidList = _unionUids(union).map(Number);
      } catch (e) { uidList = []; }
      if (!uidList.length) uidList = [-1];
    }

    const where = [];
    const args = [fromMs, toMs];
    if (uid) { where.push('anchor_uid=?'); args.push(uid); }
    if (uidList) { where.push('anchor_uid IN (' + uidList.map(function () { return '?'; }).join(',') + ')'); args.push.apply(args, uidList); }
    const w = where.length ? (' AND ' + where.join(' AND ')) : '';

    // 各档条数（按天）
    const sql =
      "SELECT date(ts_ms/1000,'unixepoch','+8 hours') d, " +
      "  SUM(CASE WHEN price < 30 THEN 1 ELSE 0 END) gang, " +
      "  SUM(CASE WHEN price >= 30 AND price < 50 THEN 1 ELSE 0 END) lv30, " +
      "  SUM(CASE WHEN price >= 50 AND price < 100 THEN 1 ELSE 0 END) lv50, " +
      "  SUM(CASE WHEN price >= 100 AND price < 500 THEN 1 ELSE 0 END) lv100, " +
      "  SUM(CASE WHEN price >= 500 AND price < 1000 THEN 1 ELSE 0 END) lv500, " +
      "  SUM(CASE WHEN price >= 1000 AND price < 2000 THEN 1 ELSE 0 END) lv1000, " +
      "  SUM(CASE WHEN price >= 2000 THEN 1 ELSE 0 END) lv2000, " +
      "  SUM(price) amount, " +
      "  SUM(CASE WHEN price < 30 THEN price ELSE 0 END) a_gang, " +
      "  SUM(CASE WHEN price >= 30 AND price < 50 THEN price ELSE 0 END) a_lv30, " +
      "  SUM(CASE WHEN price >= 50 AND price < 100 THEN price ELSE 0 END) a_lv50, " +
      "  SUM(CASE WHEN price >= 100 AND price < 500 THEN price ELSE 0 END) a_lv100, " +
      "  SUM(CASE WHEN price >= 500 AND price < 1000 THEN price ELSE 0 END) a_lv500, " +
      "  SUM(CASE WHEN price >= 1000 AND price < 2000 THEN price ELSE 0 END) a_lv1000, " +
      "  SUM(CASE WHEN price >= 2000 THEN price ELSE 0 END) a_lv2000, " +
      "  COUNT(*) total, " +
      "  COUNT(DISTINCT uid) users " +
      "FROM sc_index WHERE ts_ms>=? AND ts_ms<?" + w +
      " GROUP BY d ORDER BY d";

    let rows = [];
    try { rows = db.prepare(sql).all(...args); } catch (e) { console.log('[sc] ' + e.message); rows = []; }

    return {
      month: month, uid: uid, union: union,
      from: fromMs, to: toMs,
      rows: rows.map(function (r) {
        return {
          day: r.d,
          gang: r.gang || 0, lv30: r.lv30 || 0, lv50: r.lv50 || 0,
          lv100: r.lv100 || 0, lv500: r.lv500 || 0,
          lv1000: r.lv1000 || 0, lv2000: r.lv2000 || 0,
          total: r.total || 0, users: r.users || 0,
          amount: r.amount || 0,
          a_gang: r.a_gang || 0, a_lv30: r.a_lv30 || 0, a_lv50: r.a_lv50 || 0,
          a_lv100: r.a_lv100 || 0, a_lv500: r.a_lv500 || 0,
          a_lv1000: r.a_lv1000 || 0, a_lv2000: r.a_lv2000 || 0
        };
      })
    };
  },

  '/api/analysis/payers': (q) => {
    const month = q.get('month') || localMonth();
    const uid = Number(q.get('uid')) || 0;
    const union = q.get('union') || '';
    const d1 = month + '-01';
    const _nd = new Date(month + '-01T00:00:00'); _nd.setMonth(_nd.getMonth() + 1);
    const d2 = _nd.toLocaleDateString('sv-SE');

    let uids = null;
    if (uid) uids = [uid];
    else if (union) {
      uids = _unionUids(union);
      if (!uids.length) uids = [-1];
    }

    // 分主播/分社团：pay_daily_user 没有主播维度，只能用 pay_daily_stat（同人给多主播付费会重复计）
    if (uids) {
      let rows = [];
      try {
        const ph = uids.map(function () { return '?'; }).join(',');
        rows = db.prepare(
          'SELECT day, SUM(pay_users) AS total, SUM(gift_users) AS gift,' +
          '  SUM(guard_users) AS guard, SUM(sc_users) AS sc' +
          ' FROM pay_daily_stat WHERE day >= ? AND day < ? AND uid IN (' + ph + ')' +
          ' GROUP BY day ORDER BY day'
        ).all(d1, d2, ...uids);
      } catch (e) { console.error('[analysis/payers] 分主播失败:', e.message); }
      return {
        month: month, uid: uid, union: union, mode: 'stat',
        rows: rows.map(function (r) {
          return { day: r.day, total: r.total || 0, gift: r.gift || 0, guard: r.guard || 0, sc: r.sc || 0 };
        })
      };
    }

    // 全站：从位图表去重
    let rows = [];
    try {
      rows = db.prepare(
        'SELECT day,' +
        '  COUNT(DISTINCT uid) AS total,' +
        '  COUNT(DISTINCT CASE WHEN (flags & 2) != 0 THEN uid END) AS gift,' +
        '  COUNT(DISTINCT CASE WHEN (flags & 4) != 0 THEN uid END) AS guard,' +
        '  COUNT(DISTINCT CASE WHEN (flags & 8) != 0 THEN uid END) AS sc' +
        ' FROM pay_daily_user WHERE day >= ? AND day < ? GROUP BY day ORDER BY day'
      ).all(d1, d2);
    } catch (e) { console.error('[analysis/payers] 全站失败:', e.message); }
    return {
      month: month, uid: uid, union: union, mode: 'uniq',
      rows: rows.map(function (r) {
        return { day: r.day, total: r.total || 0, gift: r.gift || 0, guard: r.guard || 0, sc: r.sc || 0 };
      })
    };
  },
  '/api/report/monthly': (q) => {
    const uid = Number(q.get('uid'));
    const month = q.get('month') || localMonth();
    const from = new Date(month + '-01T00:00:00').getTime();
    const d = new Date(from); d.setMonth(d.getMonth() + 1);
    const to = d.getTime();

    // 优化：一次查出所有场次，子统计用批量预聚合，避免每场 6 个子查询
    const rows = db.prepare(`
      SELECT l.session_id, l.start_ms, l.end_ms, l.uid,
        COALESCE(l.duration_min, (strftime('%s','now')*1000 - l.start_ms)/60000.0) AS duration_min,
        l.title,
        l.danmaku_count, l.interaction_count, l.pay_user_count,
        l.gift_income, l.guard_income, l.sc_income, l.total_income,
        l.avg_online, l.max_online
      FROM live_session l
      WHERE l.uid=? AND l.start_ms>=? AND l.start_ms<?
        -- 【2026-12-13 修】必须加切点过滤 ——
        --   原来这里不卡 CUTOVER，而 localMonthRows（全站页用）是卡的，
        --   两边口径不一致导致同一个主播在两个页面收入不同（实测示例主播有差异）。
        --   切点前的数据统一用外部数据源外部数据，本地录制那部分不准。
        AND l.start_ms >= ${CUTOVER_MS}
        -- 排除 off- 场次（下播期间的收礼容器）
        AND l.session_id NOT LIKE 'off-%'
        -- 排除「单个付费事件触发的假场次」（早期开播判断不准留下的）
        -- 特征：弹幕 0 + 互动 0 + 只有 1 条付费事件
        AND NOT (l.danmaku_count = 0 AND l.interaction_count = 0)
      ORDER BY l.start_ms DESC`).all(uid, from, to);

    // 批量聚合礼物计数
    // 【2026-12-10】原来查 danmaku 表（v2 里已改名为 danmaku_deprecated 且为空），
    // 改成直接读 dm_session_stat 的已算好的数字，不再扫明细。
    const giftCounts = {};
    for (const r of db.prepare(`
      SELECT sm.session_id,
        CASE WHEN st.gift_income  > 0 THEN 2 END AS t2,
        CASE WHEN st.guard_income > 0 THEN 3 END AS t3,
        CASE WHEN st.sc_income    > 0 THEN 4 END AS t4
      FROM session_map sm JOIN dm_session_stat st ON st.skey = sm.skey
      JOIN live_session l ON l.session_id = sm.session_id
      WHERE l.uid=? AND l.start_ms>=? AND l.start_ms<? AND l.session_id NOT LIKE 'off-%'`).all(uid, from, to)) {
      const o = {};
      if (r.t2) o[2] = 1;
      if (r.t3) o[3] = 1;
      if (r.t4) o[4] = 1;
      giftCounts[r.session_id] = o;
    }
    // 批量聚合同接（按场次时间范围匹配）
    const snaps = db.prepare('SELECT ts_ms, online_count, watched FROM snapshot WHERE uid=? AND ts_ms>=? AND ts_ms<? ORDER BY ts_ms').all(uid, from, to + 86400000);
    for (const row of rows) {
      const e = row.end_ms || Date.now();
      let sum = 0, cnt = 0, mx = 0, watched = 0;
      for (const sn of snaps) {
        if (sn.ts_ms >= row.start_ms && sn.ts_ms <= e) {
          if (sn.online_count > 0) { sum += sn.online_count; cnt++; if (sn.online_count > mx) mx = sn.online_count; }
          if (sn.watched > watched) watched = sn.watched;
        }
      }
      // [2026-12-17] 优先用录制器写入的同接时间积分结果；没有才退回快照平均
      if (!(row.avg_online > 0)) row.avg_online = cnt ? Math.round(sum / cnt) : 0;
      if (!(row.max_online > 0)) row.max_online = mx;
      row.watched = watched;
      const gc = giftCounts[row.session_id] || {};
      row.gift_count = gc[2] || 0;
      row.guard_count = gc[3] || 0;
      row.sc_count = gc[4] || 0;
    }

    const sum = rows.reduce((a, r) => {
      a.sessions++;
      a.duration += r.duration_min || 0;
      a.danmaku += r.danmaku_count || 0;
      a.gift += r.gift_income || 0;
      a.guard += r.guard_income || 0;
      a.sc += r.sc_income || 0;
      a.total += r.total_income || 0;
      a.pay += r.pay_user_count || 0;
      return a;
    }, { sessions: 0, duration: 0, danmaku: 0, gift: 0, guard: 0, sc: 0, total: 0, pay: 0 });

    // 【2026-12-13 修】弹幕构成（按观众牌籍分）—— 主播详情页读这几个字段，
    //   但这里从来没调用过 getDmStat()，sum 里根本没有这个键 →
    //   前端 d.sum.dm_captain 拿到 undefined 当 0 → 算出「无灯牌 = 总数 - 0 - 0 - 0 - 0」
    //   → 弹幕构成永远 100% 无灯牌（单场详情页是实时算的，所以那边对）。
    //   getDmStat 查 dm_daily_stat，数据本身是对的（全库 12 月：舰长 77 万 / 提督 22 万 / 总督 1.4 万 / 仅牌子 88 万）。
    try {
      const _ds = getDmStat(uid, month);
      sum.dm_captain    = _ds.dm_captain    || 0;
      sum.dm_admiral    = _ds.dm_admiral    || 0;
      sum.dm_governor   = _ds.dm_governor   || 0;
      sum.dm_normal     = _ds.dm_normal     || 0;
      sum.dm_medal_only = _ds.dm_medal_only || 0;
      sum.speakers      = _ds.speakers      || 0;
    } catch (e) {
      sum.dm_captain = 0; sum.dm_admiral = 0; sum.dm_governor = 0;
      sum.dm_normal = 0; sum.dm_medal_only = 0; sum.speakers = 0;
    }

    // 【2026-12-13 修】补上「下播期间」的流水（off- 场次）
    //   下播后收到的礼物/舰长挂在 off-<uid>-<日期> 这个容器场次上。
    //   主查询为了「场次列表」把这些排除了，但金额必须计入总流水 ——
    //   否则明细页会比全站页少算（实测示例主播 12 月少 ￥…）。
    //   全站页（localMonthRows）是包含 off- 的，两边必须一致。
    try {
      const offRows = db.prepare(
        "SELECT COALESCE(SUM(COALESCE(st.gift_income,  l.gift_income ,0)),0) gift," +
        "       COALESCE(SUM(COALESCE(st.guard_income, l.guard_income,0)),0) guard," +
        "       COALESCE(SUM(COALESCE(st.sc_income,    l.sc_income   ,0)),0) sc," +
        "       COALESCE(SUM(COALESCE(st.total_income, l.total_income,0)),0) total" +
        "  FROM live_session l LEFT JOIN session_map sm ON sm.session_id=l.session_id" +
        "  LEFT JOIN dm_session_stat st ON st.skey=sm.skey" +
        " WHERE l.uid=? AND l.start_ms>=? AND l.start_ms<? AND l.session_id LIKE 'off-%'" +
        "   AND l.start_ms >= " + CUTOVER_MS
      ).get(uid, from, to);
      if (offRows && (offRows.total || offRows.gift || offRows.guard || offRows.sc)) {
        sum.gift += offRows.gift || 0;
        sum.guard += offRows.guard || 0;
        sum.sc += offRows.sc || 0;
        sum.total += offRows.total || 0;
        sum.offline_income = Math.round((offRows.total || 0) * 100) / 100;  // 单独标记，前端可提示
      } else {
        sum.offline_income = 0;
      }
    } catch (e) { sum.offline_income = 0; }

    // 【2026-12-13 新增】外部月表兜底（和 monthBoard 第 1200 行同一套逻辑）
    //   有些主播整月没有真实直播场次，但下播期间仍收到舰长续费/礼物 ——
    //   这类人只有 external_stats（月表）里有数，本地一场都没有。
    //   不加这段的话，主播详情页会比「主播总览」少算（实测 12 月有 11 位，
    //   合计约 ￥…，如 某主播 详情页 ￥…vs 总览 ￥…）。
    //   ⚠️ 只补「切点前」那部分（× preRatio），切点后的已经由本地 off- 覆盖，避免重复。

    // 【2026-12-13 新增】盲盒：盒数 + 观众盈亏，按切点合并外部 + 本地
    //   和 /api/rank、/api/board 用同一套口径：
    //     · 切点前（< CUTOVER_MS）：ext_session.blind_box_count / blind_box_profit
    //     · 切点后（>= CUTOVER_MS）：本地 blind_box（box_num 是展开后的盒数，profit_yuan 是观众盈亏）
    //   ⚠️ blind_box.uid 是「送礼观众」，要经 session_id 关联到本主播。
    sum.box_count = 0;
    sum.box_profit = 0;
    try {
      // 1) 外部：切点之前那部分
      const _exTo = Math.min(to, CUTOVER_MS);
      if (_exTo > from) {
        const ch3 = db.prepare('SELECT uname FROM channel WHERE uid=?').get(uid);
        const ns3 = ch3 ? nameVariants(ch3.uname) : [];
        if (ns3.length) {
          const ph3 = ns3.map(() => '?').join(',');
          const exb = db.prepare(
            'SELECT COALESCE(SUM(blind_box_count),0) boxes, COALESCE(SUM(blind_box_profit),0) profit' +
            ' FROM ext_session WHERE 1=1' +
            ' AND anchor_name IN (' + ph3 + ') AND start_time>=? AND start_time<?'
          ).get(...ns3, localStampStr(from), localStampStr(_exTo));
          sum.box_count += exb.boxes || 0;
          sum.box_profit += exb.profit || 0;
        }
      }
      // 2) 本地：切点之后那部分
      const _locFrom = Math.max(from, CUTOVER_MS);
      if (to > _locFrom) {
        const locb = db.prepare(
          'SELECT COALESCE(SUM(bb.box_num),0) boxes, COALESCE(SUM(bb.profit_yuan),0) profit' +
          ' FROM blind_box bb JOIN live_session l ON l.session_id = bb.session_id' +
          ' WHERE l.uid=? AND bb.ts_ms>=? AND bb.ts_ms<?'
        ).get(uid, _locFrom, to);
        sum.box_count += locb.boxes || 0;
        sum.box_profit += locb.profit || 0;
      }
      sum.box_profit = Math.round(sum.box_profit * 100) / 100;
    } catch (e) { console.warn('[report/monthly] 盲盒统计失败:', e.message); }

    // 【2026-12-13 新增】流水集中度（Top1/5/10/1% 付费占比）
    //   数据来自 pay_concentration 表，由 tools/calc-pay-concentration.js 每天批量算。
    //   ⚠️ 不实时算：解码整月 dm_blob 单主播要 400ms 以上，放接口里会超时。
    //   ⚠️ 只统计真实直播场次，下播（off-）流水不纳入。
    try {
      const pc = db.prepare('SELECT * FROM pay_concentration WHERE uid=? AND month=?').get(uid, month);
      if (pc) {
        sum.concentration = {
          total: pc.total_income, payers: pc.payers,
          top1: pc.top1_pct, top5: pc.top5_pct, top10: pc.top10_pct, top1pct: pc.top1pct_pct,
          top1_amt: pc.top1_amt, top5_amt: pc.top5_amt, top10_amt: pc.top10_amt, top1pct_amt: pc.top1pct_amt,
          top1pct_n: pc.top1pct_n,
          sessions: pc.sessions, partial: pc.partial,
          computed_ms: pc.computed_ms
        };
      } else {
        sum.concentration = null;   // 还没算过
      }
    } catch (e) { sum.concentration = null; }
    try {
      const g = db.prepare('SELECT guard_1, guard_2, guard_3 FROM fans_daily WHERE uid=? ORDER BY date DESC LIMIT 1').get(uid);
      sum.guard_1 = g ? (g.guard_1 || 0) : 0;   // 总督
      sum.guard_2 = g ? (g.guard_2 || 0) : 0;   // 提督
      sum.guard_3 = g ? (g.guard_3 || 0) : 0;   // 舰长
    } catch (e) { sum.guard_1 = sum.guard_2 = sum.guard_3 = 0; }

    // 12 月之前：本地已归档，用外部数据源的场次表补
    // 跨月/历史补数：本地缺的日期用外部数据源场次补（幂等，可重复执行）
    {
      const ch2 = db.prepare('SELECT uname FROM channel WHERE uid=?').get(uid);
      const ns = ch2 ? nameVariants(ch2.uname) : [];
      if (ns.length) {
        const covered = new Set();
        // 【2026-12-13 修】covered 也要卡切点 ——
        //   同 monthBoard 那个坑：如果切点前的本地场次把日期标成「已覆盖」，
        //   外部数据源的外部数据就补不进来了，那几天会凭空消失。
        for (const x of db.prepare("SELECT DISTINCT date(start_ms/1000,'unixepoch','localtime') d FROM live_session WHERE uid=? AND start_ms>=? AND start_ms<? AND start_ms>=" + CUTOVER_MS + " AND session_id NOT LIKE 'off-%'").all(uid, from, to)) covered.add(x.d);

        const ph = ns.map(() => '?').join(',');
        const extQ = "SELECT start_time, end_time, title, duration_min, danmaku_count, " +
          "gift, guard, super_chat, total_revenue, avg_concurrency, max_concurrency " +
          "FROM ext_session WHERE anchor_name IN (" + ph + ") " +
          "AND start_time>=? AND start_time<? ORDER BY start_time";
        const ext = db.prepare(extQ).all(...ns, localStampStr(from), localStampStr(to));

        let added = 0;
        const addSum = { sessions:0, duration:0, danmaku:0, gift:0, guard:0, sc:0, total:0, pay:0 };
        for (const e of ext) {
          const day = e.start_time.slice(0, 10);
          if (covered.has(day)) continue;
          const r2 = {
            index: rows.length + added + 1,
            start_ms: new Date(e.start_time.replace(' ', 'T') + '+08:00').getTime(),
            end_ms: e.end_time ? new Date(e.end_time.replace(' ', 'T') + '+08:00').getTime() : null,
            title: e.title || '',
            duration_min: e.duration_min || 0,
            danmaku_count: e.danmaku_count || 0,
            interaction_count: 0,
            gift_income: e.gift || 0, guard_income: e.guard || 0, sc_income: e.super_chat || 0,
            total_income: e.total_revenue || 0,
            pay_user_count: 0,
            avg_online: e.avg_concurrency || 0, max_online: e.max_concurrency || 0,
            gift_count: 0, guard_count: 0, sc_count: 0,
            src: 'ext'
          };
          // 【2026-12-13 新增】给切点前的外部场次「挂上」本地场次的 session_id，
          //   让它们也能点开看弹幕明细（本地归档块是完整的）。
          //   ⚠️ 只在切点前做：切点后的场次本地有完整数据，走自己的记录，不需要挂。
          //   ⚠️ 匹配用「同一天 + 开始时间差 ≤ 10 分钟」，实测 188 场里 178 场能匹配上。
          //     匹配不上就不挂，保持原来的「点不开 + 提示」，不会瞎跳。
          if (r2.start_ms < CUTOVER_MS) {
            try {
              const _d = new Date(r2.start_ms);
              const _d0 = new Date(_d.getFullYear(), _d.getMonth(), _d.getDate()).getTime();
              const _d1 = _d0 + 86400000;
              const cand = db.prepare(
                "SELECT session_id, start_ms FROM live_session" +
                " WHERE uid=? AND start_ms>=? AND start_ms<? AND session_id NOT LIKE 'off-%'"
              ).all(uid, _d0 - 600000, _d1 + 600000);
              let best = null, bestDiff = Infinity;
              for (const c2 of cand) {
                const diff = Math.abs(Number(c2.start_ms) - r2.start_ms);
                if (diff <= 600000 && diff < bestDiff) { best = c2; bestDiff = diff; }
              }
              if (best) {
                r2.session_id = best.session_id;   // 前端据此判断「能点开」
                r2.local_sid = best.session_id;
                r2.has_local_detail = 1;
              }
            } catch (e2) { /* 挂不上就保持不可点 */ }
          }
          rows.push(r2);
          added++;
          addSum.sessions++; addSum.duration += r2.duration_min;
          addSum.danmaku += r2.danmaku_count;
          addSum.gift += r2.gift_income; addSum.guard += r2.guard_income;
          addSum.sc += r2.sc_income; addSum.total += r2.total_income;
        }
        if (added) {
          rows.sort((a, b) => a.start_ms - b.start_ms);
          for (const k2 of Object.keys(addSum)) sum[k2] += addSum[k2];
        }
    sum.ext_month_fill = 0;
    try {
      // 【判据】只看「本地真实直播场次」，不能看外部补进来的 ——
      //   外部场次的 duration_min 也有值，会把 hasRealSessions 误判成 true，
      //   兜底就被跳过了（踩过：某主播 只补了 ext_session 的 ￥…，没补到月表的 ￥…）。
      const hasRealSessions = rows.some(r => (r.src !== 'ext') && ((r.duration_min || 0) > 0 || (r.danmaku_count || 0) > 0));
      if (!hasRealSessions) {
        const monthKey = month.replace('-', '');
        const _mS = from;
        const _mE = to;
        const _preEnd = Math.min(_mE, CUTOVER_MS);
        const preRatio = (_mE > _mS) ? Math.max(0, Math.min(1, (_preEnd - _mS) / (_mE - _mS))) : 0;
        const ch4 = db.prepare('SELECT uname FROM channel WHERE uid=?').get(uid);
        if (ch4 && preRatio > 0) {
          // 名字可能有多写法，逐个试
          let es = null;
          for (const nm of (nameVariants ? nameVariants(ch4.uname) : [ch4.uname])) {
            es = db.prepare('SELECT revenue, gift, guard, super_chat, danmaku_total FROM external_stats WHERE month=? AND anchor_name=?').get(monthKey, nm);
            if (es) break;
          }
          if (es && Number(es.revenue) > 0) {
            // 【口径对齐】和 monthBoard 第 1200 行保持一致：
            //   这类主播本地只有 off- 收入、没有真实场次，月表明显更全，
            //   所以直接用月表整月值（不乘 preRatio），只补差额部分。
            // 【算法】月表值 = 最终应有值，用「差额补足」而不是「累加」，
            //   否则会把已经算过的 off- 再加一遍（踩过：某主播 变成 ￥1,306 而非 ￥944）。
            const target = Number(es.revenue) || 0;
            const gap = Math.max(0, target - (sum.total || 0));
            // 【条件】和 monthBoard 第 1200 行完全对齐：
            //   ① 本地有 off- 收入但没有真实直播场次（hours === 0）
            //   ② 月表金额显著更大（> 当前值）
            //   两个都满足才覆盖，否则保持原样 —— 否则会把已有真实流水的场次改高。
            // 【与 monthBoard 完全对齐】只看「本地真实直播时长」——
            //   外部场次（src='ext'）的时长不算，本月没有一场真正的本地直播才兜底。
            //   （踩过：某主播 外部 64 分钟、某主播 外部 421 分钟，
            //     如果把它们算进「有真实直播」就永远不兜底，月表 ￥…/ ￥…用不上）
            const localRealMin = rows.filter(r => r.src !== 'ext').reduce((a, r) => a + (r.duration_min || 0), 0);
            if (gap > 0.01 && localRealMin === 0 && target > (sum.total || 0)) {
              sum.gift  = Math.max(sum.gift  || 0, Number(es.gift)       || 0);
              sum.guard = Math.max(sum.guard || 0, Number(es.guard)      || 0);
              sum.sc    = Math.max(sum.sc    || 0, Number(es.super_chat) || 0);
              sum.total = target;
              sum.ext_month_fill = Math.round(gap * 100) / 100;
              sum.ext_month_src = 'external_stats 月表兜底';
            }
          }
        }
      }
    } catch (e) { sum.ext_month_fill = 0; }
      }
    }

    return { month, rows, sum, dataSource: 'local' };
  },

  // ===== 单日明细（跨日场次按天切片）=====
  // 跨日直播：一场直播跨了 00:00，会同时出现在两天的日报里
  // 每天的数据只统计该时间段内的弹幕/时长，用 overlap 标记
  '/api/report/day': (q) => {
    const day = q.get('day') || toLocalDay(Date.now());
    const uid = Number(q.get('uid')) || 0;
    const ck = 'day:' + day + ':' + uid;
    const hit = CACHE.get(ck);
    if (hit && Date.now() - hit.t < 180000) return cacheGet(hit);

    const [yy, mm, dd] = day.split('-').map(Number);
    const dayStart = new Date(yy, mm - 1, dd, 0, 0, 0).getTime();
    const dayEnd = new Date(yy, mm - 1, dd + 1, 0, 0, 0).getTime();
    const NOW = Date.now();

    const cond = uid > 0 ? ' AND l.uid=?' : '';

    // ===== 第 1 步：只查场次，不带任何子查询（很快）=====
    // 原来每条场次有 7 个相关子查询，70 场 = 490 次子查询，要 13 秒
    const sessions = db.prepare(`
      SELECT l.session_id, l.uid, c.uname, c.face_url,
        l.start_ms, l.end_ms, l.status, l.title, l.area,
        l.danmaku_count AS total_danmaku,
        l.total_income AS total_revenue
      FROM live_session l
      LEFT JOIN channel c ON c.uid = l.uid
      WHERE date(l.start_ms/1000,'unixepoch','localtime') = ?${cond}
        -- 排除 off- 场次：那不是直播，只是「下播期间收礼物的容器」
        -- 它的收入会单独计入当日总额，但不算一场直播
        AND l.session_id NOT LIKE 'off-%'
        -- 排除「单个付费事件触发的假场次」（弹幕0+互动0）
        AND NOT (l.danmaku_count = 0 AND l.interaction_count = 0)
      ORDER BY l.start_ms DESC`).all(
      day,
      ...(uid > 0 ? [uid] : [])
    );

    if (!sessions.length) return { day, uid, rows: [], total: 0 };

    // ===== 第 2 步：整场计算（不再按天切段）=====
    // 口径改变：跨日直播整场归到开播那天
    for (const r of sessions) {
      r.seg_start = r.start_ms;
      r.seg_end = r.end_ms || NOW;
      r.seg_minutes = Math.max(0, (r.seg_end - r.seg_start) / 60000);
      r.cross_day = (new Date(r.start_ms).toDateString() !== new Date(r.end_ms || NOW).toDateString()) ? 1 : 0;
    }

    // ===== 第 3 步：一次 GROUP BY 拿到所有场次的弹幕统计 =====
    const sids = sessions.map(r => r.session_id);
    const ph = sids.map(() => '?').join(',');
    const statsMap = new Map();
    // v2 没有 danmaku 明细表，先用 live_session 已有的统计兜底，
    // 下面从块里算出来的如果有值会覆盖它
    const lsStat = new Map();
    for (const r of db.prepare(
      'SELECT session_id, danmaku_count, interaction_count, pay_user_count, total_income' +
      ' FROM live_session WHERE session_id IN (' + ph + ')').all(...sids)) {
      lsStat.set(r.session_id, r);
    }

    // 【2026-12-13 修】原来查 `danmaku` 表（v2 里不存在，必然抛异常），
    //   然后靠下面 live_session 兜底 —— 但 live_session.interaction_count 只算进房(type=5)，
    //   少了点赞；实测同一场 50,616 vs 54,713，差 4,097。
    //   改用归档时算好的 dm_session_stat（v2 的准确口径），一步到位。
    let _dmRows1 = [];
    try { _dmRows1 = db.prepare(`
      SELECT m.session_id,
        COALESCE(st.interact_count,0) AS interaction,
        COALESCE(st.danmaku_count,0)  AS danmaku_only,
        COALESCE(st.danmaku_count,0)  AS dm_all,
        COALESCE(st.gift_income,0) + COALESCE(st.guard_income,0) + COALESCE(st.sc_income,0) AS revenue
      FROM session_map m
      JOIN dm_session_stat st ON st.skey = m.skey
      WHERE m.session_id IN (${ph})`).all(...sids); } catch (e) { _dmRows1 = []; }
    for (const x of _dmRows1) {
      statsMap.set(x.session_id, x);
    }
    // v2：danmaku 表是空的，上面查不到就退回 live_session 的统计字段
    for (const sid2 of sids) {
      const cur2 = statsMap.get(sid2);
      const ls2 = lsStat.get(sid2);
      if (!ls2) continue;
      if (!cur2) {
        statsMap.set(sid2, { session_id: sid2, interaction: ls2.interaction_count || 0,
                             danmaku_only: Math.max(0, (ls2.danmaku_count || 0)),
                             dm_all: ls2.danmaku_count || 0,
                             revenue: ls2.total_income || 0 });
      } else if (!cur2.dm_all && !cur2.revenue) {
        cur2.dm_all = ls2.danmaku_count || 0;
        cur2.danmaku_only = cur2.dm_all;
        cur2.interaction = ls2.interaction_count || 0;
        cur2.revenue = ls2.total_income || 0;
      }
    }

    // 付费人数（去重舰长重复）
    // 【2026-12-13 修】原来查 `danmaku` 表（不存在，必抛异常），靠下面 live_session 兜底。
    //   实测两者的 pay_user_count 与 dm_session_stat.payer_count 完全一致，
    //   直接用归档时去重算好的 dm_session_stat，省掉一次失败的 prepare + 一次兜底循环。
    const payerMap = new Map();
    let _payRows = [];
    try { _payRows = db.prepare(`
      SELECT m.session_id, COALESCE(st.payer_count,0) AS payers
      FROM session_map m
      JOIN dm_session_stat st ON st.skey = m.skey
      WHERE m.session_id IN (${ph})`).all(...sids); } catch (e) { _payRows = []; }
    for (const x of _payRows) {
      payerMap.set(x.session_id, x.payers);
    }

    // v2 兜底：danmaku 表空，付费人数退回 live_session.pay_user_count
    for (const sid3 of sids) {
      if (!payerMap.has(sid3) || !payerMap.get(sid3)) {
        const ls3 = lsStat.get(sid3);
        if (ls3) payerMap.set(sid3, ls3.pay_user_count || 0);
      }
    }

    // ===== 第 4 步：同接（一次 GROUP BY）=====
    // 同接：按各场次自己的时段取，逐场查（场次数不多，可接受）
    const onlineMap = new Map();
    const snapStmt = db.prepare(`SELECT MAX(online_count) AS peak_online,
        AVG(NULLIF(online_count,0)) AS avg_online
      FROM snapshot WHERE uid = ? AND ts_ms >= ? AND ts_ms < ?`);
    for (const r of sessions) {
      const x = snapStmt.get(r.uid, r.start_ms, r.end_ms || NOW);
      if (x) onlineMap.set(r.session_id, x);
    }

    // ===== 组装 =====
    const out = sessions.map(r => {
      const st = statsMap.get(r.session_id) || {};
      const on = onlineMap.get(r.session_id) || {};
      return {
        session_id: r.session_id, uid: r.uid, uname: r.uname, face_url: r.face_url,
        start_ms: r.start_ms, end_ms: r.end_ms, status: r.status,
        title: r.title, area: r.area,
        total_danmaku: r.total_danmaku, total_revenue: r.total_revenue,
        cross_day: r.cross_day,
        seg_start: r.seg_start, seg_end: r.seg_end, seg_minutes: r.seg_minutes,
        seg_danmaku: st.dm_all || 0,
        seg_interaction: st.interaction || 0,
        seg_danmaku_only: st.danmaku_only || 0,
        seg_payers: payerMap.get(r.session_id) || 0,
        seg_revenue: Math.round((st.revenue || 0) * 100) / 100,
        peak_online: on.peak_online || 0,
        avg_online: on.avg_online || 0
      };
    });

    // ===== 下播期间流水（off- 场次）=====
    // 这不是直播，只是「主播下播后观众还在送礼」的容器
    // 不计入场次和时长，但收入必须算进当日总额
    let offIncome = 0, offCount = 0;
    try {
      const offRow = db.prepare(`SELECT COUNT(*) n, COALESCE(SUM(total_income),0) rev
        FROM live_session
        WHERE date(start_ms/1000,'unixepoch','localtime') = ?
          AND session_id LIKE 'off-%'${uid > 0 ? ' AND uid=?' : ''}`)
        .get(...(uid > 0 ? [day, uid] : [day]));
      offIncome = offRow.rev || 0;
      offCount = offRow.n || 0;
    } catch (e) {}

    // 汇总（前端卡片要用）
    const sum = {
      sessions: out.length,
      minutes: out.reduce((a, r) => a + (r.seg_minutes || 0), 0),
      danmaku: out.reduce((a, r) => a + (r.seg_danmaku_only || 0), 0),
      events: out.reduce((a, r) => a + (r.seg_interaction || 0), 0),
      payers: out.reduce((a, r) => a + (r.seg_payers || 0), 0),
      revenue: Math.round((out.reduce((a, r) => a + (r.seg_revenue || 0), 0) + offIncome) * 100) / 100,
      off_income: Math.round(offIncome * 100) / 100,   // 单独标出来
      off_count: offCount
    };

    const result = { day, uid, rows: out, total: out.length, sum };
    cacheSet(ck, { t: Date.now(), v: result });
    return result;
  },

  // 每日场次统计（供主播日报的日期条用）
  // 【2026-12-13 修】金额口径原来不含下播期间收入（`NOT LIKE 'off-%'`），
  //   与 /api/report/day 差 ￥…（实测 12-11：day=￥…/ days=￥…）。
  //   现在拆成两个口径，一次查询同时给出：
  //     sessions / danmaku  —— 只算真实直播场次（off- 不是一场直播）
  //     revenue             —— **含** off- 的下播期间收入（真实收入，必须计入）
  //   金额取 COALESCE(st.total_income, l.total_income) —— 与全站口径一致
  //   （live_session 对 off- 场次的金额是滞后的，实测 12-12 有 30 场不一致、差 ￥…）。
  '/api/report/days': (q) => {
    const limit = Math.min(Number(q.get('limit')) || 60, 400);
    const uid = Number(q.get('uid')) || 0;
    const cond = uid > 0 ? ' AND l.uid=?' : '';
    const rows = db.prepare(`SELECT date(l.start_ms/1000,'unixepoch','localtime') AS day,
        SUM(CASE WHEN l.session_id NOT LIKE 'off-%' THEN 1 ELSE 0 END) AS sessions,
        COALESCE(SUM(CASE WHEN l.session_id NOT LIKE 'off-%' THEN l.danmaku_count ELSE 0 END),0) AS danmaku,
        COALESCE(SUM(COALESCE(st.total_income, l.total_income, 0)),0) AS revenue
      FROM live_session l
      LEFT JOIN session_map m  ON m.session_id = l.session_id
      LEFT JOIN dm_session_stat st ON st.skey = m.skey
      WHERE NOT (COALESCE(l.total_income,0) = 0 AND COALESCE(l.danmaku_count,0) = 0
                 AND COALESCE(l.interaction_count,0) = 0 AND COALESCE(st.total_income,0) = 0)${cond}
      GROUP BY day ORDER BY day DESC LIMIT ?`).all(...(uid > 0 ? [uid, limit] : [limit]));
    return rows;
  },

  // 付费日报（替代原粉丝日报）
  '/api/report/pay': (q) => {
    const rg = parseRange(q, 7);
    // 排序：默认按粉丝团人数降序
    const by = q.get('by') || 'fans_medal';
    // 结果缓存 120 秒（首次要 850ms，主要是 fans_medal 的 GROUP BY）
    const payCk = 'pay:' + [rg.from, rg.to, by, q.get('dir') || '', q.get('day') || ''].join(':');
    const payHit = CACHE.get(payCk);
    if (payHit && Date.now() - payHit.t < 120000) return cacheGet(payHit);
    const dir = (q.get('dir') || 'desc') === 'asc' ? 'ASC' : 'DESC';
    const ALLOW = ['fans_medal','pay_users','gift_users','gift_cnt','guard_users','guard_lv1','guard_lv2','guard_lv3','sc_users','sc_cnt','gang_cnt','day'];
    const sortKey = ALLOW.includes(by) ? by : 'fans_medal';
    const day = q.get('day') || '';
    let d1, d2;
    if (day) { d1 = day; d2 = day; }
    else {
      d1 = toLocalDay(rg.from);
      d2 = toLocalDay(rg.to - 1);
    }

    // 粉丝团人数：10 万行的 GROUP BY，一天才变一次 → 缓存 10 分钟
    const fmck = 'fmMap';
    const fmhit = CACHE.get(fmck);
    let fmMap;
    if (fmhit && Date.now() - fmhit.t < 600000) {
      fmMap = cacheGet(fmhit);
    } else {
      fmMap = {};
      for (const x of db.prepare('SELECT target_uid, COUNT(*) n FROM fan_medal_member GROUP BY target_uid').all()) {
        fmMap[x.target_uid] = x.n;
      }
      cacheSet(fmck, { t: Date.now(), v: fmMap });
    }

    // 口径：按「开播时间」归属（跨日直播整场算开播那天）
    // 数据源：pay_daily_stat 预聚合表（每天凌晨算好），避免每次切换时间都扫 200 万行
    let rows = db.prepare(`
      SELECT day, uid, gift_users, gift_cnt, guard_users,
        COALESCE(guard_cnt, guard_users) AS guard_cnt,
        guard_lv1, guard_lv2, guard_lv3,
        sc_users, sc_cnt, gang_users, gang_cnt, pay_users
      FROM pay_daily_stat
      WHERE day >= ? AND day <= ?
      ORDER BY day DESC, pay_users DESC`).all(d1, d2);

    // pay_daily_stat 是凌晨批量生成的，当天的还没有
    // 这里实时补算「预聚合表最新一天之后」的数据
    try {
      const latest = db.prepare('SELECT MAX(day) d FROM pay_daily_stat').get();
      const startDay = (latest && latest.d) ? latest.d : '1970-01-01';
      if (d2 > startDay) {
        const s0 = new Date(startDay + 'T00:00:00').getTime() + 86400000;
        const s1 = new Date(d2 + 'T00:00:00').getTime() + 86400000;
        const live = db.prepare(`
          SELECT date(l.start_ms/1000,'unixepoch','localtime') day, l.uid,
            COUNT(DISTINCT CASE WHEN dd.type=2 THEN dd.uid END) gift_users,
            COUNT(CASE WHEN dd.type=2 THEN 1 END) gift_cnt,
            COUNT(DISTINCT CASE WHEN dd.type=3 THEN dd.uid END) guard_users,
            COUNT(CASE WHEN dd.type=3 THEN 1 END) guard_cnt,
            COUNT(CASE WHEN dd.type=3 AND CAST(json_extract(dd.extra,'$.guard_level') AS INTEGER)=1 THEN 1 END) guard_lv1,
            COUNT(CASE WHEN dd.type=3 AND CAST(json_extract(dd.extra,'$.guard_level') AS INTEGER)=2 THEN 1 END) guard_lv2,
            COUNT(CASE WHEN dd.type=3 AND CAST(json_extract(dd.extra,'$.guard_level') AS INTEGER)=3 THEN 1 END) guard_lv3,
            COUNT(DISTINCT CASE WHEN dd.type=4 THEN dd.uid END) sc_users,
            COUNT(CASE WHEN dd.type=4 THEN 1 END) sc_cnt,
            COUNT(DISTINCT CASE WHEN dd.type=4 AND CAST(json_extract(dd.extra,'$.price') AS REAL)<30 THEN dd.uid END) gang_users,
            COUNT(CASE WHEN dd.type=4 AND CAST(json_extract(dd.extra,'$.price') AS REAL)<30 THEN 1 END) gang_cnt,
            COUNT(DISTINCT dd.uid) pay_users
          -- 【2026-12-11 修】dm_hot 没有 session_id 列，只有 skey。
          -- 必须经 session_map 才能拿到 session_id，否则报
          -- "no such column: dd.session_id"，补算永远失败。
          FROM dm_hot dd
            JOIN session_map sm ON sm.skey = dd.skey
            JOIN live_session l ON l.session_id = sm.session_id
          WHERE dd.ts_ms>=? AND dd.ts_ms<? AND dd.type IN (2,3,4)
            AND l.session_id NOT LIKE 'off-%'
          GROUP BY day, l.uid`).all(s0, s1);
        const seen = new Set(rows.map(r => r.day + ':' + r.uid));
        for (const r of live) if (!seen.has(r.day + ':' + r.uid)) rows.push(r);
        rows.sort((a, b) => a.day < b.day ? 1 : a.day > b.day ? -1 : (b.pay_users || 0) - (a.pay_users || 0));

        // 写回表：让后续查询（含 freshness 的 pay_day）能反映最新日期
        try {
          const insPay = db.prepare(`INSERT INTO pay_daily_stat
            (day, uid, gift_users, gift_cnt, guard_users, guard_cnt,
             guard_lv1, guard_lv2, guard_lv3, sc_users, sc_cnt,
             gang_users, gang_cnt, pay_users)
            VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)
            ON CONFLICT(day, uid) DO UPDATE SET
              gift_users=excluded.gift_users, gift_cnt=excluded.gift_cnt,
              guard_users=excluded.guard_users, guard_cnt=excluded.guard_cnt,
              guard_lv1=excluded.guard_lv1, guard_lv2=excluded.guard_lv2, guard_lv3=excluded.guard_lv3,
              sc_users=excluded.sc_users, sc_cnt=excluded.sc_cnt,
              gang_users=excluded.gang_users, gang_cnt=excluded.gang_cnt,
              pay_users=excluded.pay_users`);
          db.exec('BEGIN');
          for (const r of live) {
            insPay.run(r.day, r.uid, r.gift_users || 0, r.gift_cnt || 0, r.guard_users || 0, r.guard_cnt || 0,
              r.guard_lv1 || 0, r.guard_lv2 || 0, r.guard_lv3 || 0, r.sc_users || 0, r.sc_cnt || 0,
              r.gang_users || 0, r.gang_cnt || 0, r.pay_users || 0);
          }
          db.exec('COMMIT');
        } catch (e2) { try { db.exec('ROLLBACK'); } catch (e3) {} }
      }
    } catch (e) { console.error('[pay] 实时补算失败:', e.message); }

    const chMap = {};
    for (const c of db.prepare('SELECT uid, uname FROM channel WHERE COALESCE(hidden,0)=0').all()) chMap[c.uid] = c.uname;

    const out = rows.map(r => ({
      day: r.day, uid: r.uid,
      uname: chMap[r.uid] || ('UID ' + r.uid),
      fans_medal: fmMap[r.uid] || 0,
      gift_users: r.gift_users, guard_users: r.guard_users,
      guard_cnt: r.guard_cnt || r.guard_users || 0,
      guard_lv1: r.guard_lv1, guard_lv2: r.guard_lv2, guard_lv3: r.guard_lv3,
      sc_users: r.sc_users, pay_users: r.pay_users,
      gang_users: r.gang_users, gang_cnt: r.gang_cnt,
      gift_cnt: r.gift_cnt, sc_cnt: r.sc_cnt
    }));
    // 去重统计：跨天时同一人只算一次（表格是「按天×主播」分行，汇总要看这个）
    // 【2026-12-11 修】原来这里把区间内所有 dm_blob 解压 + 逐条遍历来算去重人数，
    // 实测 2.2 秒。现在读 pay_daily_user 预聚合表（按「天×用户」存类型位图），
    // 范围去重变成 COUNT(DISTINCT uid) + 索引，毫秒级。
    // 位图：bit0=付费 bit1=礼物 bit2=舰长 bit3=SC bit4=盲盒(SC<30元)
    // 事件次数（非去重）仍取自 pay_daily_stat，避免重复计算。
    let uniq;
    try {
      const cntDistinct = (mask) => db.prepare(
        'SELECT COUNT(DISTINCT uid) n FROM pay_daily_user' +
        ' WHERE day>=? AND day<=? AND (flags & ?) != 0'
      ).get(d1, d2, mask).n;
      const sumCnt = db.prepare(
        'SELECT COALESCE(SUM(gift_cnt),0) gc, COALESCE(SUM(sc_cnt),0) sc,' +
        ' COALESCE(SUM(gang_cnt),0) gnc FROM pay_daily_stat WHERE day>=? AND day<=?'
      ).get(d1, d2);
      uniq = {
        pay_users:   cntDistinct(1),
        gift_users:  cntDistinct(2),
        guard_users: cntDistinct(4),
        sc_users:    cntDistinct(8),
        gang_users:  cntDistinct(16),
        gift_cnt:    sumCnt.gc || 0,
        sc_cnt:      sumCnt.sc || 0,
        gang_cnt:    sumCnt.gnc || 0
      };
    } catch (e) {
      // 表不存在或查询失败时退回空值，不要让整个接口挂掉
      console.error('[pay] 去重统计失败:', e.message);
      uniq = { pay_users: 0, gift_users: 0, guard_users: 0, sc_users: 0, gang_users: 0,
               gift_cnt: 0, sc_cnt: 0, gang_cnt: 0 };
    }

    // 排序（前端点表头切换）
    const cmp = {
      fans_medal: r => r.fans_medal || 0,
      pay_users: r => r.pay_users || 0,
      gift_users: r => r.gift_users || 0,
      gift_cnt: r => r.gift_cnt || 0,
      guard_users: r => r.guard_users || 0,
      guard_lv1: r => r.guard_lv1 || 0,
      guard_lv2: r => r.guard_lv2 || 0,
      guard_lv3: r => r.guard_lv3 || 0,
      sc_users: r => r.sc_users || 0,
      sc_cnt: r => r.sc_cnt || 0,
      gang_cnt: r => r.gang_cnt || 0,
      day: r => String(r.day)
    };
    const get = cmp[sortKey] || cmp.fans_medal;
    out.sort((a, b) => {
      const va = get(a), vb = get(b);
      if (typeof va === 'string') return dir === 'ASC' ? va.localeCompare(vb) : vb.localeCompare(va);
      return dir === 'ASC' ? va - vb : vb - va;
    });

    // ===== 按主播汇总（同一主播跨天合并）=====
    const byAnchor = new Map();
    for (const r of out) {
      const k = r.uid;
      if (!byAnchor.has(k)) {
        byAnchor.set(k, {
          uid: r.uid, uname: r.uname,
          days: 0,
          fans_medal: r.fans_medal,
          pay_users: 0, gift_users: 0, gift_cnt: 0,
          guard_users: 0, guard_cnt: 0, guard_lv1: 0, guard_lv2: 0, guard_lv3: 0,
          sc_users: 0, sc_cnt: 0, gang_users: 0, gang_cnt: 0
        });
      }
      const a = byAnchor.get(k);
      a.days++;
      // 人数类不能直接相加（跨天可能同一人），这里用「最大单日」近似
      a.pay_users = Math.max(a.pay_users, r.pay_users || 0);
      a.gift_users = Math.max(a.gift_users, r.gift_users || 0);
      a.guard_users = Math.max(a.guard_users, r.guard_users || 0);
      a.sc_users = Math.max(a.sc_users, r.sc_users || 0);
      a.gang_users = Math.max(a.gang_users, r.gang_users || 0);
      // 次数类可以累加
      a.gift_cnt += r.gift_cnt || 0;
      a.sc_cnt += r.sc_cnt || 0;
      a.gang_cnt += r.gang_cnt || 0;
      // 舰长分级：次数要累加（不是取最新一天）
      a.guard_lv1 += r.guard_lv1 || 0;
      a.guard_lv2 += r.guard_lv2 || 0;
      a.guard_lv3 += r.guard_lv3 || 0;
      a.guard_cnt += r.guard_cnt || 0;
    }
    const anchors = [...byAnchor.values()];

    // 排序
    const ag = {
      fans_medal: r => r.fans_medal || 0,
      pay_users: r => r.pay_users || 0,
      gift_users: r => r.gift_users || 0,
      gift_cnt: r => r.gift_cnt || 0,
      guard_users: r => r.guard_users || 0,
      guard_cnt: r => r.guard_cnt || 0,
      guard_lv1: r => r.guard_lv1 || 0,
      guard_lv2: r => r.guard_lv2 || 0,
      guard_lv3: r => r.guard_lv3 || 0,
      sc_users: r => r.sc_users || 0,
      sc_cnt: r => r.sc_cnt || 0,
      gang_cnt: r => r.gang_cnt || 0,
      day: r => r.days || 0
    };
    const g2 = ag[sortKey] || ag.fans_medal;
    anchors.sort((a, b) => dir === 'ASC' ? g2(a) - g2(b) : g2(b) - g2(a));

    const payRes = { rows: out, anchors, total: out.length,
             anchorTotal: anchors.length,
             from: d1, to: d2, uniq,
             by: sortKey, dir: dir.toLowerCase() };
    cacheSet(payCk, { t: Date.now(), v: payRes });
    return payRes;
  },

  // 批量粉丝日报（保留，供旧页面兼容）
  '/api/report/fans/all': (q) => {
    const rgFrom = Number(q.get('from'));
    const rgTo = Number(q.get('to'));
    const month = q.get('month') || '';
    const day = q.get('day') || '';
    const days = Number(q.get('days')) || 0;
    let where = '', params = [];
    if (rgFrom > 0 && rgTo > rgFrom) {
      where = 'date>=? AND date<=?';
      params = [toLocalDay(rgFrom), toLocalDay(rgTo - 1)];
    } else if (day) { where = 'date=?'; params = [day]; }
    else if (days > 0) { where = 'date>=?'; params = [toLocalDay(Date.now()-days*86400000)]; }
    else if (month) { where = 'date LIKE ?'; params = [month + '%']; }
    else { where = "date >= date('now','localtime','-30 day')"; params = []; }

    const rows = db.prepare(`SELECT f.*, c.uname FROM fans_daily f
      LEFT JOIN channel c ON c.uid = f.uid WHERE ${where}
      ORDER BY f.date DESC, f.uid`).all(...params);
    return { rows, total: rows.length };
  },

  '/api/report/fans': (q) => {
    const uid = Number(q.get('uid'));
    const month = q.get('month') || localMonth();
    const day = q.get('day');
    const days = Number(q.get('days')) || 0;
    const rgFrom = Number(q.get('from'));
    const rgTo = Number(q.get('to'));

    let rows;
    if (rgFrom > 0 && rgTo > rgFrom) {
      const d1 = toLocalDay(rgFrom);
      const d2 = toLocalDay(rgTo - 1);
      rows = db.prepare('SELECT * FROM fans_daily WHERE uid=? AND date>=? AND date<=? ORDER BY date').all(uid, d1, d2);
    } else if (day) {
      rows = db.prepare('SELECT * FROM fans_daily WHERE uid=? AND date=? ORDER BY date').all(uid, day);
    } else if (days > 0) {
      const from = toLocalDay(Date.now() - days * 86400000);
      rows = db.prepare('SELECT * FROM fans_daily WHERE uid=? AND date>=? ORDER BY date').all(uid, from);
    } else {
      rows = db.prepare('SELECT * FROM fans_daily WHERE uid=? AND date LIKE ? ORDER BY date').all(uid, month + '%');
    }

    // 逐日净增（可能为负）
    for (let i = 0; i < rows.length; i++) {
      const prev = i > 0 ? rows[i - 1].fans_count : null;
      rows[i].growth = prev === null ? null : (rows[i].fans_count - prev);
      // 舰长净增
      const gNow = (rows[i].guard_1 || 0) + (rows[i].guard_2 || 0) + (rows[i].guard_3 || 0);
      const gPrev = i > 0 ? ((rows[i-1].guard_1||0)+(rows[i-1].guard_2||0)+(rows[i-1].guard_3||0)) : null;
      rows[i].guard_total = gNow;
      rows[i].guard_growth = gPrev === null ? null : (gNow - gPrev);
    }

    const first = rows.length ? rows[0].fans_count : 0;
    const last = rows.length ? rows[rows.length - 1].fans_count : 0;
    return { month, day: day || null, rows, growth: last - first };
  },

  // 全场次流水总览（对应图2）
  '/api/report/overview': (q) => {
    const ovCk = 'ov:' + [q.get('month') || '', q.get('from') || '', q.get('to') || '', q.get('day') || ''].join(':');
    const ovHit = CACHE.get(ovCk);
    if (ovHit && Date.now() - ovHit.t < 60000) return cacheGet(ovHit);
    const month = q.get('month');
    const day = q.get('day');
    const fromQ = q.get('from');
    const toQ = q.get('to');

    let where = '';
    const params = [];
    if (day) {
      const [y, m, d] = day.split('-').map(Number);
      const s0 = new Date(y, m - 1, d, 0, 0, 0).getTime();
      where = ' AND l.start_ms >= ? AND l.start_ms < ?';
      params.push(s0, s0 + 86400000);
    } else if (fromQ && toQ) {
      where = ' AND l.start_ms >= ? AND l.start_ms < ?';
      // 兼容毫秒时间戳与 YYYY-MM-DD 两种格式
      const fms = /^\d{10,}$/.test(fromQ) ? Number(fromQ) : new Date(fromQ + 'T00:00:00').getTime();
      const tms = /^\d{10,}$/.test(toQ) ? Number(toQ) : new Date(toQ + 'T00:00:00').getTime() + 86400000;
      params.push(fms, tms);
    } else if (month) {
      const [y, m] = month.split('-').map(Number);
      where = ' AND l.start_ms >= ? AND l.start_ms < ?';
      params.push(new Date(y, m - 1, 1).getTime(), new Date(y, m, 1).getTime());
    }

    const rows = db.prepare(`
      SELECT c.uid, c.uname, c.face_url, c.fans_count, c.group_name,
        SUM(CASE WHEN COALESCE(l.status,'')='offline' THEN 0 ELSE 1 END) AS sessions,
        COALESCE(SUM(CASE WHEN l.session_id LIKE 'off-%' THEN 0
          ELSE COALESCE(l.duration_min,(strftime('%s','now')*1000-l.start_ms)/60000.0)
          END),0)/60.0 AS hours,
        COALESCE(SUM(l.danmaku_count),0) AS danmaku,
        COALESCE(SUM(l.gift_income),0) AS gift,
        COALESCE(SUM(l.guard_income),0) AS guard,
        COALESCE(SUM(l.sc_income),0) AS sc,
        COALESCE(SUM(l.total_income),0) AS total,
        CASE WHEN SUM(COALESCE(l.duration_min,(strftime('%s','now')*1000-l.start_ms)/60000.0))>0
          THEN SUM(l.total_income)/(SUM(COALESCE(l.duration_min,(strftime('%s','now')*1000-l.start_ms)/60000.0))/60.0) ELSE 0 END AS hourly,
        COUNT(DISTINCT date(l.start_ms/1000,'unixepoch','localtime')) AS active_days
      FROM channel c LEFT JOIN live_session l ON l.uid=c.uid${where}
        AND l.start_ms>=${CUTOVER_MS}
        AND NOT (COALESCE(l.total_income,0)=0 AND COALESCE(l.danmaku_count,0)=0 AND COALESCE(l.interaction_count,0)=0)
      WHERE COALESCE(c.hidden,0)=0
      GROUP BY c.uid
      ORDER BY total DESC`).all(...params);

    // ===== 统一层拦截 =====
    // 判断这次查询覆盖的月份；只要落在 2026-12 之前，就用外部数据源
    let qFrom = 0, qTo = 0;
    if (month) {
      const [y, m] = month.split('-').map(Number);
      qFrom = new Date(y, m - 1, 1).getTime();
      qTo = new Date(y, m, 1).getTime();
    } else if (fromQ && toQ) {
      qFrom = /^\d{10,}$/.test(fromQ) ? Number(fromQ) : new Date(fromQ + 'T00:00:00').getTime();
      qTo = /^\d{10,}$/.test(toQ) ? Number(toQ) : new Date(toQ + 'T00:00:00').getTime() + 86400000;
    } else if (day) {
      const [y, m, dd] = day.split('-').map(Number);
      qFrom = new Date(y, m - 1, dd).getTime();
      qTo = qFrom + 86400000;
    }

    // 任意区间 或 跨分界：统一用 rangeBoard
    if (qFrom && qTo) {
      const _act = overviewActive(db, qFrom, qTo);
      const _res = (_act.length ? _act : monthRangeAcc(qFrom, qTo).map(r => ({
        uid: r.uid, uname: r.uname, face_url: r.face_url, fans_count: r.fans_count,
        group_name: r.group_name, sessions: r.sessions,
        hours: Math.round((r.minutes / 60) * 10) / 10,
        danmaku: r.danmaku, gift: r.gift, guard: r.guard, sc: r.sc,
        total: r.revenue,
        hourly: r.minutes > 0 ? r.revenue / (r.minutes / 60) : 0,
        active_days: r.active_days, payers: r.payers, growth: null, src: r.src
      })));
      // 【2026-12-13 新增】外部月表兜底，口径和 monthBoard 情形二完全一致：
      //   本月「本地真实直播时长为 0」的主播（只有下播收入/纯外部数据），
      //   月表一定更全，用月表值替换。
      //   不加这段的话，流水总览会比主播总览少算（实测 12 月少 ￥…，
      //   某主播 ￥398.5 vs ￥1,267.6、某主播 ￥0.3 vs ￥138.3）。
      try {
        const mm = (q.get('month') || '').replace('-', '');
        if (mm) {
          const chAll = new Map();
          for (const c of db.prepare('SELECT uid, uname FROM channel').all()) chAll.set(c.uid, c.uname);
          const normN = (t) => String(t || '').trim().toLowerCase()
            .replace(/[_\-\s]*(channel|official|offical)$/g, '').replace(/[_\-\s]+$/g, '');
          const stMap = new Map();
          for (const e2 of db.prepare('SELECT anchor_name, revenue, gift, guard, super_chat FROM external_stats WHERE month=?').all(mm)) {
            stMap.set(normN(e2.anchor_name), e2);
          }
          for (const r of _res) {
            const nm = chAll.get(r.uid);
            if (!nm) continue;
            const e2 = stMap.get(normN(nm));
            if (!e2 || !(Number(e2.revenue) > 0)) continue;
            // 只处理「本地真实直播时长为 0」的
            const localHours = db.prepare(
              "SELECT COALESCE(SUM(COALESCE(l.duration_min,0)),0) h FROM live_session l" +
              " WHERE l.uid=? AND l.start_ms>=? AND l.start_ms<? AND l.session_id NOT LIKE 'off-%'"
            ).get(r.uid, qFrom, qTo).h || 0;
            if (localHours === 0 && Number(e2.revenue) > (r.total || 0)) {
              r.total = Number(e2.revenue);
              r.gift = Number(e2.gift) || 0;
              r.guard = Number(e2.guard) || 0;
              r.sc = Number(e2.super_chat) || 0;
              r.hourly = r.hours > 0 ? r.total / r.hours : 0;
              r.src = 'ext';
            }
          }
        }
      } catch (e) { console.warn('[overview] 月表兜底失败:', e.message); }
      // [2026-12-15 修] 粉丝增长：原来 _res 里 growth 写死 null，页面整列显示「—」。
      //   按和粉丝监控/报表同口径补上：所选区间首尾两条 fans_daily 的差。
      //   两头都有数据才算，否则留 null（不硬编 0，避免「没数据」被当成「没变化」）。
      try {
        const _gFrom = new Date(qFrom), _gTo = new Date(Math.min(qTo, Date.now()));
        const _dFrom = _gFrom.getFullYear() + '-' + String(_gFrom.getMonth()+1).padStart(2,'0') + '-' + String(_gFrom.getDate()).padStart(2,'0');
        const _dTo = _gTo.getFullYear() + '-' + String(_gTo.getMonth()+1).padStart(2,'0') + '-' + String(_gTo.getDate()).padStart(2,'0');
        const _qA = db.prepare('SELECT fans_count FROM fans_daily WHERE uid=? AND date<=? ORDER BY date DESC LIMIT 1');
        const _qB = db.prepare('SELECT fans_count FROM fans_daily WHERE uid=? AND date>=? ORDER BY date ASC LIMIT 1');
        for (const _r of _res) {
          _r.growth = null;
          try {
            const a = _qA.get(_r.uid, _dTo);
            const b = _qB.get(_r.uid, _dFrom);
            if (a && b && a.fans_count != null && b.fans_count != null && _dTo !== _dFrom) {
              _r.growth = Number(a.fans_count) - Number(b.fans_count);
            }
          } catch (e2) { _r.growth = null; }
        }
      } catch (e) { console.warn('[overview] 粉丝增长计算失败:', e.message); }
      // 【2026-12-17 修】12 月一次性补正（按主播分摊）：按年/任意区间只要覆盖了 2026-12，也按覆盖比例加上
      try {
        const _decS = new Date(2026, 11, 1).getTime(), _decE = new Date(2027, 0, 1).getTime();
        const _ov = Math.max(0, Math.min(qTo, _decE) - Math.max(qFrom, _decS));
        const _fxRatio = Math.min(1, _ov / (_decE - _decS));
        if (_fxRatio > 0) {
          const fx = new Map();
          for (const f of db.prepare("SELECT uid, delta FROM month_fix WHERE month='202612'").all()) fx.set(f.uid, f.delta);
          for (const r of _res) {
            const d = fx.get(r.uid);
            if (d) { r.total = (r.total || 0) + d * _fxRatio; r.hourly = r.hours > 0 ? r.total / r.hours : 0; }
          }
        }
      } catch (e) { console.warn('[overview] 补正失败:', e.message); }
      _res.sort((a, b) => b.total - a.total);
      cacheSet(ovCk, { t: Date.now(), v: _res });
      return _res;
    }
    cacheSet(ovCk, { t: Date.now(), v: rows });
    return rows;
  },

  // 某用户在某场次的全部发言（按需加载）

  // 按用户查全部发言（含该用户的匿名发言）

  // 按 user_hash 直接查
// 用户活跃度排行（发言最多的用户）
  // 全库发言排行（扫描 200 万行，约 3 秒）
  // 前端目前没调用，但保留并加 10 分钟缓存，避免以后误用时卡住
// ===== 单场详情统计（对应图：直播概览/流水/弹幕/用户结构）=====
  '/api/session/detail': (q) => {
    const id = q.get('id');
    // v2：danmaku 表是空的，有紧凑块时直接从块里算，提前返回
    try {
      const sm = db.prepare('SELECT skey FROM session_map WHERE session_id=?').get(id);
      // 已归档的块 或 热区（直播中的场次还没归档，数据只在 dm_hot 里）
      const hasBlk = sm && (db.prepare('SELECT 1 x FROM dm_blob WHERE skey=? LIMIT 1').get(sm.skey) ||
                            db.prepare('SELECT 1 x FROM dm_hot WHERE skey=? LIMIT 1').get(sm.skey));
      if (hasBlk) {
        const row = db.prepare(`SELECT l.*, c.uname, c.fans_count FROM live_session l LEFT JOIN channel c ON c.uid=l.uid WHERE l.session_id=?`).get(id);
        if (row) {
          const trend = db.prepare(`SELECT ts_ms, online_count FROM snapshot WHERE uid=? AND ts_ms BETWEEN ? AND COALESCE(?,?) AND online_count>0 ORDER BY ts_ms`).all(row.uid, row.start_ms, row.end_ms, Date.now());
          const peak = trend.length ? Math.max(...trend.map(t => t.online_count)) : 0;
          const avg = trend.length ? Math.round(trend.reduce((a, t) => a + t.online_count, 0) / trend.length) : 0;
          let watched = 0;
          try { watched = db.prepare(`SELECT MAX(watched) w FROM snapshot WHERE uid=? AND ts_ms BETWEEN ? AND COALESCE(?,?)`).get(row.uid, row.start_ms, row.end_ms, Date.now()).w || 0; } catch (e) {}
          const { buildDetail } = require('./lib/sessiondetail');
          const det = buildDetail(db, id);
          // 【2026-12-10】v2 分支原来不返回 delta，导致详情页「关注净增/舰队净增」恒为 —。
          // 关注净增：fans_daily 快照对比 → 退回外部数据 delta_fans_count
          // 上舰人数：dm_session_stat.guard_cap → 热区 dm_hot 计数 → 外部数据 delta_guard_1+2+3
          let delta = { fans: null, fansSrc: null, fansNow: null, guardNew: null, guardNewSrc: null };
          try {
            const day = toLocalDay(row.start_ms);
            const fT = db.prepare('SELECT fans_count, guard_3 FROM fans_daily WHERE uid=? AND date=?').get(row.uid, day);
            const fP = db.prepare('SELECT fans_count, guard_3 FROM fans_daily WHERE uid=? AND date<? ORDER BY date DESC LIMIT 1').get(row.uid, day);
            delta.fansNow = fT ? fT.fans_count : null;
            if (fT && fP) { delta.fans = fT.fans_count - fP.fans_count; delta.fansSrc = 'local'; }
            delta.guard3 = fT ? fT.guard_3 : null;
            // 上舰人数
            if (sm) {
              const stt = db.prepare('SELECT guard_cap FROM dm_session_stat WHERE skey=?').get(sm.skey);
              if (stt && stt.guard_cap > 0) { delta.guardNew = stt.guard_cap; delta.guardNewSrc = 'local'; }
              if (delta.guardNew == null) {
                const isDupG = t => /^开通了(舰长|提督|总督)$/.test(String(t || ''));
                let n2 = 0;
                for (const r2 of db.prepare('SELECT text FROM dm_hot WHERE skey=? AND type=3').all(sm.skey)) {
                  if (!isDupG(r2.text)) n2++;
                }
                if (n2 > 0) { delta.guardNew = n2; delta.guardNewSrc = 'hot'; }
              }
            }
            // 外部数据兜底
            if (delta.fans == null || delta.guardNew == null) {
              const p2 = n => String(n).padStart(2, '0');
              const fmt = d2 => d2.getFullYear() + '-' + p2(d2.getMonth() + 1) + '-' + p2(d2.getDate()) + ' ' +
                                 p2(d2.getHours()) + ':' + p2(d2.getMinutes()) + ':' + p2(d2.getSeconds());
              const roomId = row.room_id || (db.prepare('SELECT room_id FROM channel WHERE uid=?').get(row.uid) || {}).room_id;
              const e2 = roomId && db.prepare(`SELECT delta_fans_count, delta_guard_1, delta_guard_2, delta_guard_3
                FROM ext_session WHERE room_id=? AND start_time>=? AND start_time<=?
                ORDER BY ABS(julianday(start_time)-julianday(?)) LIMIT 1`)
                .get(roomId, fmt(new Date(row.start_ms - 300000)), fmt(new Date(row.start_ms + 300000)), fmt(new Date(row.start_ms)));
              if (e2) {
                if (delta.fans == null && e2.delta_fans_count != null) { delta.fans = e2.delta_fans_count; delta.fansSrc = 'ext'; }
                if (delta.guardNew == null) {
                  const g2 = (e2.delta_guard_1 || 0) + (e2.delta_guard_2 || 0) + (e2.delta_guard_3 || 0);
                  if (g2 > 0) { delta.guardNew = g2; delta.guardNewSrc = 'ext'; }
                }
              }
            }
          } catch (e) {}

          return Object.assign({ session: row, trend, peak, avg, watched, delta }, det);
        }
      }
    } catch (e) { /* 出错就走老路径 */ }

    const s = db.prepare(`SELECT l.*, c.uname, c.fans_count FROM live_session l
      LEFT JOIN channel c ON c.uid=l.uid WHERE l.session_id=?`).get(id);
    if (!s) return null;

    // 同接趋势
    const trend = db.prepare(`SELECT ts_ms, online_count FROM snapshot
      WHERE uid=? AND ts_ms BETWEEN ? AND COALESCE(?,?)
        AND online_count>0 ORDER BY ts_ms`).all(s.uid, s.start_ms, s.end_ms, Date.now());
    const peak = trend.length ? Math.max(...trend.map(t => t.online_count)) : 0;
    const avg = trend.length ? Math.round(trend.reduce((a, t) => a + t.online_count, 0) / trend.length) : 0;
    const watched = db.prepare(`SELECT MAX(watched) w FROM snapshot WHERE uid=? AND ts_ms BETWEEN ? AND COALESCE(?,?)`)
      .get(s.uid, s.start_ms, s.end_ms, Date.now()).w || 0;

    // 流水
    // 单位换算：礼物/舰长 price 是金瓜子（/1000 = 元），SC 的 price 直接是元
    // 舰长去重：V2(USER_TOAST_MSG，有真实支付金额) 与 V1(GUARD_BUY，只有标价)
    // 是同一次上舰的两条消息。这里只保留 V2；V1 仅在无对应 V2 时保留。
    // 判据：同 uid、时间差 <= 2 秒；V2 的 extra 含 "kind":"guard"
    // [2026-12-11 fix] sessions without dm_blob fall through to here, and the
    // queries below reference the v1 danmaku table (deleted) -> throws -> HTTP 500.
    // These sessions have no event data at all, so return a minimal valid response.
    const _hasAny = db.prepare('SELECT 1 x FROM dm_blob WHERE skey=(SELECT skey FROM session_map WHERE session_id=?) LIMIT 1').get(id);
    if (!_hasAny) {
      return {
        session: s, trend, peak, avg, watched,
        flow: { giftN: 0, guardN: 0, scN: 0, payUsers: 0, gift: 0, guard: 0, sc: 0 },
        topPay: [], topSc: [], topSpeaker: [], topText: [], topGift: [],
        guards: [], structure: [], speakers: 0,
        delta: { fans: null, guardDelta: null },
        rev_min: null,
        _noEvents: 1
      };
    }

    // 【2026-12-13 删除】这里原本有 196 行 v1 实现：查 `danmaku` 表统计流水/Top榜/结构分布。
    // 它永远不会执行，因为上面两条路已经封死：
    //   ① 第 3372 行 `if (hasBlk)` —— 有 dm_blob 或 dm_hot 就提前 return（v2 走 buildDetail）
    //   ② 第 3445 行 `if (!_hasAny)` —— 连块都没有的场次直接返回空结构
    // 实测：直播中 10 个「有热区无归档块」的场次全部 200；全库只有 1 个无任何事件的场次，也走 ②。
    // 原文件在 backups_manual/server.js.before-detail-*。
  },

  // ===== 弹幕回放（按场次分页加载）=====

  // ===== 主播总览榜（外部数据源风格）=====
  '/api/board': (q) => {
    const month = q.get('month') || localMonth();
    const union = q.get('union') || '';
    const sortBy = q.get('sort') || 'revenue';
    const ck = 'board:' + month + ':' + union + ':' + sortBy;
    const hit = CACHE.get(ck);
    if (hit && Date.now() - hit.t < 120000) return cacheGet(hit);

    const ext = isExtMonth(month);
    let rows = monthBoard(month);

    // 上月对比
    const prevM = (() => {
      const [y, m] = month.split('-').map(Number);
      const d = new Date(y, m - 2, 1);
      return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0');
    })();
    const prevMap = new Map(monthBoard(prevM).map(r => [r.uid, r]));

    for (const r of rows) {
      r.hourly = r.hours > 0 ? r.revenue / r.hours : 0;
      const pv = prevMap.get(r.uid);
      r.prev_revenue = pv ? pv.revenue : 0;
      r.prev_danmaku = pv ? pv.danmaku : 0;
      r.rev_growth = r.prev_revenue > 0 ? (r.revenue - r.prev_revenue) / r.prev_revenue : (r.revenue > 0 ? null : 0);
      r.dm_growth = r.prev_danmaku > 0 ? (r.danmaku - r.prev_danmaku) / r.prev_danmaku : (r.danmaku > 0 ? null : 0);
      r.danmaku_total = r.danmaku;
      r.fans_count = r.fans;

      // 弹幕分层/集中度：只有本地有，外部数据源月份留空
      if (!ext) {
        const st = getDmStat(r.uid, month);
        Object.assign(r, st);
      } else {
        r.dm_captain = 0; r.dm_admiral = 0; r.dm_governor = 0;
        r.dm_normal = 0; r.dm_medal_only = 0; r.speakers = 0;
        r.top1 = 0; r.top5 = 0; r.top10 = 0; r.top1pct = 0;
        r.dependency = 'unknown';
      }
    }

    // 排序（支持升序/降序，支持新增字段）
    const sortDir = (q.get('dir') || 'desc') === 'asc' ? 1 : -1;
    const keyOf = {
      revenue: r => r.revenue, danmaku: r => r.danmaku, hours: r => r.hours,
      hourly: r => r.hourly, sessions: r => r.sessions,
      valid_days: r => r.valid_days || 0, fans: r => r.fans_count,
      payers: r => r.payers || 0, avgOnline: r => 0,
      // 【2026-12-13】盲盒相关排序
      box_count: r => r.box_count || 0,
      box_profit: r => r.box_profit || 0,
      // 【2026-12-13】舰队：按总督+提督+舰长的合计人数排序
      guard_total: r => (r.guard_1 || 0) + (r.guard_2 || 0) + (r.guard_3 || 0)
    };
    // 【2026-12-13 新增】盲盒统计：盒数 + 观众盈亏
    //   ⚠️ blind_box.uid 是「送礼观众」的 uid，不是主播！
    //   必须经 session_id → live_session.uid 才能归到主播头上。
    //   盈亏是「观众视角」：开出的东西 - 买盒花的钱。正数=观众赚，负数=观众亏。
    //   【位置要求】必须放在 rows.sort 之前，否则按 box_count 排序会拿到 undefined
    //   （踩过：放排序后 → 按盲盒数排序时第一名是 0 盒）。
    try {
      const [yy, mm2] = month.split('-').map(Number);
      const bmS = new Date(yy, mm2 - 1, 1).getTime();
      const bmE = new Date(yy, mm2, 1).getTime();
      const bbMap = new Map();
      for (const b of db.prepare(
        'SELECT l.uid, COUNT(*) cnt, COALESCE(SUM(b.box_num),0) boxes,' +
        ' COALESCE(SUM(b.cost_yuan),0) cost, COALESCE(SUM(b.profit_yuan),0) profit' +
        ' FROM blind_box b JOIN live_session l ON l.session_id = b.session_id' +
        ' WHERE b.ts_ms>=? AND b.ts_ms<? GROUP BY l.uid').all(bmS, bmE)) {
        bbMap.set(b.uid, b);
      }
      for (const r of rows) {
        const b = bbMap.get(r.uid);
        r.box_count = b ? b.boxes : 0;
        r.box_events = b ? b.cnt : 0;
        r.box_cost = b ? Math.round(b.cost * 100) / 100 : 0;
        r.box_profit = b ? Math.round(b.profit * 100) / 100 : 0;
      }
    } catch (e) { console.warn('[board] 盲盒统计失败:', e.message); }

    // 【2026-12-13 新增】当前舰长 / 提督 / 总督数
    //   来源：fans_daily 的 guard_1/2/3（每天采集一次的快照）
    //   字段含义（以 guard_member.level 为权威）：guard_1=总督、guard_2=提督、guard_3=舰长
    //   ⚠️ 个别主播某天会采集失败（实测示例主播 12-08~12-10 只有 505，前后都是 2040 左右），
    //      所以比对前一天，暴跌 >40% 就标记 guard_stale=1，前端加个小提示。
    try {
      const gMap = new Map();
      for (const g of db.prepare(
        'SELECT f.uid, f.date, f.guard_1, f.guard_2, f.guard_3 FROM fans_daily f' +
        ' JOIN (SELECT uid, MAX(date) d FROM fans_daily GROUP BY uid) m' +
        '   ON m.uid=f.uid AND m.d=f.date').all()) {
        gMap.set(g.uid, g);
      }
      // 前一天的值，用于判断是否异常
      const prevMap = new Map();
      for (const g of db.prepare(
        'SELECT f.uid, f.guard_3 FROM fans_daily f' +
        ' JOIN (SELECT uid, MAX(date) d FROM fans_daily WHERE date < (SELECT MAX(date) FROM fans_daily) GROUP BY uid) m' +
        '   ON m.uid=f.uid AND m.d=f.date').all()) {
        prevMap.set(g.uid, g.guard_3);
      }
      for (const r of rows) {
        const g = gMap.get(r.uid);
        r.guard_1 = g ? (g.guard_1 || 0) : 0;   // 总督
        r.guard_2 = g ? (g.guard_2 || 0) : 0;   // 提督
        r.guard_3 = g ? (g.guard_3 || 0) : 0;   // 舰长
        const pv = prevMap.get(r.uid) || 0;
        // 前一天 >100 且今天不到 60% → 判为采集异常
        r.guard_stale = (pv > 100 && r.guard_3 > 0 && r.guard_3 < pv * 0.6) ? 1 : 0;
      }
    } catch (e) { console.warn('[board] 舰长统计失败:', e.message); }
    const kf = keyOf[sortBy] || keyOf.revenue;
    rows.sort((a, b) => sortDir * ((kf(a) || 0) - (kf(b) || 0)));

    // 粉丝数统一用最新值
    for (const r of rows) r.fans_count = latestFans(r.uid, r.fans_count);


    // 社团筛选
    if (union === '__other__') rows = rows.filter(r => !r.group_name);
    else if (union) rows = rows.filter(r => r.group_name === union);

    const out = {
      month, prevMonth: prevM, union, rows, total: rows.length,
      dataSource: ext ? 'ext' : 'local',
      note: ext
        ? '数据来自外部历史数据'
        : '数据来自本站录制'
    };
    cacheSet(ck, { t: Date.now(), v: out });
    if (CACHE.size > 2000) { for (const k of CACHE.keys()) { CACHE.delete(k); if (CACHE.size <= 1500) break; } }
    return out;
  },

  // 社团列表（含「其他」分类）
  '/api/board/unions': () => {
    const list = db.prepare(`
      SELECT group_name AS name, COUNT(*) AS n FROM channel
      WHERE COALESCE(hidden,0)=0 AND group_name IS NOT NULL AND group_name<>'' GROUP BY group_name ORDER BY n DESC`).all();
    // 「其他」分类常驻：即使当前为空也显示，方便以后新增未分类主播时直接归到这里
    const others = db.prepare(`
      SELECT COUNT(*) AS n FROM channel
      WHERE COALESCE(hidden,0)=0 AND (group_name IS NULL OR group_name='')`).get();
    list.push({ name: '__other__', n: (others && others.n) || 0 });
    return list;
  },

  // ===== 数据可用范围（用于禁用无数据的日期）=====
  // 一次性返回：最早日期、最晚日期、每天的记录数（按数据源分开）
  // 前端据此把没数据的日期置灰不可选，避免用户点了空白
  '/api/data-range': () => {
    // 加 5 分钟缓存：这个数据一天才变几次，没必要每次都全表扫
    const ck = 'data-range';
    const hit = CACHE.get(ck);
    if (hit && Date.now() - hit.t < 5 * 60 * 1000) return cacheGet(hit);

    const out = {};

    // 场次日历 = 本地录制 ∪ 外部数据源（12-07 之前本地已归档，只剩外部数据源）
    // 合并后前端日期选择器才能选到更早的月份
    const dayMap = new Map();   // 'YYYY-MM-DD' -> {local, ext}
    try {
      for (const x of db.prepare(`SELECT date(start_ms/1000,'unixepoch','localtime') d, COUNT(*) n
        FROM live_session GROUP BY d`).all()) {
        dayMap.set(x.d, { d: x.d, n: x.n, ext: 0 });
      }
    } catch (e) {}
    try {
      for (const x of db.prepare(`SELECT date(start_time) d, COUNT(*) n
        FROM ext_session GROUP BY d`).all()) {
        const cur = dayMap.get(x.d);
        if (cur) cur.ext = x.n;
        else dayMap.set(x.d, { d: x.d, n: 0, ext: x.n });
      }
    } catch (e) {}

    // 只保留有数据的日子（本地或外部数据源任意一边有）
    const merged = [...dayMap.values()].filter(x => x.n > 0 || x.ext > 0)
      .sort((a, b) => a.d < b.d ? -1 : 1);

    out.session = { min: merged.length ? merged[0].d : null, max: merged.length ? merged[merged.length-1].d : null, days: merged };
    out.danmaku = { min: merged.length ? merged[0].d : null, max: merged.length ? merged[merged.length-1].d : null, days: merged };

    // 3) 粉丝日报
    try {
      const r = db.prepare('SELECT date d, COUNT(*) n FROM fans_daily GROUP BY d ORDER BY d').all();
      out.fans = { min: r.length ? r[0].d : null, max: r.length ? r[r.length-1].d : null, days: r };
    } catch (e) { out.fans = { min:null, max:null, days:[] }; }

    // 4) SC（本地 + 外部）
    // 【2026-12-13 修】原来查 `danmaku` 表 —— v2 里这张表不存在，永远抛异常被 catch 吞掉，
    //   out.sc 恒为 {min:null, days:[]}（实测改前就是这样）。前端「日期选择」因此不限制 SC 范围。
    //   改用两张真实存在的表：本地 sc_index（12-07 起）+ 外部 ext_sc（12-01 起），按天合并。
    try {
      const scDay = new Map();
      for (const x of db.prepare(`SELECT date(ts_ms/1000,'unixepoch','localtime') d, COUNT(*) n
          FROM sc_index GROUP BY d`).all()) {
        scDay.set(x.d, { d: x.d, n: x.n, ext: 0 });
      }
      for (const x of db.prepare(`SELECT date(send_ts_ms/1000,'unixepoch','localtime') d, COUNT(*) n
          FROM ext_sc GROUP BY d`).all()) {
        const cur = scDay.get(x.d);
        if (cur) cur.ext = x.n;
        else scDay.set(x.d, { d: x.d, n: 0, ext: x.n });
      }
      const r = [...scDay.values()].filter(x => x.n > 0 || x.ext > 0).sort((a, b) => a.d < b.d ? -1 : 1);
      out.sc = { min: r.length ? r[0].d : null, max: r.length ? r[r.length-1].d : null, days: r };
    } catch (e) { out.sc = { min:null, max:null, days:[] }; }

    // 5) 盲盒：本地 + 外部数据源（外部数据源有 blind_box_count 的场次）
    try {
      const m2 = new Map();
      for (const x of db.prepare(`SELECT date(ts_ms/1000,'unixepoch','localtime') d, COUNT(*) n
        FROM blind_box GROUP BY d`).all()) m2.set(x.d, { d: x.d, n: x.n, ext: 0 });
      for (const x of db.prepare(`SELECT date(start_time) d, COUNT(*) n FROM ext_session
        WHERE blind_box_count>0 GROUP BY d`).all()) {
        const cur2 = m2.get(x.d);
        if (cur2) cur2.ext = x.n; else m2.set(x.d, { d: x.d, n: 0, ext: x.n });
      }
      const arr = [...m2.values()].filter(x => x.n > 0 || x.ext > 0).sort((a,b)=>a.d<b.d?-1:1);
      out.blindbox = { min: arr.length ? arr[0].d : null, max: arr.length ? arr[arr.length-1].d : null, days: arr };
    } catch (e) { out.blindbox = { min:null, max:null, days:[] }; }

    // 6) 整体（本站自主采集的边界）
    out.all = {
      min: out.session.min || out.danmaku.min || null,
      max: out.session.max || out.danmaku.max || null
    };
    cacheSet(ck, { t: Date.now(), v: out });
    return out;
  },

  // ===== 场次 15 分钟统计桶 =====
  '/api/session/buckets': (q) => {
    const id = q.get('id');
    const rows = db.prepare(`
      SELECT bucket_index, start_ms, end_ms,
        danmaku_count, interaction_count,
        gift_income, guard_income, sc_income, total_income, payer_count
      FROM session_bucket WHERE session_id=?
      ORDER BY bucket_index`).all(id);

    return rows.map(r => ({
      ...r,
      offset_min: r.bucket_index * 15,
      label: '+' + (r.bucket_index * 15) + '~' + (r.bucket_index * 15 + 15) + 'm'
    }));
  },

  // ===== 单主播历史（合并本地 + 外部）=====
  '/api/anchor/history': (q) => {
    const roomId = Number(q.get('room_id')) || 0;
    const uid = Number(q.get('uid')) || 0;
    const days = Math.min(Number(q.get('days')) || 90, 400);
    const since = localStampStr(Date.now() - days * 86400000);

    // 外部历史场次（盲盒、舰队、粉丝等我们算不出的字段）
    const ext = roomId > 0 ? db.prepare(`
      SELECT start_time, end_time, title, duration_min,
        avg_concurrency, max_concurrency, danmaku_count, danmaku_user_count,
        super_chat, gift, guard, total_revenue, payer_count,
        blind_box_count, blind_box_profit,
        delta_guard_1, delta_guard_2, delta_guard_3,
        delta_fans_count, delta_attention,
        normal_danmaku_count, emoticon_danmaku_count,
        captain_danmaku_count, admiral_danmaku_count, governor_danmaku_count
      FROM ext_session WHERE room_id=? AND start_time>=?
      ORDER BY start_time DESC`).all(roomId, since) : [];

    // 按月聚合（外部）
    // 按月汇总用【月表 external_stats】（月表 = 场次总和 + 下播后流水）
    // 场次接口 ext_session 只覆盖 12-07 前且有 300 场上限，不适合做汇总
    const extMonthly = (() => {
      const nm = roomId > 0 ? db.prepare('SELECT uname FROM channel WHERE room_id=?').get(roomId) : null;
      if (!nm) return [];
      const aliases = Object.keys(NAME_ALIAS).length
        ? [nm.uname, ...Object.entries(NAME_ALIAS).filter(([k, v]) => k === nm.uname).map(([k, v]) => v)]
        : [nm.uname];
      const ph = aliases.map(() => '?').join(',');
      const rows = db.prepare(`SELECT month, anchor_name,
          revenue, gift, guard, super_chat, live_duration, effective_days,
          attention, payer_count, danmaku_total
        FROM external_stats WHERE anchor_name IN (${ph}) ORDER BY month DESC`).all(...aliases);
      // 盲盒从 ext_session 补（月表没有盲盒字段）
      const boxMap = {};
      const bx = db.prepare(`SELECT substr(start_time,1,7) m,
          COALESCE(SUM(blind_box_count),0) n, COALESCE(SUM(blind_box_profit),0) p
        FROM ext_session WHERE anchor_name IN (${ph}) GROUP BY m`).all(...aliases);
      for (const b of bx) boxMap[b.m] = b;
      return rows.map(r => {
        const ym = r.month.slice(0, 4) + '-' + r.month.slice(4);
        const b = boxMap[ym] || { n: 0, p: 0 };
        return {
          month: ym,
          sessions: r.effective_days || 0,
          minutes: Math.round(durToHours(r.live_duration) * 60),
          danmaku: r.danmaku_total || 0,
          gift: r.gift || 0, guard: r.guard || 0, sc: r.super_chat || 0,
          revenue: r.revenue || 0,
          boxes: b.n || 0, box_profit: b.p || 0,
          payers: r.payer_count || 0
        };
      });
    })();

    const sum = ext.reduce((a, r) => {
      a.sessions++; a.minutes += r.duration_min || 0;
      a.danmaku += r.danmaku_count || 0;
      a.revenue += r.total_revenue || 0;
      a.gift += r.gift || 0; a.guard += r.guard || 0; a.sc += r.super_chat || 0;
      a.boxes += r.blind_box_count || 0; a.box_profit += r.blind_box_profit || 0;
      a.fansDelta += r.delta_fans_count || 0;
      return a;
    }, { sessions: 0, minutes: 0, danmaku: 0, revenue: 0, gift: 0, guard: 0, sc: 0, boxes: 0, box_profit: 0, fansDelta: 0 });

    return { roomId, uid, days, ext, extMonthly, sum };
  },

  // 给 channel 表补 room_id 映射（供前端查外部历史用）
  '/api/anchor/roommap': () => {
    return db.prepare('SELECT uid, uname, room_id FROM channel WHERE COALESCE(hidden,0)=0').all();
  },

  // ===== 盲盒盈亏统计 =====
  '/api/blindbox': (q) => {
    const rg = parseRange(q, 30);
    const days = Math.round((rg.to - rg.from) / 86400000);
    const roomId = Number(q.get('room_id')) || 0;
    const filterUid = Number(q.get('uid')) || 0;
    const filterUnion = q.get('union') || '';

    // 社团筛选 → 转成 uid 白名单（本地表用 uid，外部表用名字）
    let unionUids = null, unionNames = null;
    if (filterUnion) {
      const chAll = db.prepare("SELECT uid, uname, group_name FROM channel WHERE COALESCE(hidden,0)=0").all();
      const hit = chAll.filter(c => filterUnion === '__other__'
        ? !c.group_name
        : (c.group_name || '') === filterUnion);
      unionUids = new Set(hit.map(c => c.uid));
      unionNames = new Set(hit.map(c => c.uname));
    }
    // 注意：不能用 toISOString（UTC，差 8 小时），会导致日期范围错位
    const since = localStampStr(rg.from);
    const until = localStampStr(rg.to);

    const cond = roomId > 0 ? ' AND room_id=?' : '';
    const params = roomId > 0 ? [since, until, roomId] : [since, until];

    // 主播筛选：blind_box.session_id 有两种格式
    //   普通场次 {uid}-{ts}  → 取第一段
    //   下播流水 off-{uid}-{日期} → 取第二段
    const uidOf = "CASE WHEN session_id LIKE 'off-%' THEN CAST(substr(session_id,5,instr(substr(session_id,5),'-')-1) AS INTEGER) ELSE CAST(substr(session_id,1,instr(session_id,'-')-1) AS INTEGER) END";
    // 带表别名的版本（明细查询里 blind_box 别名是 b）
    const uidOfB = "CASE WHEN b.session_id LIKE 'off-%' THEN CAST(substr(b.session_id,5,instr(substr(b.session_id,5),'-')-1) AS INTEGER) ELSE CAST(substr(b.session_id,1,instr(b.session_id,'-')-1) AS INTEGER) END";
    let uidSql = filterUid > 0 ? ' AND ' + uidOf + ' = ?' : '';
    let uidParam = filterUid > 0 ? [filterUid] : [];
    // 社团筛选：拼 uid IN (...)
    if (unionUids && !filterUid) {
      const arr = [...unionUids];
      if (!arr.length) { uidSql = ' AND 1=0'; }
      else { uidSql = ' AND ' + uidOf + ' IN (' + arr.map(()=>'?').join(',') + ')'; uidParam = arr; }
    }

    // 带表别名 b. 的版本（主播排行查询用）
    let uidSqlB = filterUid > 0 ? ' AND ' + uidOfB + ' = ?' : '';
    if (unionUids && !filterUid) {
      const arr = [...unionUids];
      uidSqlB = arr.length ? ' AND ' + uidOfB + ' IN (' + arr.map(()=>'?').join(',') + ')' : ' AND 1=0';
    }

    // ===== 盲盒数据源：本地优先，外部补历史 =====
    // 本地 blind_box 表从 2026-12-05 起有数据（解析弹幕里的盲盒消息）
    // 更早的只能靠 ext_session（外部），会打「外部」标签

    // 本地统计
    // 本地盲盒统计：12-07 之前不用（本地已归档）
    // 【2026-12-12】本地盲盒解析从 12-05 起有数据，但 12-05~12-07 期间不完整
    // （12-05 只有外部的 42%）。12-08 本地 721 盒 > 外部 645 盒，本地更完整，所以从 12-08 起用本地。
    const BX_LOCAL_FROM = new Date('2026-12-08T00:00:00+08:00').getTime();
    const bxFrom = Math.max(rg.from, BX_LOCAL_FROM);
    const localSum = db.prepare(`SELECT
        COUNT(DISTINCT session_id) AS sessions,
        COUNT(*) AS boxes,
        COALESCE(SUM(profit_yuan),0) AS profit
      FROM blind_box WHERE ts_ms>=? AND ts_ms<?${uidSql}`).get(bxFrom, rg.to, ...uidParam);

    // 外部统计（只覆盖本地没有的时间段）
    // 外部表只有 anchor_name，没有 uid → 先查这个 uid 的名字再加条件
    let extNameSql = '', extNameParam = [];
    if (filterUid > 0) {
      const nm = db.prepare('SELECT uname FROM channel WHERE uid=?').get(filterUid);
      if (nm) { extNameSql = ' AND anchor_name=?'; extNameParam = [nm.uname]; }
      else { extNameSql = ' AND 1=0'; }
    } else if (unionNames) {
      // 社团筛选：外部表按 anchor_name 过滤（要带上历史名）
      const nms = new Set();
      for (const n of unionNames) for (const v of nameVariants(n)) nms.add(v);
      const arr = [...nms];
      if (!arr.length) extNameSql = ' AND 1=0';
      else { extNameSql = ' AND anchor_name IN (' + arr.map(()=>'?').join(',') + ')'; extNameParam = arr; }
    }

    const extSum = db.prepare(`SELECT
        COUNT(*) AS sessions,
        COALESCE(SUM(blind_box_count),0) AS boxes,
        COALESCE(SUM(blind_box_profit),0) AS profit,
        SUM(CASE WHEN blind_box_count>0 THEN 1 ELSE 0 END) AS sessions_with_box
      FROM ext_session WHERE start_time>=? AND start_time<? AND blind_box_count>0${cond}${extNameSql}`).get(...params, ...extNameParam);

    // 合并：本地有的优先（避免重复计算）
    const localDays = db.prepare(`SELECT date(ts_ms/1000,'unixepoch','localtime') d
      FROM blind_box WHERE ts_ms>=? AND ts_ms<?${uidSql} GROUP BY d`).all(bxFrom, rg.to, ...uidParam).map(x=>x.d);
    const localDaySet = new Set(localDays);

    // 外部只算本地没覆盖的日期
    const extDays = db.prepare(`SELECT substr(start_time,1,10) AS day,
        COALESCE(SUM(blind_box_count),0) AS boxes,
        COALESCE(SUM(blind_box_profit),0) AS profit
      FROM ext_session WHERE start_time>=? AND start_time<?${cond}${extNameSql} AND blind_box_count>0
      GROUP BY day ORDER BY day`).all(...params, ...extNameParam);

    // （sum 在 byDay 之后计算，见下）

    // 外部排行（单独查，供上面合并用）
    const extAnchor = db.prepare(`SELECT room_id, anchor_name,
        COALESCE(SUM(blind_box_count),0) AS boxes,
        COALESCE(SUM(blind_box_profit),0) AS profit
      FROM ext_session WHERE start_time>=? AND start_time<?${cond}${extNameSql} AND blind_box_count>0
      GROUP BY room_id`).all(...params, ...extNameParam);

    // 按主播排行（本地 + 外部合并，按盲盒数量降序）
    const anchorMap = new Map();

    // 本地
    const localAnchor = db.prepare(`SELECT
        ${uidOfB} AS anchor_uid,
        COALESCE(c.uname, CAST(${uidOfB} AS TEXT)) AS anchor_name,
        COALESCE(SUM(COALESCE(b.box_num,1)),0) AS boxes,
        COALESCE(SUM(b.profit_yuan),0) AS profit
      FROM blind_box b
      LEFT JOIN channel c ON c.uid = (${uidOfB})
      WHERE b.ts_ms>=? AND b.ts_ms<?${uidSqlB}
      GROUP BY anchor_uid`).all(bxFrom, rg.to, ...uidParam);

    for (const x of localAnchor) {
      anchorMap.set('u' + x.anchor_uid, {
        room_id: null, uid: x.anchor_uid, anchor_name: x.anchor_name,
        boxes: x.boxes || 0, profit: Math.round((x.profit||0)*100)/100, src: 'local'
      });
    }

    // 【2026-12-12 修】外部数据原来「匹配上名字就 continue」——直接把外部数据丢掉，
    // 导致部分主播（本地只有切点后、外部有切点前数据），
    // 明细只显示本地 -192，而顶部汇总显示 -3457，两者对不上。
    // 现在改成：先把外部名字解析成 uid（含别名），再按 uid 合并。

    // 名字 → uid 映射（带别名：示例主播/示例主播、示例主播/示例主播 这类外部数据与本地的差异）
    const nameToUid = new Map();
    for (const c of db.prepare('SELECT uid, uname FROM channel').all()) {
      if (!c.uname) continue;
      nameToUid.set(String(c.uname), Number(c.uid));
      try { for (const v of nameVariants(c.uname)) nameToUid.set(String(v), Number(c.uid)); } catch (e) {}
    }

    for (const x of extAnchor) {
      // 1) 名字直查 2) 去空格/小写再查 3) 别名变体
      let eu = nameToUid.get(String(x.anchor_name));
      if (!eu) {
        const k = String(x.anchor_name || '').replace(/\s+/g, '').toLowerCase();
        for (const [n, u] of nameToUid) {
          if (String(n).replace(/\s+/g, '').toLowerCase() === k) { eu = u; break; }
        }
      }
      const key = eu ? ('u' + eu) : ('r' + x.room_id);
      const cur = anchorMap.get(key);
      const eBoxes = Number(x.boxes) || 0;
      const eProfit = Number(x.profit) || 0;
      if (!cur) {
        anchorMap.set(key, {
          room_id: x.room_id, uid: eu || null, anchor_name: x.anchor_name,
          boxes: eBoxes, profit: Math.round(eProfit * 100) / 100, src: 'ext'
        });
        continue;
      }
      // 已有本地条目：按「盒数大的为准」合并（与 byDay 的规则一致），并标记 both
      const lBoxes = Number(cur.boxes) || 0;
      const lProfit = Number(cur.profit) || 0;
      const useLocal = lBoxes >= eBoxes;
      cur.both = { local: lBoxes, ext: eBoxes };
      if (!useLocal) {
        cur.boxes = eBoxes;
        cur.profit = Math.round(eProfit * 100) / 100;
        cur.src = 'ext';
      }
    }

    const byAnchor = [...anchorMap.values()].sort((a, b) => b.boxes - a.boxes);

    // 按日期趋势：本地 + 外部（本地优先）
    const localByDay = db.prepare(`SELECT date(ts_ms/1000,'unixepoch','localtime') AS day,
        COALESCE(SUM(COALESCE(box_num,1)),0) AS boxes, COALESCE(SUM(profit_yuan),0) AS profit
      FROM blind_box WHERE ts_ms>=? AND ts_ms<?${uidSql} GROUP BY day`).all(bxFrom, rg.to, ...uidParam);
    // 按天合并：本地与外部都有数据时「取盒数大的那个」
    // 理由：两边都会漏（本地只是解析弹幕里的盲盒消息，外部可能滞后）
    // 例外：今天（2026-12-08 起）先信本地，等过几天对比后再定
    const TODAY = toLocalDay(Date.now());
    const dayMap = new Map();
    const locMap = new Map(localByDay.map(x => [x.day, x]));
    const extMap2 = new Map(extDays.map(x => [x.day, x]));

    for (const day of new Set([...locMap.keys(), ...extMap2.keys()])) {
      const l = locMap.get(day), e = extMap2.get(day);
      if (l && e) {
        // 今天用本地，其余取较大值
        const useLocal = (day >= TODAY) || ((l.boxes || 0) >= (e.boxes || 0));
        dayMap.set(day, useLocal
          ? { day, boxes: l.boxes, profit: Math.round((l.profit||0)*100)/100, src: 'local', both: { local: l.boxes, ext: e.boxes } }
          : { day, boxes: e.boxes, profit: Math.round((e.profit||0)*100)/100, src: 'ext', both: { local: l.boxes, ext: e.boxes } });
      } else if (l) {
        dayMap.set(day, { day, boxes: l.boxes, profit: Math.round((l.profit||0)*100)/100, src: 'local' });
      } else {
        dayMap.set(day, { day, boxes: e.boxes, profit: Math.round((e.profit||0)*100)/100, src: 'ext' });
      }
    }
    const byDay = [...dayMap.values()].sort((a,b) => a.day < b.day ? -1 : 1);

    // 【2026-12-12 修】原来汇总用 byDay（按天合并）算，明细用 byAnchor（按主播合并）算，
    // 两套粒度不同 → 顶部和明细的数字永远对不上（1492 vs 1476）。
    // 改成汇总直接由 byAnchor 相加，单一数据源，保证一致。
    const sumTmp = byAnchor.reduce((a, r) => {
      a.boxes += r.boxes || 0; a.profit += r.profit || 0; return a;
    }, { boxes: 0, profit: 0 });
    const sum = {
      sessions: (localSum.sessions||0) + extSum.sessions,
      boxes: sumTmp.boxes,
      profit: Math.round(sumTmp.profit * 100) / 100,
      sessions_with_box: extSum.sessions_with_box || (localSum.sessions||0),
      local_boxes: localSum.boxes || 0,
      ext_boxes: extSum.boxes || 0
    };

    // 明细：本地优先，再补外部
    // 按场次聚合（不是每盒一条，否则列表太长）
    const localDetail = db.prepare(`SELECT
        b.session_id,
        c.room_id, c.uid,
        COALESCE(c.uname, b.session_id) AS anchor_name,
        MIN(b.ts_ms) AS first_ts,
        MAX(b.ts_ms) AS last_ts,
        COALESCE(SUM(COALESCE(b.box_num,1)),0) AS blind_box_count,
        COALESCE(SUM(b.profit_yuan),0) AS blind_box_profit,
        COALESCE(SUM(b.cost_yuan),0) AS blind_box_cost,
        COUNT(DISTINCT b.uid) AS players
      FROM blind_box b
      LEFT JOIN channel c ON c.uid = CASE
        -- off-{uid}-{date} 格式：取第二段
        WHEN b.session_id LIKE 'off-%'
          THEN CAST(substr(b.session_id, 5, instr(substr(b.session_id,5),'-')-1) AS INTEGER)
        -- 普通 {uid}-{ts} 格式：取第一段
        ELSE CAST(substr(b.session_id,1,instr(b.session_id,'-')-1) AS INTEGER)
      END
      WHERE b.ts_ms>=? AND b.ts_ms<?${uidSqlB}
      GROUP BY b.session_id
      ORDER BY MAX(b.ts_ms) DESC LIMIT 100`).all(bxFrom, rg.to, ...uidParam).map(x => ({
        ...x,
        start_time: new Date(x.first_ts).toLocaleString('zh-CN',{hour12:false}),
        src: 'local'
      }));

    const extDetail = db.prepare(`SELECT room_id, anchor_name, start_time, blind_box_count, blind_box_profit,
        gift, guard, super_chat, total_revenue
      FROM ext_session WHERE start_time>=? AND start_time<?${cond}${extNameSql} AND blind_box_count>0
      ORDER BY start_time DESC LIMIT 100`).all(...params, ...extNameParam).map(x => ({ ...x, src: 'ext' }));

    // 合并后按时间倒序，取前 100
    const detail = [...localDetail, ...extDetail]
      .sort((a,b) => String(b.start_time) < String(a.start_time) ? -1 : 1)
      .slice(0, 100);

    return { days, sum, byAnchor, byDay, detail };
  },

  // 单场盲盒详情
  // 按主播查盲盒明细（跨场次）
  '/api/blindbox/anchor': (q) => {
    const rg = parseRange(q, 30);
    const uid = Number(q.get('uid')) || 0;
    if (!uid) return { error: 'need uid' };

    const rows = db.prepare(`SELECT
        b.ts_ms, b.uid,
        COALESCE(u.uname, b.uname) AS uname,
        b.box_name, b.cost_yuan, b.revealed_gift, b.revealed_yuan, b.profit_yuan, b.raw_extra,
        COALESCE(b.box_num,1) AS box_num, COALESCE(b.box_price,0) AS box_price
      FROM blind_box b
      LEFT JOIN live_session l ON l.session_id = b.session_id
      LEFT JOIN channel c ON c.uid = l.uid
      LEFT JOIN user u ON u.uid = b.uid AND b.uid > 0
      WHERE (l.uid = ? OR c.uid = ?) AND b.ts_ms>=? AND b.ts_ms<?
      ORDER BY b.ts_ms DESC LIMIT 500`).all(uid, uid, rg.from, rg.to).map(r => {
        let name = (r.revealed_gift || '').trim();
        if (!name && r.raw_extra) {
          try {
            const x = JSON.parse(r.raw_extra);
            name = (x.gift_name || (Array.isArray(x.gift_names) && x.gift_names[0]) ||
                    (x.blind && x.blind.revealed_gift) || '').trim();
          } catch (e) {}
        }
        // 【2026-12-11】一批多个盲盒时，把按礼物种类聚合的明细也带上，
        // 前端「明细」按钮要用；单个盲盒不返回，省流量。
        if (Number(r.box_num) > 1 && r.raw_extra) {
          try {
            const x = JSON.parse(r.raw_extra);
            const bl = (x.blind && x.blind.revealed_list) || [];
            r.revealed_list = bl.map(function(v){
              return { name: v.name || '', num: Number(v.num) || 0, coin: (Number(v.coin) || 0) / 1000 };
            });
          } catch (e) { r.revealed_list = []; }
        }
        delete r.raw_extra;
        r.revealed_gift = name;
        return r;
      });

    return {
      // 【2026-12-10】一批买多个时 cost_yuan 是「这一批的总价」，
      // 所以盒数要按 box_num 累加，而不是按行数
      boxes: rows.reduce((a, r) => a + (Number(r.box_num) || 1), 0),
      batches: rows.length,
      cost: Math.round(rows.reduce((a, r) => a + (r.cost_yuan || 0), 0) * 100) / 100,
      profit: Math.round(rows.reduce((a, r) => a + (r.profit_yuan || 0), 0) * 100) / 100,
      players: new Set(rows.map(r => r.uid)).size,
      rows
    };
  },

  '/api/blindbox/session': (q) => {
    const sid = q.get('sid') || '';
    if (!sid) return { error: 'need sid' };
    const rows = db.prepare(`SELECT
        b.ts_ms, b.uid,
        COALESCE(u.uname, b.uname) AS uname,
        b.box_name, b.cost_yuan, b.revealed_gift, b.revealed_coin, b.revealed_yuan, b.profit_yuan,
        b.raw_extra
      FROM blind_box b
      LEFT JOIN user u ON u.uid = b.uid AND b.uid > 0
      WHERE b.session_id = ?
      ORDER BY b.ts_ms ASC`).all(sid).map(r => {
        // revealed_gift 68% 是空串，真实名字在 raw_extra 里
        let name = (r.revealed_gift || '').trim();
        if (!name && r.raw_extra) {
          try {
            const x = JSON.parse(r.raw_extra);
            name = (x.gift_name || (Array.isArray(x.gift_names) && x.gift_names[0]) ||
                    (x.blind && x.blind.revealed_gift) || '').trim();
          } catch (e) {}
        }
        delete r.raw_extra;
        r.revealed_gift = name;
        return r;
      });

    const ch = db.prepare(`SELECT c.uname, c.room_id, l.start_ms, l.title, l.duration_min
      FROM live_session l LEFT JOIN channel c ON c.uid = l.uid
      WHERE l.session_id = ?`).get(sid);

    const sum = {
      boxes: rows.length,
      cost: Math.round(rows.reduce((a,r) => a + (r.cost_yuan||0), 0) * 100) / 100,
      profit: Math.round(rows.reduce((a,r) => a + (r.profit_yuan||0), 0) * 100) / 100,
      players: new Set(rows.map(r => r.uid)).size
    };
    return { session_id: sid, channel: ch || null, sum, rows };
  },

  // 粉丝监控：每个主播的实时粉丝数 + 24h/7日增长
  '/api/fans/monitor': (q) => {
    // 时间筛选：from/to（毫秒）、month=YYYY-MM、day=YYYY-MM-DD，缺省最近 24 小时
    // 只作用于「粉丝数」这块；粉丝团成员明细没有历史快照，不参与筛选
    let d1v, d7v, now;
    {
      const qFrom = Number(q.get('from')) || 0;
      const qTo = Number(q.get('to')) || 0;
      const _mo = q.get('month');
      const _dy = q.get('day');
      if (qFrom > 0) { d1v = qFrom; now = qTo > 0 ? qTo : Date.now(); }
      else if (_mo) { const [y, m] = _mo.split('-').map(Number); d1v = new Date(y, m - 1, 1).getTime(); now = new Date(y, m, 1).getTime(); }
      else if (_dy) { const [y, m, d] = _dy.split('-').map(Number); d1v = new Date(y, m - 1, d).getTime(); now = d1v + 86400000; }
      else { now = Date.now(); d1v = now - 24 * 3600 * 1000; }
      d7v = d1v - 6 * 24 * 3600 * 1000;
    }

    // 每个主播的最新快照
    const latest = db.prepare(`
      SELECT f.uid, f.ts_ms, f.fans, f.guard_total,
        c.uname, c.face_url, c.room_id, c.group_name
      FROM fans_snapshot f
      JOIN (SELECT uid, MAX(ts_ms) mx FROM fans_snapshot GROUP BY uid) m
        ON m.uid = f.uid AND m.mx = f.ts_ms
      LEFT JOIN channel c ON c.uid = f.uid
      WHERE COALESCE(c.hidden,0) = 0`).all();

    // 24 小时前 / 7 天前的基准值
    // 优先用「目标时刻之前最近的一条」；如果快照历史还不够长（比如刚上线），
    // 就退而求其次用「现存最早的一条」，并在返回值里标明用的是哪种基准
    const near = (uid, target) => {
      const r = db.prepare(`SELECT fans, ts_ms FROM fans_snapshot
        WHERE uid=? AND ts_ms<=? ORDER BY ts_ms DESC LIMIT 1`).get(uid, target);
      if (r) return { fans: r.fans, ts: r.ts_ms, exact: true };
      // 兜底 1：fans_daily 有每天收盘的粉丝绝对数，比快照历史长得多（2026-03 起）
      // 用它补「本月 / 近30天 / 近1年 / 全部」这些早期区间的基线
      try {
        const day = new Date(target).toISOString().slice(0, 10);
        const d = db.prepare(`SELECT fans_count, date FROM fans_daily
          WHERE uid=? AND date<? ORDER BY date DESC LIMIT 1`).get(uid, day);
        if (d && d.fans_count > 0) {
          return { fans: d.fans_count, ts: new Date(d.date + 'T00:00:00+08:00').getTime(), exact: false, src: 'daily' };
        }
      } catch (e) {}
      // 兜底 2：目标时刻早于所有数据 → 用 fans_daily 的【最早一条】当基线
      // 【bug 修复 2026-12-10】原来直接跳到「最早快照」（12-07 才有），
      // 结果「近一年」的基线比「本月」还晚，算出来增长反而更少。
      try {
        const d0 = db.prepare(`SELECT fans_count, date FROM fans_daily
          WHERE uid=? AND fans_count>0 ORDER BY date ASC LIMIT 1`).get(uid);
        if (d0 && d0.fans_count > 0) {
          return {
            fans: d0.fans_count,
            ts: new Date(d0.date + 'T00:00:00+08:00').getTime(),
            exact: false, src: 'daily-first', capped: true,
            cappedAt: d0.date
          };
        }
      } catch (e) {}
      // 兜底 3：最早的一条快照
      const e = db.prepare(`SELECT fans, ts_ms FROM fans_snapshot
        WHERE uid=? ORDER BY ts_ms ASC LIMIT 1`).get(uid);
      return e ? { fans: e.fans, ts: e.ts_ms, exact: false, src: 'snap-first', capped: true,
        cappedAt: new Date(e.ts_ms).toISOString().slice(0, 10) } : null;
    };

    const rows = latest.map(x => {
      // 口径必须是「区间末端 - 区间起点」，不能拿当前最新值去减起点，
      // 否则选「昨天」算出来的是「到现在」的增长，和「今天」几乎一样。
      const b24 = near(x.uid, d1v);
      const b7 = near(x.uid, d7v);
      const endS = near(x.uid, now);          // 区间末端的快照（可能不是最新那条）
      const endFans = endS ? endS.fans : x.fans;
      return {
        uid: x.uid, uname: x.uname || ('UID ' + x.uid),
        face_url: x.face_url, room_id: x.room_id, group_name: x.group_name,
        fans: x.fans, guard_total: x.guard_total,
        ts_ms: x.ts_ms,
        fans_24h: b24 ? b24.fans : null,
        growth_24h: b24 ? (endFans - b24.fans) : null,
        exact_24h: b24 ? b24.exact : false,
        base_24h_ms: b24 ? b24.ts : 0,
        capped_24h: !!(b24 && b24.capped),
        capped_at: (b24 && b24.cappedAt) || '',
        fans_7d: b7 ? b7.fans : null,
        growth_7d: b7 ? (endFans - b7.fans) : null,
        exact_7d: b7 ? b7.exact : false,
        base_7d_ms: b7 ? b7.ts : 0
      };
    }).sort((a, b) => (b.growth_24h || 0) - (a.growth_24h || 0));

    const tot = rows.reduce((a, r) => a + (r.fans || 0), 0);
    const g24 = rows.reduce((a, r) => a + (r.growth_24h || 0), 0);

    // 采集时间
    let lastAt = 0;
    try { const m = st.getMeta.get('fans_monitor_at'); lastAt = m ? Number(m.v) : 0; } catch (e) {}

    return {
      rows, total: rows.length,
      sum_fans: tot, sum_growth_24h: g24,
      growth: g24,                       // 与区间同名，前端统一读这个
      from: d1v, to: now,
      last_collect: lastAt
    };
  },

  // 单个主播的粉丝趋势（最近 N 天）
  '/api/fans/trend': (q) => {
    const uid = Number(q.get('uid')) || 0;
    const days = Math.min(Number(q.get('days')) || 7, 30);
    if (!uid) return { rows: [] };
    const since = Date.now() - days * 24 * 3600 * 1000;
    const rows = db.prepare(`SELECT ts_ms, fans, guard_total FROM fans_snapshot
      WHERE uid=? AND ts_ms>=? ORDER BY ts_ms`).all(uid, since);
    return { uid, days, rows };
  },

  // ===== 实时仪表板 =====
  '/api/liveboard': () => {
    const _lbCk = 'liveboard:cache5s';
    const _lbHit = CACHE.get(_lbCk);
    if (_lbHit && Date.now() - _lbHit.t < 5000) return cacheGet(_lbHit);
    const living = db.prepare(`
      SELECT l.session_id, l.uid, c.uname, c.face_url, c.room_id, c.group_name,
        l.title, l.start_ms,
        l.danmaku_count, l.interaction_count, l.total_income, l.pay_user_count,
        (SELECT online_count FROM snapshot s WHERE s.uid=l.uid ORDER BY s.ts_ms DESC LIMIT 1) AS online,
        (SELECT MAX(online_count) FROM snapshot s WHERE s.uid=l.uid AND s.ts_ms>=l.start_ms) AS peak_online,
        (SELECT AVG(NULLIF(online_count,0)) FROM snapshot s WHERE s.uid=l.uid AND s.ts_ms>=l.start_ms) AS avg_online
      FROM live_session l LEFT JOIN channel c ON c.uid=l.uid
      WHERE l.status='live' ORDER BY online DESC`).all();

    const totalOnline = living.reduce((a, r) => a + (r.online || 0), 0);
    const totalDanmaku = living.reduce((a, r) => a + (r.danmaku_count || 0), 0);

    // 历史同时在线曲线（近 6 小时，每 10 分钟）
    const cut = Date.now() - 6 * 3600000;
    // 【2026-12-10 修】原来直接 SUM(online_count) 会把同一桶内每个主播的
    // 多条快照全加起来（50 主播 × 6 次快照 ≈ 300 行），算出十万级的假同接。
    // 正确做法：先按「桶 + 主播」取峰值，再跨主播求和。
    // [2026-12-14 修] 原来是 online_count>0，没过滤 is_living。
    //   snapshot 里主播下播后 online_count 仍有残留（实测 is_living=0 但 online_count=68），
    //   这些幽灵数据被算进曲线，导致「没人播」时段也压在几千下不来。
    //   现在必须 is_living=1 才算在播。
    const rawTrend = db.prepare(`
      SELECT b * 600000 AS bucket,
        COUNT(*) AS live_channels,
        SUM(v) AS total_online
      FROM (
        SELECT CAST(ts_ms/600000 AS INTEGER) b, uid, MAX(online_count) v
        FROM snapshot WHERE ts_ms>=? AND is_living=1 AND online_count>0
        GROUP BY b, uid
      ) GROUP BY b ORDER BY b`).all(cut);

    // 补齐空桶：没有任何人在播的 10 分钟就是 0，不能跳过
    const byB = new Map();
    for (const r of rawTrend) byB.set(Number(r.bucket), r);
    const trend = [];
    const STEP = 600000;
    const b0 = Math.floor(cut / STEP) * STEP;
    const b1 = Math.floor(Date.now() / STEP) * STEP;
    for (let t = b0; t <= b1; t += STEP) {
      const hit = byB.get(t);
      trend.push(hit || { bucket: t, live_channels: 0, total_online: 0 });
    }

    const _lbRes = { living, totals: { channels: living.length, online: totalOnline, danmaku: totalDanmaku }, trend };
    cacheSet(_lbCk, { t: Date.now(), v: _lbRes });
    return _lbRes;
  },

  // 概览统计
  // 统计只算「完整采集」的场次（data_quality='full'）
  // 12-02~12-06 早期数据很多主播没采到，计入会严重拉低均值
  // 概览页：按月统计（走统一数据层，支持跨分界）
  // 主播日报「按月」：一次返回整月每天的汇总（避免前端循环 31 个请求）

  // 【2026-12-12 新增】年度汇总：这一年里每个月的汇总
  // 前端 index.html:3177 一直在调 /api/report/yearly，但后端从来没有这个路由 → 404 → 年度视图白屏。
  //
  // 口径：**逐月复用 monthBoard()**，保证「年度页看到的某个月」和「月视图看到的同一个月」数字一致。
  //   之前踩过坑：同一个数在不同页面用不同算法，两块数字对不上（详情页 vs 列表页）。
  //   代价是 12 次月聚合，实测约 40ms，可接受；缓存 3 分钟。
  //
  // 范围：只返回 2026 及以后。
  //   2025 的数据确实在库里（月表 2025-08~12），但 2025-09~11 只有月表、没有场次明细，
  //   口径和后面不一致，混进年度对比会失真。用户已确认：2025 不显示。
  '/api/report/yearly': (q) => {
    const year = String(q.get('year') || new Date().getFullYear());
    const uid = Number(q.get('uid')) || 0;
    const ck = 'yearly:' + year + ':' + uid;
    const hit = CACHE.get(ck);
    if (hit && Date.now() - hit.t < 180000) return cacheGet(hit);

    const y = Number(year);
    // 只做 2026 及以后（用户确认）
    const MIN_YEAR = 2026;
    if (!(y >= MIN_YEAR)) {
      const empty = { year: y, uid, rows: [],
        sum: { months: 0, sessions: 0, minutes: 0, danmaku: 0, interaction: 0, payers: 0, gift: 0, guard: 0, sc: 0, revenue: 0 },
        note: '只统计 ' + MIN_YEAR + ' 及以后（2025 年数据仅有月表，口径不一致）' };
      cacheSet(ck, { t: Date.now(), v: empty });
      return empty;
    }

    const rows = [];
    for (let m = 1; m <= 12; m++) {
      const month = y + '-' + String(m).padStart(2, '0');
      // 未来的月份直接跳过
      const mStart = new Date(y, m - 1, 1).getTime();
      if (mStart > Date.now()) break;

      let list;
      try { list = monthBoard(month); } catch (e) {
        log('[yearly] ' + month + ' 聚合失败: ' + e.message);
        continue;
      }
      if (uid > 0) list = list.filter(r => Number(r.uid) === uid);
      if (!list.length) continue;

      // 把 全部主播的月度数据汇总成一行
      let sessions = 0, minutes = 0, danmaku = 0, interaction = 0, payers = 0;
      let gift = 0, guard = 0, sc = 0, revenue = 0, activeDays = 0;
      for (const r of list) {
        sessions += Number(r.sessions) || 0;
        minutes += (Number(r.hours) || 0) * 60;
        danmaku += Number(r.danmaku) || 0;
        interaction += Number(r.interaction) || 0;
        payers += Number(r.payers) || 0;
        gift += Number(r.gift) || 0;
        guard += Number(r.guard) || 0;
        sc += Number(r.sc) || 0;
        revenue += Number(r.revenue) || 0;
        activeDays += Number(r.valid_days || r.active_days || 0) || 0;
      }
      if (!sessions && !revenue && !danmaku) continue;

      rows.push({
        month,
        sessions,
        active_days: activeDays,
        minutes: Math.round(minutes),
        danmaku: Math.round(danmaku),
        interaction: Math.round(interaction),
        payers,
        // 【2026-12-12】不要在累加中间取整：79 位主播 × 4 个金额字段，
        // 每项 round 一次会累计出 ￥…的假误差（实测与 monthly-all 对不上）。
        // 只在最终输出时取两位。
        gift, guard, sc, revenue
      });
    }

    // 各月行统一在这里取两位（累加过程保持原值，避免逐项取整累积误差）
    for (const r of rows) {
      for (const k of ['gift', 'guard', 'sc', 'revenue']) r[k] = Math.round(r[k] * 100) / 100;
    }

    const sum = rows.reduce((a, r) => {
      a.months++;
      a.sessions += r.sessions; a.minutes += r.minutes; a.danmaku += r.danmaku;
      a.interaction += r.interaction; a.payers += r.payers;
      a.gift += r.gift; a.guard += r.guard; a.sc += r.sc; a.revenue += r.revenue;
      return a;
    }, { months: 0, sessions: 0, minutes: 0, danmaku: 0, interaction: 0, payers: 0, gift: 0, guard: 0, sc: 0, revenue: 0 });
    // 统一在最后取两位（各月的合计也已在此取整，保证年度合计 = 12 个月之和）
    for (const k of ['gift', 'guard', 'sc', 'revenue']) sum[k] = Math.round(sum[k] * 100) / 100;

    const res = { year: y, uid, rows, sum };
    cacheSet(ck, { t: Date.now(), v: res });
    return res;
  },

  '/api/report/month-days': (q) => {
    const month = q.get('month') || localMonth();
    const uid = Number(q.get('uid')) || 0;
    const ck4 = 'mdays:' + month + ':' + uid;
    const h4 = CACHE.get(ck4);
    if (h4 && Date.now() - h4.t < 180000) return cacheGet(h4);

    const [yy, mm] = month.split('-').map(Number);
    const mStart = new Date(yy, mm - 1, 1).getTime();
    const mEnd = new Date(yy, mm, 1).getTime();

    // 本地（12-07 之后）
    const localRows = db.prepare(`SELECT date(l.start_ms/1000,'unixepoch','localtime') d,
        SUM(CASE WHEN l.session_id LIKE 'off-%' THEN 0 ELSE 1 END) n,
        COALESCE(SUM(CASE WHEN l.session_id NOT LIKE 'off-%' THEN COALESCE(l.duration_min,0) ELSE 0 END),0) mins,
        COALESCE(SUM(l.danmaku_count),0) dm,
        COALESCE(SUM(l.interaction_count),0) ia,
        COALESCE(SUM(l.pay_user_count),0) payers,
        COALESCE(SUM(l.total_income),0) rev
      FROM live_session l JOIN channel c ON c.uid=l.uid
      WHERE COALESCE(c.hidden,0)=0 AND l.start_ms>=? AND l.start_ms<?
        ${uid ? 'AND l.uid=' + uid : ''}
      GROUP BY d`).all(Math.max(mStart, CUTOVER_MS), mEnd);

    // 外部数据源（12-07 之前）
    let extRows = [];
    if (mStart < CUTOVER_MS) {
      const aliases = uid ? db.prepare('SELECT uname FROM channel WHERE uid=?').get(uid) : null;
      const nmFilter = aliases ? " AND anchor_name=?" : '';
      const params = [localStampStr(mStart), localStampStr(Math.min(mEnd, CUTOVER_MS))];
      if (aliases) params.push(aliases.uname);
      extRows = db.prepare(`SELECT date(start_time) d, COUNT(*) n,
          COALESCE(SUM(duration_min),0) mins, COALESCE(SUM(danmaku_count),0) dm,
          0 ia, 0 payers, COALESCE(SUM(total_revenue),0) rev
        FROM ext_session WHERE start_time>=? AND start_time<? ${nmFilter}
        GROUP BY d`).all(...params);
    }

    const dayMap = new Map();
    for (const r of extRows) dayMap.set(r.d, { ...r, src: 'ext' });
    for (const r of localRows) dayMap.set(r.d, { ...r, src: 'local' });
    const rows = [...dayMap.values()].sort((a, b) => a.d < b.d ? -1 : 1);

    const res = { month, uid, rows };
    cacheSet(ck4, { t: Date.now(), v: res });
    return res;
  },

  // 月度直播页：一次性返回所有主播的当月汇总（避免前端发 全部主播请求）
  '/api/report/monthly-all': (q) => {
    const month = q.get('month') || localMonth();
    const ck3 = 'mall:' + month;
    const h3 = CACHE.get(ck3);
    // 【2026-12-10 修】cacheGet 解析失败会返回 undefined，handler 跟着返回 undefined，
    // 响应层再取 body.length 就抛「Cannot read properties of undefined」。
    // 这里只在真的拿到值时才用缓存，否则重新计算。
    if (h3 && Date.now() - h3.t < 180000) {
      const c3 = cacheGet(h3);
      if (c3 !== undefined && c3 !== null) return c3;
    }

    const rows = monthBoard(month);
    const out = rows.map(r => ({
      uid: r.uid, uname: r.uname, group_name: r.group_name,
      sessions: r.sessions || 0,
      days: r.valid_days || r.active_days || 0,
      duration: Math.round((r.hours || 0) * 60),
      danmaku: r.danmaku || 0,
      pay: r.payers || 0,
      gift: r.gift || 0,
      guard: r.guard || 0,
      sc: r.sc || 0,
      total: r.revenue || 0,
      src: r.src
    })).filter(r => r.sessions > 0 || r.total > 0);

    const res = { month, rows: out };
    cacheSet(ck3, { t: Date.now(), v: res });
    return res;
  },

  '/api/overview/stats': (q) => {
    const month = q.get('month') || localMonth();
    const ck2 = 'ovstat:' + month;
    const hit2 = CACHE.get(ck2);
    if (hit2 && Date.now() - hit2.t < 120000) return cacheGet(hit2);
    // 概览只要几个汇总数，直接聚合，不走 monthBoard（省 4 秒）
    const [yy0, mm0] = month.split('-').map(Number);
    const ms0 = new Date(yy0, mm0 - 1, 1).getTime();
    const me0 = new Date(yy0, mm0, 1).getTime();
    let sessions = 0, danmaku = 0, income = 0, guards = 0;
    let livingSessions = 0;

    if (isExtMonth(month)) {
      // 12-07 之前：月表
      const ym = month.replace('-', '');
      const r = db.prepare(`SELECT COUNT(*) n, COALESCE(SUM(danmaku_total),0) dm,
          COALESCE(SUM(revenue),0) rev, COALESCE(SUM(guard),0) gd
        FROM external_stats WHERE month=?`).get(ym);
      sessions = r.n || 0; danmaku = r.dm; income = r.rev; guards = r.gd;
      livingSessions = r.n || 0;
    } else {
      // 12 月：12-07 之后本地（12-01~12-06 走 ext_session 明细）
      const pre = db.prepare(`SELECT COUNT(*) n, COALESCE(SUM(danmaku_count),0) dm,
          COALESCE(SUM(total_revenue),0) rev, COALESCE(SUM(guard),0) gd
        FROM ext_session WHERE start_time>=? AND start_time<?`).get(localStampStr(ms0), localStampStr(CUTOVER_MS));
      sessions += pre.n || 0; danmaku += pre.dm; income += pre.rev; guards += pre.gd;

      const l = db.prepare(`SELECT
          SUM(CASE WHEN l.session_id LIKE 'off-%' THEN 0 ELSE 1 END) n,
          COALESCE(SUM(l.danmaku_count),0) dm,
          COALESCE(SUM(l.total_income),0) rev,
          COALESCE(SUM(l.guard_income),0) gd
        FROM live_session l JOIN channel c ON c.uid=l.uid
        WHERE COALESCE(c.hidden,0)=0 AND l.start_ms>=? AND l.start_ms<?`).get(Math.max(ms0, CUTOVER_MS), me0);
      sessions += l.n || 0; danmaku += l.dm; income += l.rev; guards += l.gd;
      livingSessions = sessions;
    }
    const chN = db.prepare('SELECT COUNT(*) n FROM channel WHERE COALESCE(hidden,0)=0').get().n;
    const living = db.prepare("SELECT COUNT(*) n FROM channel c WHERE COALESCE(c.hidden,0)=0 AND c.is_living=1").get().n;
    // 全月弹幕发言人数（本地有明细的月份才算得准）
    // 发言用户：323 万行 COUNT(DISTINCT) 要 3 秒，绝不能同步算
    // 只从缓存读，计算在后台定时任务里做（见 warmUserCache）
    let users = 0;
    if (!isExtMonth(month)) {
      const uh = CACHE.get('ovusers:' + month);
      if (uh) users = cacheGet(uh);
    }
    // 收入结构 + 日均/峰值（一次算好给前端）
    const [yy1, mm1] = month.split('-').map(Number);
    const daysInM = new Date(yy1, mm1, 0).getDate();
    const today = new Date();
    const elapsed = (yy1 === today.getFullYear() && mm1 === today.getMonth() + 1) ? today.getDate() : daysInM;

    let dailyRows = [];
    if (isExtMonth(month)) {
      const ym1 = month.replace('-', '');
      dailyRows = db.prepare(`SELECT revenue FROM external_stats WHERE month=?`).all(ym1);
    } else {
      dailyRows = db.prepare(`SELECT date(l.start_ms/1000,'unixepoch','localtime') d,
          COALESCE(SUM(l.total_income),0) revenue
        FROM live_session l JOIN channel c ON c.uid=l.uid
        WHERE COALESCE(c.hidden,0)=0 AND l.start_ms>=? AND l.start_ms<?
        GROUP BY d`).all(Math.max(ms0, CUTOVER_MS), me0);
    }
    const dailyVals = dailyRows.map(x => x.revenue || 0).filter(v => v > 0);
    const avgDaily = elapsed > 0 ? Math.round(income / elapsed) : 0;
    const maxDaily = dailyVals.length ? Math.round(Math.max(...dailyVals)) : 0;

    const result = {
      month, channels: chN, living_sessions: livingSessions,
      sessions, danmaku, income, guards, users,
      avg_daily: avgDaily, max_daily: maxDaily,
      is_mixed: month >= '2026-12', dataSource: isExtMonth(month) ? 'ext' : 'local'
    };
    cacheSet(ck2, { t: Date.now(), v: result });
    return result;
  },

  '/api/stats': () => {
    // 口径统一：排除 off-% 下播容器 + 排除假场次（弹幕0互动0）
    // 这样和 /api/channels 的累加完全一致
    // 口径：
    //   场次数  → 排除 off-% 容器（容器不算场次）
    //   弹幕/收入 → 包含 off-% （下播后的礼物属于总流水）
    const NO_OFF = "l.start_ms>=" + CUTOVER_MS + " AND l.session_id NOT LIKE 'off-%' AND NOT (l.danmaku_count=0 AND l.interaction_count=0)";
    const ALLS = "l.start_ms>=" + CUTOVER_MS + " AND NOT (l.danmaku_count=0 AND l.interaction_count=0 AND COALESCE(l.total_income,0)=0)";
    const r = db.prepare('SELECT COUNT(*) n FROM live_session l WHERE ' + NO_OFF).get();
    const rd = db.prepare('SELECT COALESCE(SUM(l.danmaku_count),0) dm FROM live_session l WHERE ' + NO_OFF).get();
    const ri = db.prepare('SELECT COALESCE(SUM(l.total_income),0) inc FROM live_session l WHERE ' + ALLS).get();
    const r2 = { dm: rd.dm, inc: ri.inc };
    return {
      channels: db.prepare('SELECT COUNT(*) n FROM channel WHERE COALESCE(hidden,0)=0').get().n,
      sessions: r.n,
      sessions_all: db.prepare('SELECT COUNT(*) n FROM live_session').get().n,
      danmaku: r2.dm,
      // 【2026-12-13 修】原来是 COUNT(*) FROM danmaku —— v2 里这张表不存在，
      // 而这个路由**没有任何 try/catch**，所以 /api/stats 一直返回 500（实测确认）。
      // 前端没调它，所以一直没人发现。改用 live_session 累计弹幕数。
      danmaku_all: db.prepare('SELECT COALESCE(SUM(danmaku_count),0) n FROM live_session').get().n,
      users: db.prepare('SELECT COUNT(*) n FROM user').get().n,
      income: r2.inc,
      living: db.prepare("SELECT COUNT(*) n FROM live_session WHERE status='live'").get().n
    };
  }
}
// ===== 紧凑存储兼容层 =====
// 主站接口原本读 danmaku 明细表；v2 没有这张表，改从 dm_blob 紧凑存储取
const compat = require("./lib/compat");

// ===== 【2026-12-11】单场详情结果缓存 =====
// 详情页要解压整场事件（44k 条弹幕 → 1.2 秒）。已结束的场次数据不再变。
// 缓存键：已结束 → 固定（含统计指纹，跑 recalc-stats 改了数据会自动失效）
//         直播中 → 按分钟分桶，最多落后 60 秒
// 改详情页的 HTML/JS 不影响这里；只有改 API 返回字段才需要清缓存。
(function () {
  const _orig = api['/api/session/detail'];
  if (typeof _orig !== 'function') return;
  // 用独立的小 LRU：主缓存 CACHE 限制单条 ≤50KB，而详情响应约 56KB，
  // 放进主缓存会被直接拒绝（防内存膨胀的设计），所以这里单独开一个。
  // 30 条 × 56KB ≈ 1.7MB，可接受。
  const DET_CACHE = new Map();
  // 【2026-12-11】30 → 150 → 400。
  // 同时在播最多七十多个，留足余量给「以后加主播」和热点已结束场次。
  // 400 条 × 约 56KB ≈ 22MB 上限，但只在真正被访问时才占（LRU 是懒加载）。
  const DET_MAX = 400;
  const detGet = (k) => {
    const v = DET_CACHE.get(k);
    if (!v) return null;
    DET_CACHE.delete(k); DET_CACHE.set(k, v);   // 触达即移到队尾（LRU）
    return v;
  };
  const detSet = (k, v) => {
    if (DET_CACHE.has(k)) DET_CACHE.delete(k);
    DET_CACHE.set(k, v);
    while (DET_CACHE.size > DET_MAX) DET_CACHE.delete(DET_CACHE.keys().next().value);
  };
  // ===== 磁盘缓存（已结束场次永久有效）=====
  // 内存 LRU 只留热点；磁盘缓存覆盖全部已结束场次：578 场 × 约 10KB(gz) ≈ 6MB。
  // 重启后仍然有效，不用重新解压整场事件。
  const fsz = require('fs'), fzp = require('path'), zlb = require('zlib');
  const DET_DIR = fzp.join(__dirname, '..', 'data', 'cache', 'detail');
  try { fsz.mkdirSync(DET_DIR, { recursive: true }); } catch (e) {}
  const safeId = (id) => String(id).replace(/[^A-Za-z0-9_-]/g, '_');
  const diskGet = (id, fp) => {
    try {
      const f = fzp.join(DET_DIR, safeId(id) + '.json.gz');
      if (!fsz.existsSync(f)) return null;
      const o2 = JSON.parse(zlb.gunzipSync(fsz.readFileSync(f)).toString('utf8'));
      // 指纹不符（数据变了 / 场次还在直播）→ 视为未命中
      if (!o2 || o2.fp !== fp) return null;
      return o2.v;
    } catch (e) { return null; }
  };
  const diskSet = (id, fp, v) => {
    try {
      const f = fzp.join(DET_DIR, safeId(id) + '.json.gz');
      const buf = zlb.gzipSync(JSON.stringify({ fp: fp, v: v }), { level: 6 });
      if (buf.length > 4 * 1024 * 1024) return;   // 单条超 4MB 不落盘，防异常
      fsz.writeFileSync(f, buf);
    } catch (e) {}
  };

  api['/api/session/detail'] = (q) => {
    const id = q.get('id');
    let ck = null, fp = null, ended = false;
    try {
      const lv = db.prepare('SELECT end_ms FROM live_session WHERE session_id=?').get(id);
      if (lv) {
        const st = db.prepare('SELECT guard_income, gift_income, sc_income, danmaku_count FROM dm_session_stat' +
          ' WHERE skey=(SELECT skey FROM session_map WHERE session_id=?)').get(id);
        fp = st ? [st.guard_income, st.gift_income, st.sc_income, st.danmaku_count].join('|') : 'nostat';
        ended = !!(lv.end_ms && lv.end_ms < Date.now() - 3600000);
        // 【2026-12-12】加版本前缀 v2：详情响应新增 pre_cutover 字段，
        // 旧磁盘缓存没有这个字段，必须让旧键失效（否则横幅永远不显示）
        // 【2026-12-13】再升到 v3：本次新增 concentration / top_n 两个字段，
        // 不升版本会因为磁盘缓存一直返回旧结构（踩过：代码改了、接口却没有新字段）
        ck = 'sdet2:' + id + ':' + (ended ? ('v5f' + fp) : String(Math.floor(Date.now() / 60000)));
        const hit = detGet(ck);
        if (hit) return hit;
        // 已结束场次：查磁盘（重启后依然有效）
        if (ended) {
          const dv = diskGet(id, 'v5f' + fp);
          if (dv) { detSet(ck, dv); return dv; }
        }
      }
    } catch (e) { ck = null; }
    const r = _orig(q);
    if (ck && r) {
      try { detSet(ck, r); } catch (e) {}
      if (ended && fp) { try { diskSet(id, 'v5f' + fp, r); } catch (e) {} }
    }
    return r;
  };
  console.log('[cache] 详情页 LRU 已启用（' + DET_MAX + ' 条上限）');
})();
// 概览页补「去重用户」：主站是从 danmaku 表 DISTINCT 算的（要扫 400 万行）
// v2 归档时已写入 dm_month_user，这里 O(1) 取出来
const _origOverviewStats = api["/api/overview/stats"];
api["/api/overview/stats"] = (q) => {
  const r = _origOverviewStats(q);
  try {
    let m = q.get("month");
    if (!m) { const d = new Date(); m = d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0"); }
    const u = db.prepare("SELECT COALESCE(SUM(spoke),0) s, COALESCE(SUM(paid),0) p, COUNT(*) n FROM dm_month_user WHERE month=?").get(m);
    if (u && u.n > 0) {
      r.uniq_speakers = u.s;   // 该月去重发言用户
      r.uniq_payers = u.p;     // 该月去重付费用户
      r.uniq_ready = true;
      // 直接补进已有字段：概览页本来就有「发言用户」卡片，
      // 主站从 danmaku 表 DISTINCT 算，v2 这张表是空的 → 用它兜底
      if (!r.users) { r.users = u.s; r.users_src = "v2"; }
    } else {
      r.uniq_ready = false;    // v2 还没累积到这个月的数据
    }
  } catch (e) { r.uniq_ready = false; }
  return r;
};

Object.assign(api, {
  // 某用户在各场次的明细统计（发言数 / 礼物 / SC / 进入次数）
  // 只需解码该用户出现过的场次，范围由 dm_user_pos 精确限定，不会全库扫
  "/api/user/sessions-detail": (q) => {
    const uid = Number(q.get('uid')) || 0;
    const page = Math.max(1, Number(q.get('page')) || 1);
    const size = Math.min(100, Math.max(10, Number(q.get('size')) || 20));
    if (!uid) return { total: 0, page: 1, size, rows: [] };
    const ck = 'usd:' + uid + ':' + page + ':' + size;
    const hit0 = CACHE.get(ck);
    if (hit0 && Date.now() - hit0.t < 60000) return hit0.v;

    // 1) 倒排位置（含 type），按场次聚合：type 1=弹幕 2=礼物 3=舰长 4=SC 5=进房
    const posBySk = new Map();
    try {
      const { getUserPositions } = require('../lib/pos-merge');
      for (const p of getUserPositions(db, uid)) {
        const sk = p[0]; let o = posBySk.get(sk);
        if (!o) { o = { total: 0, t1: 0, t5: 0, need: [] }; posBySk.set(sk, o); }
        o.total++;
        if (p[2] === 1) o.t1++;
        else if (p[2] === 5) o.t5++;
        else if (p[2] >= 2 && p[2] <= 4) o.need.push(p[1]);
      }
    } catch (e) { console.log('[user/sessions-detail] 倒排失败:', e.message); }

    // 2) 场次按开播时间排序，再分页
    const skList = Array.from(posBySk.keys());
    const startMap = new Map();
    for (let i = 0; i < skList.length; i += 500) {
      const chunk = skList.slice(i, i + 500);
      for (const r of db.prepare('SELECT skey, start_ms FROM session_map WHERE skey IN (' + chunk.map(() => '?').join(',') + ')').all(...chunk)) startMap.set(r.skey, r.start_ms || 0);
    }
    const all = skList.map(sk => ({ sk, start_ms: startMap.get(sk) || 0 })).sort((x, y) => y.start_ms - x.start_ms);
    const total = all.length;
    const pageRows = all.slice((page - 1) * size, page * size);

    // 3) 只解压「该用户位置所在的块」，按 uid 取出礼物/舰长/SC 金额与舰长等级
    const zlib = require('zlib');
    const { decodeEvents } = require('../lib/codec-decode');
    const isOfficialGuard = (t) => /^开通了(舰长|提督|总督)$/.test(String(t || ''));
    const rows = [];
    for (const item of pageRows) {
      const sk = item.sk, o = posBySk.get(sk);
      const sm = db.prepare('SELECT session_id, start_ms, uid FROM session_map WHERE skey=?').get(sk);
      if (!sm) continue;
      const ch = db.prepare('SELECT uname, face_url FROM channel WHERE uid=?').get(sm.uid);
      const ses = db.prepare('SELECT title, status, danmaku_count FROM live_session WHERE session_id=?').get(sm.session_id) || {};
      let gift = 0, sc = 0;
      const guardList = [];
      const addEv = (e) => {
        if (Number(e.uid) !== uid) return;
        if (e.type === 2) gift += Number(e.price) || 0;
        else if (e.type === 3) {
          const txt = String(e.text || '');
          if (isOfficialGuard(txt)) return;
          const m = /^(开通|续费)?(舰长|提督|总督)\s*(\d+)?\s*月?/.exec(txt);
          const lvName = m && m[2] ? m[2] : ({ 1: '总督', 2: '提督', 3: '舰长' }[Number(e.guardLevel) || 3] || '舰长');
          const months = m && m[3] ? Number(m[3]) : 1;
          guardList.push({ level: lvName, months: months, price: Number(e.price) || 0 });
        }
        else if (e.type === 4) sc += Number(e.price) || 0;
      };
      try {
        // 归档块：只解码覆盖到该用户位置（seq 范围）的块
        if (o.need.length) {
          const lo = Math.min(...o.need), hi = Math.max(...o.need);
          const needSet = new Set(o.need);
          for (const blk of db.prepare('SELECT seq_from, seq_to, payload FROM dm_blob WHERE skey=? AND seq_to>=? ORDER BY seq_from').all(sk, lo)) {
            if (blk.seq_from > hi) break;
            let has = false;
            for (const sq of needSet) { if (sq >= blk.seq_from && sq <= blk.seq_to) { has = true; break; } }
            if (!has) continue;
            let evs;
            try { evs = decodeEvents(JSON.parse(zlib.gunzipSync(blk.payload))); } catch (e) { continue; }
            for (const e of evs) {
              if (e.seq != null && !needSet.has(e.seq)) continue;
              addEv(e);
            }
          }
        }
        // 热区（正在直播的场次尚未归档）
        if (ses.status === 'live') {
          const hot = db.prepare('SELECT uid, type, text, extra, guard_level FROM dm_hot WHERE skey=? AND uid=?').all(sk, uid);
          for (const h of hot) {
            let price;
            try { const x = JSON.parse(h.extra || '{}'); if (h.type === 3) price = (Number(x.price) || 0) / 1000; else if (h.type === 2) price = (Number(x.total_coin) || 0) / 1000; else if (h.type === 4) price = Number(x.price) || 0; } catch (e) {}
            addEv({ uid: h.uid, type: Number(h.type), text: h.text || '', price: price, guardLevel: h.guard_level || 0 });
          }
        }
      } catch (err) { console.log('[user/sessions-detail] 解码失败:', err.message); }
      rows.push({
        session_id: sm.session_id, start_ms: sm.start_ms,
        uname: ch ? ch.uname : '', face_url: '/avatar/' + sm.uid, title: ses.title || '', status: ses.status || '',
        total_msgs: o.total, danmaku: o.t1, gift: Math.round(gift * 100) / 100,
        sc: Math.round(sc * 100) / 100, guard: guardList.length, guard_list: guardList, enter: o.t5
      });
    }
    const out = { total, page, size, rows };
    try { CACHE.set(ck, { t: Date.now(), v: out }); if (CACHE.size > 800) { for (const k of CACHE.keys()) { CACHE.delete(k); if (CACHE.size <= 500) break; } } } catch (e) {}
    return out;
  },

  "/api/session/replay": (q) => compat.replay(db, q),
  "/api/session/sc":     (q) => compat.sessionSc(db, q),
  "/api/user/danmaku":   (q) => compat.userDanmaku(db, q),
  "/api/user/session":   (q) => compat.userSession(db, q),
  "/api/danmaku":        (q) => {
    const _ck = 'dmc:' + q.toString();
    const _h = CACHE.get(_ck);
    if (_h && Date.now() - _h.t < 1500) return cacheGet(_h);
    const _v = compat.stream(db, q);
    try { cacheSet(_ck, { t: Date.now(), v: _v }); } catch (e) {}
    return _v;
  },
  // 跨场次时间窗（主站靠 idx_dm_ts，v2 按场次解码后过滤）
  "/api/danmaku/window": (q) => compat.timeWindow(db, q),
  // 本场洞察（词云 / Top5 / 舰长分层 / 盲盒）——主站前端从未展示过的数据
  "/api/session/insight": (q) => compat.sessionInsight(db, q)
});

// ===== 用户访问段聚合 =====
// 只按 session_id（直播间/场次）变化分段；同一场直播内进出多次不分段
// 用户回到同一场直播 = 同一个 session_id = 不分段（符合需求）
function buildVisits(rows) {
  const visits = [];
  let cur = null;
  for (const r of rows) {
    if (!cur || cur.session_id !== r.session_id) {
      cur = {
        index: visits.length + 1,
        session_id: r.session_id,
        first_ts: r.ts_ms,
        last_ts: r.ts_ms,
        count: 1,
        types: {},
        entries: 0,
        gift: 0, guard: 0, sc: 0,
        events: []
      };
      visits.push(cur);
    } else {
      cur.last_ts = r.ts_ms;
      cur.count++;
    }
    const t = r.type;
    cur.types[t] = (cur.types[t] || 0) + 1;
    if (t === 5) cur.entries++;

    let amt = 0;
    try {
      const x = JSON.parse(r.extra || "{}");
      if (t === 2) { amt = Number(x.yuan || 0); cur.gift += amt; }
      else if (t === 3) { amt = Number(x.price || 0) * Number(x.num || 1) / 1000; cur.guard += amt; }
      else if (t === 4) { amt = Number(x.price || 0); cur.sc += amt; }
    } catch (e) {}

    if (cur.events.length < 60) {
      let label = "", bg = "", gl = 0, num = 1;
      try {
        const x = JSON.parse(r.extra || "{}");
        bg = x.background || "";
        gl = Number(x.guard_level || 0);
        num = Number(x.num || 1);
      } catch (e) {}
      if (t === 5) label = "进入直播间";
      else if (t === 2) label = (r.text || "礼物") + (amt > 0 ? " ¥" + amt.toFixed(2) : "");
      else if (t === 3) label = (r.text || "上舰") + (amt > 0 ? " ¥" + amt.toFixed(2) : "") + (num > 1 ? " ×" + num + "月" : "");
      else if (t === 4) label = "¥" + (amt || 0).toFixed(2) + " " + (r.text || "");
      if (label) cur.events.push({ ts: r.ts_ms, type: t, label, bg, gl, num });
    }
  }

  const stmt = db.prepare("SELECT c.uname, l.title, l.status, l.start_ms, l.end_ms FROM live_session l JOIN channel c ON c.uid=l.uid WHERE l.session_id=?");
  for (const v of visits) {
    try {
      const info = stmt.get(v.session_id);
      v.uname = info ? info.uname : (v.session_id.startsWith("off-") ? "下播期间" : "未知");
      v.title = info ? info.title : "";
      v.status = info ? info.status : "";
      v.stream_start = info ? info.start_ms : 0;
      v.stream_end = info ? info.end_ms : 0;
    } catch (e) { v.uname = "未知"; }
    v.duration_min = Math.round((v.last_ts - v.first_ts) / 60000);
    v.gift = Math.round(v.gift * 100) / 100;
    v.guard = Math.round(v.guard * 100) / 100;
    v.sc = Math.round(v.sc * 100) / 100;
    v.sample = rows.filter(r => r.session_id === v.session_id && r.type === 1).slice(0, 5)
      .map(r => ({ t: new Date(r.ts_ms).toLocaleTimeString("zh-CN",{hour12:false}).slice(0,5), text: r.text || "" }));
  }
  return visits.reverse();
}

// ===== 访问日志 =====
// 记录：时间 / IP / 方法 / 路径 / 状态 / 耗时
// 轮转：单文件 10MB，最多保留 5 个
// 访问日志与录制日志放同一目录（上层 logs/），避免分散两处
const LOG_DIR = path.join(__dirname, '..', 'logs');
const LOG_DAYS = 7;                          // 保留天数
const LOG_TOTAL_MAX = 100 * 1024 * 1024;     // 总量上限 100MB
const LOG_ITEM_MAX = 20 * 1024 * 1024;       // 单文件上限 20MB（超了切分）
try { fs.mkdirSync(LOG_DIR, { recursive: true }); } catch (e) {}

function logFile() {
  const d = new Date();
  return path.join(LOG_DIR, 'access-' + d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0') + '.log');
}

// 清理：先按天数删过期的，再按总量从旧到新删
let _lastClean = 0;
function cleanLogs(force) {
  const now = Date.now();
  if (!force && now - _lastClean < 600000) return;   // 10 分钟内不重复扫
  _lastClean = now;
  try { fs.writeFileSync(path.join(LOG_DIR, '.lastclean'), String(now)); } catch (e) {}
  try {
    const files = fs.readdirSync(LOG_DIR)
      .filter(f => f.startsWith('access-'))
      .map(f => {
        const fp = path.join(LOG_DIR, f);
        let st;
        try { st = fs.statSync(fp); } catch (e) { return null; }
        return { name: f, path: fp, size: st.size, mtime: st.mtimeMs };
      })
      .filter(Boolean)
      .sort((a, b) => a.mtime - b.mtime);      // 旧的在前

    // 1) 超过 LOG_DAYS 天的删掉（用文件名里的日期，比 mtime 可靠）
    const cutoffMs = now - LOG_DAYS * 86400000;
    const cutoffDay = new Date(cutoffMs);
    const cp2 = (x) => String(x).padStart(2, '0');
    const cutoffStr = cutoffDay.getFullYear() + '-' + cp2(cutoffDay.getMonth() + 1) + '-' + cp2(cutoffDay.getDate());

    let list = files.filter(x => {
      const m = /access-(\d{4}-\d{2}-\d{2})/.exec(x.name);
      if (m && m[1] < cutoffStr) { try { fs.unlinkSync(x.path); } catch (e) {} return false; }
      return true;
    });

    // 2) 总量超 100MB 就从最旧的开始删
    let total = list.reduce((s2, x) => s2 + x.size, 0);
    while (total > LOG_TOTAL_MAX && list.length > 1) {
      const victim = list.shift();
      try { fs.unlinkSync(victim.path); total -= victim.size; } catch (e) {}
    }
  } catch (e) {}
}

function accessLog(ip, method, urlPath, status, ms) {
  try {
    const fp = logFile();
    // 单文件超 20MB 切分（同一天量太大时）
    try {
      const st = fs.statSync(fp);
      if (st.size > LOG_ITEM_MAX) {
        fs.renameSync(fp, fp.replace('.log', '-' + Date.now() + '.log'));
      }
    } catch (e) {}

    const d = new Date();
    const p2 = (x) => String(x).padStart(2, '0');
    const ts = d.getFullYear() + '-' + p2(d.getMonth() + 1) + '-' + p2(d.getDate())
      + ' ' + p2(d.getHours()) + ':' + p2(d.getMinutes()) + ':' + p2(d.getSeconds());
    const line = [ts, ip, method, urlPath, status, ms + 'ms'].join(' ') + '\n';
    fs.appendFileSync(fp, line, 'utf8');

    cleanLogs(false);   // 顺手检查清理（10 分钟最多一次）
  } catch (e) {}
}

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8' };

const { guardCheck, guardStats, clientIp } = require('./lib/ddosguard');

const server = http.createServer((req, res) => {
  // 熔断检查（白名单/单IP/全局）
  const g = guardCheck(req, res);
  if (!g.ok) return;

  // 并发闸门：同时处理的请求超上限就拒绝后来者
  const ip = clientIp(req);
  const isLocal = isPrivate(ip);

  // 访问日志：记录状态码和耗时（只记非静态资源，静态资源太多噪音）
  const _logT0 = Date.now();
  // 记录完整路径（带查询参数），太长截断防异常 URL
  const _logPath = req.url.length > 160 ? req.url.slice(0, 160) + '...' : req.url;
  res.on('finish', () => {
    const _lp = _logPath.split('?')[0];
    if (_lp === '/favicon.ico') return;
    // 静态资源不记（噪音）
    if (/\.(js|css|png|jpg|jpeg|svg|ico|woff2?)$/i.test(_lp)) return;
    // 管理后台的访问不记（只有自己会在用，记了等于污染统计）
    if (_lp === '/admin' || _lp.startsWith('/admin/')) return;
    accessLog(ip, req.method, _logPath, res.statusCode, Date.now() - _logT0);
  });

  if (!isLocal) {
    // 单 IP 限速
    if (RATE_LIMIT && !rateHit(ip)) {
      rejected++;
      res.writeHead(429, { 'Content-Type': 'text/html; charset=utf-8', 'Retry-After': '10' });
      return res.end('<meta charset="utf-8"><body style="background:#f7f8fa;color:#5c6370;'
        + 'font-family:system-ui;padding:80px;text-align:center">'
        + '<h1 style="font-size:20px;font-weight:600">请求太频繁</h1>'
        + '<p style="font-size:14px;margin-top:12px">请稍后再试（每 10 秒最多 ' + RATE_LIMIT + ' 次）</p></body>');
    }
    // 全局并发上限
    if (MAX_CONCURRENT && activeReq >= MAX_CONCURRENT) {
      rejected++;
      res.writeHead(503, { 'Content-Type': 'text/html; charset=utf-8', 'Retry-After': '5' });
      return res.end('<meta charset="utf-8"><body style="background:#f7f8fa;color:#5c6370;'
        + 'font-family:system-ui;padding:80px;text-align:center">'
        + '<h1 style="font-size:20px;font-weight:600">当前访问人数已满</h1>'
        + '<p style="font-size:14px;margin-top:12px">网站正在承受较多访问，请过几秒刷新重试</p></body>');
    }
  }

  activeReq++;
  if (activeReq > peakConcurrent) peakConcurrent = activeReq;

  let counted = true;
  const done = () => { if (!counted) return; counted = false; activeReq--; };
  res.on('finish', done);
  res.on('close', done);

  if (g.delay) { setTimeout(() => handleRequest(req, res), g.delay); return; }

  handleRequest(req, res);
});

// ===== 直播间管理（可视化）=====
function _setupCfgPath() { return process.env.CONFIG || path.join(__dirname, 'config.json'); }
function _setupReadCfg() { return JSON.parse(fs.readFileSync(_setupCfgPath(), 'utf8').replace(/^\uFEFF/, '')); }
function _setupWriteCfg(cfg) { const p = _setupCfgPath(); const tmp = p + '.tmp'; fs.writeFileSync(tmp, JSON.stringify(cfg, null, 2)); fs.renameSync(tmp, p); }
// 把 config.json 的频道（名字/room_id/分组）写进 channel 表。
// explicitUid 指定时连空分组也写（用于 /setup 改分组/清空分组）；启动同步时只写非空分组，不误清库里已有分组。
function _syncConfigChannelsToDb(explicitUid) {
  try {
    const cfg = _setupReadCfg();
    const has = db.prepare('SELECT uid FROM channel WHERE uid=?');
    const updG = db.prepare('UPDATE channel SET group_name=? WHERE uid=?');
    const updB = db.prepare("UPDATE channel SET room_id=COALESCE(NULLIF(?,0),room_id), uname=COALESCE(NULLIF(?,''),uname) WHERE uid=?");
    const ins = db.prepare('INSERT INTO channel (uid, uname, room_id, group_name) VALUES (?,?,?,?)');
    for (const c of (cfg.channels || [])) {
      const uid = Number(c.uid) || 0; if (!uid) continue;
      const g = String(c.group || '').trim();
      const room = Number(c.room_id) || 0;
      const uname = String(c.uname || '').trim();
      if (has.get(uid)) {
        if (g !== '' || Number(explicitUid) === uid) updG.run(g, uid);
        updB.run(room, uname, uid);
      } else {
        ins.run(uid, uname || ('UID ' + uid), room, g);
      }
    }
  } catch (e) { console.error('[config→db]', e.message); }
}
function _setupAllowed(req) {
  if (_isLocalDirect(req)) return true;
  return adminAuthed(req);
}
function _setupBody(req) { return new Promise(res => { let s = ''; req.on('data', d => { s += d; if (s.length > 200000) req.destroy(); }); req.on('end', () => res(s)); }); }
async function _handleSetupApi(req, res, p) {
  if (!_setupAllowed(req)) return json(res, { error: 'forbidden' }, 403, req);
  const bili = require('./lib/bili');
  try {
    if (req.method === 'GET' && p === '/api/setup/channels') {
      const cfg = _setupReadCfg();
      const live = {};
      const hid = {};
      try { for (const r of db.prepare('SELECT uid, is_living, hidden FROM channel').all()) { live[Number(r.uid)] = r.is_living ? 1 : 0; hid[Number(r.uid)] = r.hidden ? 1 : 0; } } catch (e) {}
      const channels = (cfg.channels || []).map(c => ({ uid: c.uid, room_id: c.room_id, uname: c.uname, group: c.group || '', living: live[Number(c.uid)] || 0, hidden: hid[Number(c.uid)] || 0 }));
      return json(res, { channels, config: _setupCfgPath() }, 200, req);
    }
    if (req.method === 'POST' && p === '/api/setup/channels/add') {
      const body = JSON.parse((await _setupBody(req)) || '{}');
      let rid = Number(body.room_id) || 0;
      let uid = Number(body.uid) || 0;
      let uname = String(body.uname || '').trim();
      let faceUrl = '';
      if (!(rid > 0) && !(uid > 0)) return json(res, { error: 'room_id 或 uid 至少要填一个' }, 400, req);
      if (!(rid > 0) && uid > 0) {
        // 按 uid 查直播间号（get_status_info_by_uids 返回 room_id / uname）
        try {
          const m = await bili.batchStatus([uid]);
          const x = m[String(uid)];
          if (x) { rid = Number(x.room_id) || 0; if (!uname) uname = String(x.uname || x.title || '').trim(); faceUrl = faceUrl || String(x.face || x.face_url || ''); }
        } catch (e) {}
      }
      if (!(rid > 0)) return json(res, { error: '查不到这个 uid 对应的直播间，请补填 room_id' }, 400, req);
      if (!uid || !uname) {
        try {
          const base = await bili.batchRoomBase([rid]);
          const x = base[String(rid)];
          if (x) { if (!uid) uid = Number(x.uid) || 0; if (!uname) uname = String(x.uname || '').trim(); faceUrl = faceUrl || String(x.face || x.face_url || ''); }
        } catch (e) {}
      }
      if (!uid) return json(res, { error: '查询不到这个直播间的 uid，请手动填写 uid' }, 400, req);
      const cfg = _setupReadCfg();
      cfg.channels = Array.isArray(cfg.channels) ? cfg.channels : [];
      if (cfg.channels.some(c => Number(c.uid) === uid || Number(c.room_id) === rid)) return json(res, { error: '这个直播间已经在名单里了' }, 409, req);
      const item = { uid, room_id: rid, uname: uname || ('UID ' + uid), group: String(body.group || '').trim() };
      cfg.channels.push(item);
      _setupWriteCfg(cfg);
      loadConfigMap();
      _syncConfigChannelsToDb(uid);
      try { db.prepare('UPDATE channel SET hidden=0 WHERE uid=?').run(uid); } catch (e) {}
      // 加入主播时一并抓取头像（写入 face_url 并预取头像缓存）
      if (faceUrl) {
        try { db.prepare('UPDATE channel SET face_url=? WHERE uid=?').run(faceUrl, uid); } catch (e) {}
        try { const _m2 = faceUrl.startsWith('https:') ? require('https') : require('http'); _m2.get(faceUrl, { headers: { 'User-Agent': 'Mozilla/5.0', 'Referer': 'https://www.bilibili.com/' } }, (r) => { if (r.statusCode === 200) { const ch2 = []; r.on('data', c => ch2.push(c)); r.on('end', () => { try { const d2 = require('path').join(__dirname, '..', 'data', 'avatars'); require('fs').mkdirSync(d2, { recursive: true }); require('fs').writeFileSync(require('path').join(d2, uid + '.img'), Buffer.concat(ch2)); } catch (e2) {} }); } else r.resume(); }).on('error', () => {}); } catch (e) {}
      }
      return json(res, { ok: true, channel: item }, 200, req);
    }
    if (req.method === 'POST' && p === '/api/setup/channels/delete') {
      const body = JSON.parse((await _setupBody(req)) || '{}');
      const uid = Number(body.uid) || 0;
      const cfg = _setupReadCfg();
      const before = (cfg.channels || []).length;
      cfg.channels = (cfg.channels || []).filter(c => Number(c.uid) !== uid);
      if (cfg.channels.length === before) return json(res, { error: '没有找到这个主播' }, 404, req);
      _setupWriteCfg(cfg);
      loadConfigMap();
      // 从名单删除 = 不再录制，同时从网站隐藏（历史数据保留）
      try { db.prepare('UPDATE channel SET hidden=1 WHERE uid=?').run(uid); } catch (e) {}
      return json(res, { ok: true, removed: before - cfg.channels.length }, 200, req);
    }
    if (req.method === 'POST' && p === '/api/setup/channels/update') {
      const body = JSON.parse((await _setupBody(req)) || '{}');
      const uid = Number(body.uid) || 0;
      const cfg = _setupReadCfg();
      const c = (cfg.channels || []).find(x => Number(x.uid) === uid);
      if (!c) return json(res, { error: '没有找到这个主播' }, 404, req);
      if (body.uname !== undefined) c.uname = String(body.uname || '').trim();
      if (body.group !== undefined) c.group = String(body.group || '').trim();
      if (body.room_id !== undefined) { const rid2 = Number(body.room_id) || 0; if (!(rid2 > 0)) return json(res, { error: 'room_id 必须是正整数' }, 400, req); c.room_id = rid2; }
      _setupWriteCfg(cfg);
      loadConfigMap();
      _syncConfigChannelsToDb(uid);
      if (body.hidden !== undefined) { try { _syncConfigChannelsToDb(uid); db.prepare('UPDATE channel SET hidden=? WHERE uid=?').run(Number(body.hidden) ? 1 : 0, uid); } catch (e) {} }
      return json(res, { ok: true, channel: c }, 200, req);
    }
    // ===== 分组管理 =====
    if (req.method === 'GET' && p === '/api/setup/groups') {
      const cfg = _setupReadCfg();
      const cnt = {};
      for (const c of (cfg.channels || [])) { const g = String(c.group || '').trim(); if (g) cnt[g] = (cnt[g] || 0) + 1; }
      return json(res, { groups: Object.keys(cnt).map(g => ({ name: g, n: cnt[g] })).sort((a, b) => b.n - a.n), groupOrder: Array.isArray(cfg.groupOrder) ? cfg.groupOrder : [] }, 200, req);
    }
    if (req.method === 'POST' && p === '/api/setup/groups/rename') {
      const body = JSON.parse((await _setupBody(req)) || '{}');
      const from = String(body.from || '').trim(), to = String(body.to || '').trim();
      if (!from || !to) return json(res, { error: '原分组和新分组都不能为空' }, 400, req);
      if (from === to) return json(res, { ok: true, unchanged: 1 }, 200, req);
      const cfg = _setupReadCfg();
      for (const c of (cfg.channels || [])) if (String(c.group || '').trim() === from) c.group = to;
      if (Array.isArray(cfg.groupOrder)) { cfg.groupOrder = Array.from(new Set(cfg.groupOrder.map(x => x === from ? to : x))); }
      _setupWriteCfg(cfg);
      try { db.prepare('UPDATE channel SET group_name=? WHERE group_name=?').run(to, from); } catch (e) {}
      loadConfigMap(); loadOpenCfg();
      return json(res, { ok: true }, 200, req);
    }
    if (req.method === 'POST' && p === '/api/setup/groups/delete') {
      const body = JSON.parse((await _setupBody(req)) || '{}');
      const name = String(body.name || '').trim();
      if (!name) return json(res, { error: '分组名不能为空' }, 400, req);
      const cfg = _setupReadCfg();
      let n = 0;
      for (const c of (cfg.channels || [])) if (String(c.group || '').trim() === name) { c.group = ''; n++; }
      if (Array.isArray(cfg.groupOrder)) cfg.groupOrder = cfg.groupOrder.filter(x => x !== name);
      _setupWriteCfg(cfg);
      try { db.prepare("UPDATE channel SET group_name='' WHERE group_name=?").run(name); } catch (e) {}
      loadConfigMap(); loadOpenCfg();
      return json(res, { ok: true, cleared: n }, 200, req);
    }
    if (req.method === 'POST' && p === '/api/setup/groups/order') {
      const body = JSON.parse((await _setupBody(req)) || '{}');
      const cfg = _setupReadCfg();
      if (body.order !== undefined) {
        if (!Array.isArray(body.order)) return json(res, { error: 'order 必须是数组' }, 400, req);
        cfg.groupOrder = body.order.map(x => String(x || '').trim()).filter(Boolean);
      }
      _setupWriteCfg(cfg); loadOpenCfg();
      return json(res, { ok: true, groupOrder: cfg.groupOrder }, 200, req);
    }
    // ===== 配置可视化编辑 =====
    if (req.method === 'GET' && p === '/api/setup/config') {
      const cfg = _setupReadCfg();
      return json(res, { path: _setupCfgPath(), groupOrder: cfg.groupOrder || [], nameAlias: cfg.nameAlias || {}, snapshotLiveSec: cfg.snapshotLiveSec ?? 180, snapshotIdleSec: cfg.snapshotIdleSec ?? 600, port: cfg.port ?? '', host: cfg.host ?? '' }, 200, req);
    }
    if (req.method === 'POST' && p === '/api/setup/config') {
      const body = JSON.parse((await _setupBody(req)) || '{}');
      const cfg = _setupReadCfg();
      if (body.groupOrder !== undefined) {
        if (!Array.isArray(body.groupOrder)) return json(res, { error: 'groupOrder 必须是数组' }, 400, req);
        cfg.groupOrder = body.groupOrder.map(x => String(x || '').trim()).filter(Boolean);
      }
      if (body.nameAlias !== undefined) {
        if (!body.nameAlias || typeof body.nameAlias !== 'object' || Array.isArray(body.nameAlias)) return json(res, { error: 'nameAlias 必须是 {旧名: 新名} 对象' }, 400, req);
        const o = {}; for (const k of Object.keys(body.nameAlias)) o[String(k)] = String(body.nameAlias[k] ?? ''); cfg.nameAlias = o;
      }
      for (const k of ['snapshotLiveSec', 'snapshotIdleSec']) if (body[k] !== undefined) { const n = Number(body[k]); if (!(n > 0) || n > 86400) return json(res, { error: k + ' 必须是正数秒（≤86400）' }, 400, req); cfg[k] = n; }
      if (body.port !== undefined) { if (body.port === '' || body.port === null) delete cfg.port; else { const n = Number(body.port); if (!Number.isInteger(n) || n < 1 || n > 65535) return json(res, { error: '端口必须是 1-65535 的整数' }, 400, req); cfg.port = n; } }
      if (body.host !== undefined) { const h = String(body.host || '').trim(); if (h && !/^[A-Za-z0-9.:\-]+$/.test(h)) return json(res, { error: '监听地址格式不对' }, 400, req); if (h) cfg.host = h; else delete cfg.host; }
      _setupWriteCfg(cfg); loadOpenCfg(); loadConfigMap();
      return json(res, { ok: true, restartNeeded: body.port !== undefined || body.host !== undefined }, 200, req);
    }
    // ===== 数据备份 / 下载 =====
    if (req.method === 'GET' && p === '/api/setup/avatars') {
      try {
        const dA = path.join(__dirname, '..', 'data', 'avatars');
        const files = fs.existsSync(dA) ? fs.readdirSync(dA).filter(f => f.endsWith('.img')) : [];
        let bytes = 0, last = 0;
        for (const f of files) { try { const st = fs.statSync(path.join(dA, f)); bytes += st.size; if (st.mtimeMs > last) last = st.mtimeMs; } catch (e) {} }
        let total = 0; try { total = db.prepare("SELECT COUNT(*) n FROM channel WHERE COALESCE(face_url,'')<>''").get().n; } catch (e) {}
        return json(res, { cached: files.length, total, bytes, last, dir: dA }, 200, req);
      } catch (e) { return json(res, { error: e.message }, 500, req); }
    }
    if (req.method === 'POST' && p === '/api/setup/avatars/refresh') {
      try { const sp = require('child_process').spawn(process.execPath, [path.join(__dirname, '..', 'tools', '运维', 'refresh-avatars.js')], { cwd: path.join(__dirname, '..'), detached: true, stdio: 'ignore' }); sp.unref(); return json(res, { ok: true }, 200, req); }
      catch (e) { return json(res, { error: e.message }, 500, req); }
    }
    if (req.method === 'GET' && p === '/api/setup/backups') {
      const appDir = path.join(__dirname, 'backups');
      const rootDir = path.join(__dirname, '..', 'backups');
      const bkRoot = path.join(__dirname, '..', 'backup');
      const dirs = [path.join(bkRoot, 'daily'), path.join(bkRoot, 'weekly'), path.join(bkRoot, 'monthly'), rootDir, appDir];
      const files = [];
      for (const dir of dirs) {
        try {
          for (const f of fs.readdirSync(dir)) {
            if (!/\.db(\.gz)?$/i.test(f)) continue;
            try { const s = fs.statSync(path.join(dir, f)); files.push({ name: f, bytes: s.size, mtime: s.mtimeMs, where: path.relative(path.join(__dirname, '..'), dir).replace(/\\/g, '/') }); } catch (e) {}
          }
        } catch (e) {}
      }
      files.sort((x, y) => y.mtime - x.mtime);
      return json(res, { dirs, files }, 200, req);
    }
    if (req.method === 'POST' && p === '/api/setup/backups/create') {
      const dir = path.join(__dirname, 'backups');
      try { fs.mkdirSync(dir, { recursive: true }); } catch (e) {}
      const d = new Date(), p2 = n => String(n).padStart(2, '0');
      const name = 'backup_' + d.getFullYear() + p2(d.getMonth() + 1) + p2(d.getDate()) + '_' + p2(d.getHours()) + p2(d.getMinutes()) + p2(d.getSeconds()) + '.db';
      const file = path.join(dir, name);
      try { db.exec("VACUUM INTO '" + file.replace(/'/g, "''") + "'"); } catch (e) { return json(res, { error: '备份失败: ' + e.message }, 500, req); }
      let bytes = 0; try { bytes = fs.statSync(file).size; } catch (e) {}
      return json(res, { ok: true, name, bytes }, 200, req);
    }
    if (req.method === 'POST' && p === '/api/setup/backups/delete') {
      const body = JSON.parse((await _setupBody(req)) || '{}');
      const name = String(body.name || '');
      if (!/^[A-Za-z0-9_.\-]+\.db(\.gz)?$/i.test(name) || path.basename(name) !== name) return json(res, { error: '文件名不合法' }, 400, req);
      let file = null;
      for (const d of [path.join(__dirname, '..', 'backup', 'daily'), path.join(__dirname, '..', 'backup', 'weekly'), path.join(__dirname, '..', 'backup', 'monthly'), path.join(__dirname, '..', 'backups'), path.join(__dirname, 'backups')]) { if (fs.existsSync(path.join(d, name))) { file = path.join(d, name); break; } }
      if (!file) return json(res, { error: '文件不存在' }, 404, req);
      try { fs.unlinkSync(file); } catch (e) { return json(res, { error: '删除失败: ' + e.message }, 500, req); }
      return json(res, { ok: true }, 200, req);
    }
    if (req.method === 'GET' && p === '/api/setup/backups/download') {
      const u0 = new URL(req.url, 'http://x');
      const name = u0.searchParams.get('name') || '';
      if (!/^[A-Za-z0-9_.\-]+\.db(\.gz)?$/i.test(name) || path.basename(name) !== name) return json(res, { error: '文件名不合法' }, 400, req);
      let file = null;
      for (const d of [path.join(__dirname, '..', 'backup', 'daily'), path.join(__dirname, '..', 'backup', 'weekly'), path.join(__dirname, '..', 'backup', 'monthly'), path.join(__dirname, '..', 'backups'), path.join(__dirname, 'backups')]) { if (fs.existsSync(path.join(d, name))) { file = path.join(d, name); break; } }
      if (!file) return json(res, { error: '文件不存在' }, 404, req);
      res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Disposition': 'attachment; filename="' + name + '"', 'Content-Length': fs.statSync(file).size });
      fs.createReadStream(file).pipe(res);
      return;
    }
    // ===== 数据维护 =====
    if (req.method === 'GET' && p === '/api/setup/data-info') {
      const g = (sql) => { try { return db.prepare(sql).get() || {}; } catch (e) { return {}; } };
      const s = g('SELECT COUNT(*) n, MIN(start_ms) mn, MAX(start_ms) mx FROM live_session');
      const e2 = g("SELECT COUNT(*) n FROM live_session WHERE status='ended'");
      const l2 = g("SELECT COUNT(*) n FROM live_session WHERE status='live'");
      const ch = g('SELECT COUNT(*) n, SUM(CASE WHEN COALESCE(hidden,0)=1 THEN 1 ELSE 0 END) h FROM channel');
      let dbBytes = 0, walBytes = 0;
      try { dbBytes = fs.statSync(process.env.DB_PATH || path.join(__dirname, '..', 'data', 'v2.db')).size; } catch (e) {}
      try { walBytes = fs.statSync((process.env.DB_PATH || path.join(__dirname, '..', 'data', 'v2.db')) + '-wal').size; } catch (e) {}
      return json(res, { sessions: s.n || 0, first_ms: s.mn || 0, last_ms: s.mx || 0, ended: e2.n || 0, living: l2.n || 0, channels: ch.n || 0, hiddenChannels: ch.h || 0, dbBytes, walBytes }, 200, req);
    }
    if (req.method === 'POST' && p === '/api/setup/maintenance') {
      const body = JSON.parse((await _setupBody(req)) || '{}');
      const action = String(body.action || '');
      if (action === 'wal-checkpoint') {
        try { db.exec('PRAGMA wal_checkpoint(TRUNCATE)'); } catch (e) { return json(res, { error: e.message }, 500, req); }
        return json(res, { ok: true }, 200, req);
      }
      if (action === 'clear-cache') {
        try { if (CACHE && CACHE.clear) CACHE.clear(); } catch (e) {}
        loadConfigMap(); loadOpenCfg();
        return json(res, { ok: true }, 200, req);
      }
      return json(res, { error: '未知操作' }, 400, req);
    }
    // ===== 一键重启 / 停止（全部或单独：web / recorder）=====
    // POST /api/setup/services/{all|web|recorder}/{restart|stop}（兼容旧路径 /services/restart|stop = all）
    if (req.method === 'POST' && p.startsWith('/api/setup/services/')) {
      const seg = p.slice('/api/setup/services/'.length).split('/').filter(Boolean);
      let target = 'all', act = seg[0] || '';
      if (seg.length >= 2) { target = seg[0]; act = seg[1]; }
      if (!['all', 'web', 'recorder'].includes(target)) return json(res, { error: '未知目标' }, 400, req);
      if (!['restart', 'stop'].includes(act)) return json(res, { error: '未知操作' }, 400, req);
      const restart = act === 'restart';
      const runLater = (cmd, args, opts) => setTimeout(() => {
        try { require('child_process').spawn(cmd, args, Object.assign({ detached: true, stdio: 'ignore', windowsHide: true }, opts || {})).unref(); } catch (e) {}
      }, 300);
      if (process.platform === 'win32') {
        const actMap = {
          'all/stop': 'stop', 'all/restart': 'restart',
          'web/stop': 'stopweb', 'web/restart': 'restartweb',
          'recorder/stop': 'stoprec', 'recorder/restart': 'restartrec'
        };
        runLater(process.execPath, [path.join(__dirname, 'launcher.js'), actMap[target + '/' + act]], { cwd: __dirname });
      } else {
        let hasSys = false;
        try { hasSys = fs.existsSync('/run/systemd/system'); } catch (e) {}
        const handoffRec = (act === 'restart' && (target === 'recorder' || target === 'all'));
        if (hasSys && handoffRec) {
          // 【2026-12-17 规则】录制器重启一律无缝交接：起新 index.js 进程由它接管并让旧进程退出；web 仍正常重启
          if (target === 'all') runLater('sh', ['-c', 'sleep 1; systemctl restart danmaku-v2-web']);
          runLater(process.execPath, [path.join(__dirname, 'index.js')], { cwd: __dirname });
        } else if (hasSys) {
          const svcs = target === 'all' ? 'danmaku-v2-web danmaku-v2-recorder' : ('danmaku-v2-' + target);
          runLater('sh', ['-c', 'sleep 1; systemctl ' + act + ' ' + svcs]);
        } else {
          const actMap2 = { 'all/stop': 'stop', 'all/restart': 'restart', 'web/stop': 'stopweb', 'web/restart': 'restartweb', 'recorder/stop': 'stoprec', 'recorder/restart': 'restartrec' };
          runLater(process.execPath, [path.join(__dirname, 'launcher.js'), actMap2[target + '/' + act]], { cwd: __dirname });
        }
      }
      return json(res, { ok: true, target, action: act }, 200, req);
    }
    if (req.method === 'GET' && p === '/api/setup/admin-key') {
      return json(res, { set: !!ADMIN_KEY, local: _isLocalDirect(req), file: ADMIN_KEY_FILE }, 200, req);
    }
    if (req.method === 'POST' && p === '/api/setup/admin-key') {
      const body = JSON.parse((await _setupBody(req)) || '{}');
      const k = String(body.key || '').trim();
      if (k.length < 6) return json(res, { error: '口令至少 6 位' }, 400, req);
      try { fs.writeFileSync(ADMIN_KEY_FILE, k, { mode: 0o600 }); } catch (e) { return json(res, { error: '写入 admin.key 失败: ' + e.message }, 500, req); }
      ADMIN_KEY = k;
      ADMIN_SESSIONS.clear();
      return json(res, { ok: true }, 200, req);
    }
    if (req.method === 'GET' && p === '/api/setup/status') {
      const out = { mem: process.memoryUsage(), uptime: process.uptime(), node: process.version, platform: process.platform };
      try { out.dbBytes = fs.statSync(process.env.DB_PATH || path.join(__dirname, '..', 'data', 'v2.db')).size; } catch (e) {}
      try { out.walBytes = fs.statSync((process.env.DB_PATH || path.join(__dirname, '..', 'data', 'v2.db')) + '-wal').size; } catch (e) {}
      const q = (sql, d) => { try { const r = db.prepare(sql).get(); return r ? (Object.values(r)[0] || 0) : 0; } catch (e) { return d; } };
      out.hotRows = q('SELECT COUNT(*) FROM dm_hot');
      out.blobBlocks = q('SELECT COUNT(*) FROM dm_blob');
      out.blobItems = q('SELECT COALESCE(SUM(n_items),0) FROM dm_blob');
      out.sessions = q('SELECT COUNT(*) FROM session_map');
      out.channels = q('SELECT COUNT(*) FROM channel');
      try { out.living = db.prepare('SELECT l.session_id, l.uid, l.title, l.start_ms, c.uname FROM live_session l LEFT JOIN channel c ON c.uid=l.uid WHERE l.status=?').all('live').map(r => ({ session_id: r.session_id, uid: r.uid, uname: r.uname, title: r.title, start_ms: r.start_ms })); } catch (e) { out.living = []; }
      try { out.recent = db.prepare('SELECT session_id, uid, start_ms, end_ms, duration_min, total_income, danmaku_count FROM live_session WHERE status=? ORDER BY end_ms DESC LIMIT 10').all('ended'); } catch (e) { out.recent = []; }
      return json(res, out, 200, req);
    }
    if (req.method === 'GET' && p === '/api/setup/logs') {
      const u0 = new URL(req.url, 'http://x');
      const src = u0.searchParams.get('src') || 'web';
      const n = Math.min(2000, Math.max(10, Number(u0.searchParams.get('n')) || 200));
      const logsDir = path.join(__dirname, '..', 'logs');
      const appDataDir = path.join(__dirname, 'appdata');
      let candidates;
      if (src === 'rec') candidates = [path.join(logsDir, 'rec.log'), path.join(appDataDir, 'recorder.log')];
      else if (src === 'web') candidates = [path.join(logsDir, 'web.log'), path.join(appDataDir, 'web.log')];
      else if (src === 'access') {
        candidates = [];
        try { const ff = fs.readdirSync(logsDir).filter(x => /^access-.*\.log$/.test(x)).sort(); if (ff.length) candidates.push(path.join(logsDir, ff[ff.length - 1])); } catch (e) {}
      }
      else if (src === 'health') candidates = [path.join(logsDir, 'health.log'), path.join(appDataDir, 'health.log')];
      else if (src === 'storage') candidates = [path.join(logsDir, 'storage-stat.log'), path.join(appDataDir, 'storage-stat.log')];
      else candidates = [path.join(logsDir, 'web.log'), path.join(appDataDir, 'web.log')];
      let file = candidates[0] || '';
      for (const c of candidates) { if (fs.existsSync(c)) { file = c; break; } }
      try {
        const buf = fs.readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean);
        return json(res, { src, file: path.basename(file), rows: buf.slice(-n) }, 200, req);
      } catch (e) { return json(res, { src, file: file ? path.basename(file) : '', rows: [], note: '该日志还没有生成（' + (file ? path.basename(file) : '未知文件') + ' 不存在）' }, 200, req); }
    }
    if (req.method === 'GET' && p === '/api/setup/services') {
      const out = [];
      if (process.platform === 'linux') {
        const { execSync } = require('child_process');
        for (const svc of ['danmaku-v2-web', 'danmaku-v2-recorder']) {
          let active = 'unknown', since = '', restarts = '';
          try { active = execSync('systemctl is-active ' + svc, { encoding: 'utf8', timeout: 4000 }).trim(); } catch (e) { active = 'inactive'; }
          try { since = execSync('systemctl show ' + svc + ' -p ActiveEnterTimestamp --value', { encoding: 'utf8', timeout: 4000 }).trim(); } catch (e) {}
          try { restarts = execSync('systemctl show ' + svc + ' -p NRestarts --value', { encoding: 'utf8', timeout: 4000 }).trim(); } catch (e) {}
          out.push({ name: svc, active, since, restarts: Number(restarts) || 0 });
        }
      }
      let uptime = '';
      try { uptime = fs.readFileSync('/proc/uptime', 'utf8').split(' ')[0]; } catch (e) {}
      return json(res, { services: out, system_uptime_sec: Number(uptime) || 0 }, 200, req);
    }
    return json(res, { error: 'unknown' }, 404, req);
  } catch (e) {
    return json(res, { error: e.message }, 500, req);
  }
}

function handleRequest(req, res) {
  const u = new URL(req.url, 'http://localhost');
  const p = u.pathname;

  // 预检请求
  if (req.method === 'OPTIONS') {
    res.writeHead(204, Object.assign({ 'Access-Control-Max-Age': '600' }, corsHeaders(req)));
    return res.end();
  }

  if (p === '/api/__guard') {
    return json(res, Object.assign({}, guardStats(), {
      concurrent: activeReq, peakConcurrent, rejected,
      maxConcurrent: MAX_CONCURRENT, rateLimit: RATE_LIMIT
    }), 200, req);
  }

  // ===== 管理后台路由（在访问闸门之前，自己带认证）=====
  if (p === '/admin' || p.startsWith('/admin/')) {
   try {
    const crypto = require('crypto');

    // 登录
    if (p === '/admin/login' && req.method === 'POST') {
      let raw = '', size = 0;
      req.on('data', (c) => { size += c.length; if (size > 4096) { req.destroy(); return; } raw += c; });
      req.on('end', () => {
        const m = /(?:^|&)key=([^&]*)/.exec(raw);
        const given = m ? decodeURIComponent(m[1].replace(/\+/g, ' ')) : '';
        const a = Buffer.from(given), b = Buffer.from(ADMIN_KEY);
        const okKey = a.length === b.length && crypto.timingSafeEqual(a, b);
        if (!okKey) {
          res.writeHead(401, { 'Content-Type': 'text/html; charset=utf-8' });
          return res.end(adminLoginPage('口令不正确'));
        }
        const tok = crypto.randomBytes(24).toString('hex');
        ADMIN_SESSIONS.add(tok);
        try { ADMIN_SEEN_IPS.add(_reqIp(req)); } catch (e) {}
        if (ADMIN_SESSIONS.size > 20) { const first = ADMIN_SESSIONS.values().next().value; ADMIN_SESSIONS.delete(first); }
        res.writeHead(302, {
          'Set-Cookie': 'admin_sess=' + tok + '; Path=/; HttpOnly; SameSite=Strict; Max-Age=604800',
          'Location': '/admin'
        });
        res.end();
      });
      return;
    }

    // 登出
    if (p === '/admin/logout') {
      const cookie = req.headers.cookie || '';
      for (const c of cookie.split(';')) {
        const kv = c.trim();
        if (kv.startsWith('admin_sess=')) ADMIN_SESSIONS.delete(kv.slice(11));
      }
      res.writeHead(302, { 'Set-Cookie': 'admin_sess=; Path=/; Max-Age=0', 'Location': '/admin' });
      return res.end();
    }

    // 未登录 → 登录页
    if (!adminAuthed(req) && !_isLocalDirect(req)) {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      return res.end(adminLoginPage(''));
    }

    // 已登录 → 面板
    if (p === '/admin' || p === '/admin/') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      return res.end(adminPage());
    }

    // 管理 API
    const u2 = new URL(req.url, 'http://x');
    // 【2026-12-12】流水差异（供管理员面板调用）
    if (p === '/admin/api/flow-diff') {
      const limit = Math.min(500, Number(u2.searchParams.get('limit')) || 200);
      const rows = db.prepare("SELECT b.session_id, b.old_guard, b.new_guard, b.old_gift, b.new_gift, b.old_sc, b.new_sc, b.old_total, b.new_total, b.replaced_ms, l.start_ms AS lstart, l.uid, c.uname FROM live_session_guard_bak b LEFT JOIN live_session l ON l.session_id=b.session_id LEFT JOIN channel c ON c.uid=l.uid ORDER BY ABS(COALESCE(b.new_total,0)-COALESCE(b.old_total,0)) DESC LIMIT ?").all(limit);
      const list = rows.map(function (r) {
        return {
          session_id: r.session_id, uid: r.uid, uname: r.uname || ('UID ' + r.uid),
          start_ms: r.lstart, replaced_ms: r.replaced_ms,
          old_guard: r.old_guard || 0, new_guard: r.new_guard || 0,
          d_guard: Math.round(((r.new_guard || 0) - (r.old_guard || 0)) * 100) / 100,
          old_gift: r.old_gift || 0, new_gift: r.new_gift || 0,
          d_gift: Math.round(((r.new_gift || 0) - (r.old_gift || 0)) * 100) / 100,
          old_sc: r.old_sc || 0, new_sc: r.new_sc || 0,
          d_sc: Math.round(((r.new_sc || 0) - (r.old_sc || 0)) * 100) / 100,
          old_total: r.old_total || 0, new_total: r.new_total || 0,
          d_total: Math.round(((r.new_total || 0) - (r.old_total || 0)) * 100) / 100
        };
      });
      const n = list.filter(function (x) { return Math.abs(x.d_guard) >= 0.01 || Math.abs(x.d_gift) >= 0.01 || Math.abs(x.d_sc) >= 0.01; }).length;
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      return res.end(JSON.stringify({ total: list.length, changed: n, rows: list }));
    }

    // 服务状态与启动时间（systemd 环境；其它平台返回空）
    if (p === '/admin/api/services-status') {
      const NOW = Date.now();
      if (global._svcCache && NOW - global._svcCache.t < 60000) {
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
        return res.end(JSON.stringify(global._svcCache.d));
      }
      const out = [];
      if (process.platform === 'linux') {
        const { execSync } = require('child_process');
        for (const svc of ['danmaku-v2-web', 'danmaku-v2-recorder']) {
          let active = 'unknown', since = '', restarts = '';
          try { active = execSync('systemctl is-active ' + svc, { encoding: 'utf8', timeout: 4000 }).trim(); } catch (e) { active = 'inactive'; }
          try { since = execSync('systemctl show ' + svc + ' -p ActiveEnterTimestamp --value', { encoding: 'utf8', timeout: 4000 }).trim(); } catch (e) {}
          try { restarts = execSync('systemctl show ' + svc + ' -p NRestarts --value', { encoding: 'utf8', timeout: 4000 }).trim(); } catch (e) {}
          out.push({ name: svc, active, since, restarts: Number(restarts) || 0, history: [] });
        }
      }
      let uptime = '';
      try { uptime = require('fs').readFileSync('/proc/uptime', 'utf8').split(' ')[0]; } catch (e) {}
      const payload = { services: out, system_uptime_sec: Number(uptime) || 0 };
      global._svcCache = { t: NOW, d: payload };
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      return res.end(JSON.stringify(payload));
    }

    if (p === '/admin/api/visitors') {
      try { return json(res, api['/api/stats/visitors'](u2.searchParams), 200, req); }
      catch (e) { return json(res, { error: e.message }, 500, req); }
    }
    // 【2026-12-10】最近 24 小时访问曲线（按小时聚合）
    // 【2026-12-11】积压体检：三个后台任务的待处理量，管理后台顶部显示
    if (p === '/admin/api/backlog') {
      const out = { ok: true, items: [] };
      const addItem = (name, n, warn, bad, hint) => {
        out.items.push({ name, value: n || 0, warn, bad, hint,
          level: (n || 0) >= bad ? 'bad' : (n || 0) >= warn ? 'warn' : 'ok' });
      };
      try {
        const p1 = db.prepare('SELECT COUNT(*) n FROM dm_user_pos_pending').get().n;
        addItem('倒排索引待合并', p1, 50000, 500000, 'pos-merge-cron.js 每小时 :25 自动合并');
      } catch (e) { }
      try {
        const last = db.prepare('SELECT MAX(day) d FROM pay_daily_stat').get().d;
        const today = toLocalDay(Date.now());
        const lag = last ? Math.round((new Date(today) - new Date(last)) / 86400000) : 999;
        addItem('付费汇总滞后天数', lag, 2, 5, 'pay-agg.js 每天 00:10 生成');
      } catch (e) { }
      try {
        const last = db.prepare('SELECT MAX(day) d FROM pay_daily_user').get().d;
        const today = toLocalDay(Date.now());
        const lag = last ? Math.round((new Date(today) - new Date(last)) / 86400000) : 999;
        addItem('付费去重表滞后天数', lag, 2, 5, 'build-pay-user.js 每小时 :35 增量');
      } catch (e) { }
      try {
        const n = db.prepare('SELECT COUNT(*) n FROM dm_session_stat WHERE user_struct IS NULL AND skey IN (SELECT skey FROM dm_blob)').get().n;
        addItem('有弹幕但未预计算的场次', n, 1, 50, '跑 tools/数据修复/recalc-stats.js');
      } catch (e) { }
      try {
        const n = db.prepare("SELECT COUNT(*) n FROM dm_hot WHERE ts_ms < ?").get(Date.now() - 3 * 86400000).n;
        addItem('热区超 3 天的陈旧数据', n, 1000, 10000, '归档后应清空，长期堆积说明归档失败');
      } catch (e) { }
      out.summary = {
        ok: out.items.filter(x => x.level === 'ok').length,
        warn: out.items.filter(x => x.level === 'warn').length,
        bad: out.items.filter(x => x.level === 'bad').length
      };
      return json(res, out, 200, req);
    }

    if (p === '/admin/api/visitors-hourly') {
      try {
        const dir = path.join(__dirname, '..', 'logs');
        const now = Date.now();
        const since = now - 24 * 3600000;
        const buckets = new Array(24).fill(0);
        // 桶 0 = 23 小时前那一小时，桶 23 = 最近这一小时
        const hourStart = (t) => { const d = new Date(t); d.setMinutes(0, 0, 0); return d.getTime(); };
        const baseHour = hourStart(now) - 23 * 3600000;
        // 读最近两天的 access 日志（跨零点需要）
        let files = [];
        try { files = fs.readdirSync(dir).filter(f => f.startsWith('access-')).sort().slice(-2); } catch (e) {}
        for (const fn of files) {
          let txt = '';
          try { txt = fs.readFileSync(path.join(dir, fn), 'utf8'); } catch (e) { continue; }
          for (const line of txt.split('\n')) {
            if (!line) continue;
            // 日志行首是时间戳，格式可能为 ISO 或 [YYYY-MM-DD HH:mm:ss]
            const m = /(\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2})/.exec(line);
            if (!m) continue;
            const t = new Date(m[1].replace(' ', 'T')).getTime();
            if (!t || t < since || t > now) continue;
            // 【2026-12-10】排除白名单/自己人（isSelfIp：内网、本机、ADMIN_IPS）
            const ipm = /(\d{1,3}(?:\.\d{1,3}){3})/.exec(line);
            if (ipm && isSelfIp(ipm[1])) continue;
            const idx = Math.floor((hourStart(t) - baseHour) / 3600000);
            if (idx >= 0 && idx < 24) buckets[idx]++;
          }
        }
        const rows = buckets.map((n2, i) => {
          const t = baseHour + i * 3600000;
          const d = new Date(t);
          return { t, hour: String(d.getHours()).padStart(2, '0') + ':00', n: n2 };
        });
        return json(res, { rows, total: buckets.reduce((a, b) => a + b, 0), max: Math.max.apply(null, buckets.concat([1])) }, 200, req);
      } catch (e) { return json(res, { error: e.message }, 500, req); }
    }
    if (p === '/admin/api/visitor-detail') {
      try { return json(res, api['/api/stats/visitor-detail'](u2.searchParams), 200, req); }
      catch (e) { return json(res, { error: e.message }, 500, req); }
    }
    // 运行日志（仅管理后台）
    if (p === '/admin/api/logs') {
      const n = Math.min(Number(u2.searchParams.get('n')) || 300, 2000);
      const src = u2.searchParams.get('src') === 'web' ? 'web' : (u2.searchParams.get('src') === 'access' ? 'access' : 'rec');
      const dir = path.join(__dirname, '..', 'logs');
      const KEEP = /归档|场次|启动|开播|下播|热区|错误|失败|Error|警告|熔断|登录|采集|解析|丢弃/g;
      const DROP = /\b(?:\d{1,3}\.){3}\d{1,3}\b|SESSDATA|token|buvid|cookie|Cookie|Authorization/g;
      const out = [];
      let files = [];
      try {
        if (src === 'access') {
          files = fs.readdirSync(dir).filter(f => f.startsWith('access-')).sort().slice(-3).map(f => path.join(dir, f));
        } else {
          files = [path.join(dir, src === 'web' ? 'web.log' : 'rec.log')];
        }
      } catch (e) {}
      for (const fp of files) {
        let txt = '';
        try { txt = fs.readFileSync(fp, 'utf8'); } catch (e) { continue; }
        for (const L of txt.split('\n')) {
          if (!L) continue;
          if (src !== 'access') {
            if (DROP.test(L)) continue;
            if (!KEEP.test(L)) continue;
          }
          out.push(L);
        }
      }
      return json(res, { src, total: out.length, rows: out.slice(-n) }, 200, req);
    }
    // 存储与归档状态
    if (p === '/admin/api/gaps') {
      let rows = [];
      try {
        rows = db.prepare("SELECT day, session_id, uid, official_price, kind, applied, note, ts_ms FROM dm_gap ORDER BY created_at DESC LIMIT 500").all();
      } catch (e) { rows = []; }
      const sum = rows.reduce((a, r) => a + (Number(r.official_price) || 0), 0);
      const applied = rows.filter(r => r.applied).length;
      return json(res, { total: rows.length, sum, applied, rows }, 200, req);
    }
    if (p === '/admin/api/missed') {
      // [2026-12-15 新] 漏录列表（dm_missed 表，由 tools/运维/detect-missed.js 每天生成）
      let rows = [];
      try {
        rows = db.prepare("SELECT session_id, uid, uname, day, danmaku_count, found_ms, resolved, note FROM dm_missed ORDER BY found_ms DESC LIMIT 100").all();
      } catch (e) { rows = []; }
      return json(res, { total: rows.length, unresolved: rows.filter(r => !r.resolved).length, rows }, 200, req);
    }
    if (p === '/admin/api/sysmon') {
      // [2026-12-14] 系统监控：磁盘 / 内存 / 网络 / 负载 / 进程
      const { execSync } = require('child_process');
      const sh = (cmd) => { try { return execSync(cmd, { encoding: 'utf8', timeout: 3000 }).trim(); } catch (e) { return ''; } };
      const out = { at: Date.now() };

      // 磁盘
      try {
        const d = sh("df -k / | tail -1").split(/\s+/);
        if (d.length >= 6) {
          out.disk = {
            totalMB: Math.round(Number(d[1]) / 1024),
            usedMB: Math.round(Number(d[2]) / 1024),
            availMB: Math.round(Number(d[3]) / 1024),
            pct: parseInt(d[4], 10) || 0
          };
        }
      } catch (e) {}

      // 内存
      try {
        const m = sh("free -m | grep Mem").split(/\s+/);
        if (m.length >= 7) {
          out.mem = {
            totalMB: Number(m[1]) || 0,
            usedMB: Number(m[2]) || 0,
            freeMB: Number(m[3]) || 0,
            cacheMB: Number(m[5]) || 0,
            availMB: Number(m[6]) || 0
          };
        }
      } catch (e) {}

      // 负载与运行时长
      try {
        const u = sh("cat /proc/loadavg").split(/\s+/);
        out.load = { l1: Number(u[0]) || 0, l5: Number(u[1]) || 0, l15: Number(u[2]) || 0 };
        const upSec = Math.round(Number(sh("cut -d. -f1 /proc/uptime")) || 0);
        out.uptimeSec = upSec;
      } catch (e) {}

      // 网络（累计字节，前端自己算速率）
      try {
        const n = sh("cat /proc/net/dev | grep -E 'eth0|ens' | head -1");
        const parts = n.split(/[:\s]+/).filter(Boolean);
        if (parts.length >= 10) {
          out.net = {
            iface: parts[0],
            rxBytes: Number(parts[1]) || 0,
            txBytes: Number(parts[9]) || 0
          };
        }
      } catch (e) {}

      // 进程内存 TOP 6
      try {
        const ps = sh("ps aux --sort=-rss | head -7 | tail -6");
        out.procs = ps.split('\n').filter(Boolean).map(function (line) {
          const f = line.split(/\s+/);
          return {
            user: f[0],
            rssMB: Math.round((Number(f[5]) || 0) / 1024),
            cpu: Number(f[2]) || 0,
            cmd: (f.slice(10).join(' ') || '').slice(0, 60)
          };
        });
      } catch (e) {}

      // 服务状态
      try {
        const svc = ['danmaku-v2-web', 'danmaku-v2-recorder'];
        out.services = svc.map(function (name) {
          const st = sh('systemctl is-active ' + name) || 'unknown';
          const memRaw = sh('systemctl show ' + name + ' -p MemoryCurrent --value');
          const memMB = (memRaw && memRaw !== '[not set]') ? Math.round(Number(memRaw) / 1048576) : null;
          return { name: name, active: st === 'active', memMB: memMB };
        });
      } catch (e) {}

      // 磁盘增长参考：主库与备份目录
      try {
        const du = (p2) => { const v = sh('du -sm ' + p2 + ' 2>/dev/null'); return Math.round(Number((v.split(/\s+/)[0]) || 0)); };
        out.sizes = {
          dbMB: du(path.join(__dirname, '..', 'data')),
          backupMB: du(path.join(__dirname, '..', 'backup'))
        };
      } catch (e) {}

      return json(res, out, 200, req);
    }
    if (p === '/admin/api/storage') {
      const one = (sql, ...a) => { try { return db.prepare(sql).get(...a); } catch (e) { return {}; } };
      const many = (sql, ...a) => { try { return db.prepare(sql).all(...a); } catch (e) { return []; } };
      let dbBytes = 0;
      try { dbBytes = fs.statSync(path.join(__dirname, '..', 'data', 'v2.db')).size; } catch (e) {}
      let walBytes = 0;
      try { walBytes = fs.statSync(path.join(__dirname, '..', 'data', 'v2.db-wal')).size; } catch (e) {}
      // [2026-12-15 改] 这几条原来每次都实时全表扫描，实测合计 4 秒：
      //   dm_blob COUNT+SUM(n_items) 2171ms、dm_user_pos SUM(LENGTH(pos)) 1488ms。
      //   加索引没用（COUNT 要扫全表，LENGTH 要读实际内容）。
      //   改成从 stats_cache 读，由 tools/运维/storage-stat.js 每天算一次写入。
      const _cache = one("SELECT k, v FROM stats_cache");
      const T = {};
      try { many("SELECT k, v FROM stats_cache").forEach(function (r) { T[r.k] = Number(r.v) || 0; }); } catch (e) {}
      const t = { n: T.blob_blocks || 0, items: T.blob_items || 0, bytes: T.blob_bytes || 0 };
      const h = { n: T.hot_rows || 0 };
      const sm = { n: T.session_map_rows || 0 };
      const st = { n: T.session_stat_rows || 0 };
      const up = { n: T.pos_users || 0, pos: T.pos_positions || 0, bytes: T.pos_bytes || 0 };
      const mu = { n: T.month_users || 0 };
      const _cacheAt = T.updated_ms || 0;
      const live = many("SELECT session_id, uid, danmaku_count, interaction_count, total_income FROM live_session WHERE status='live'");
      const navg = { a: (T.blob_blocks ? (T.blob_items / T.blob_blocks) : 0), b: T.blob_blocks || 0 };
      const recent = many("SELECT s.session_id, c.uname, t.danmaku_count, t.total_income, s.start_ms, l.end_ms, l.duration_min FROM dm_session_stat t JOIN session_map s ON s.skey=t.skey LEFT JOIN channel c ON c.uid=s.uid LEFT JOIN live_session l ON l.session_id=s.session_id ORDER BY s.start_ms DESC LIMIT 12");
      return json(res, {
        dbBytes, walBytes, cacheAt: _cacheAt,
        blocks: t.n || 0, blockItems: t.items || 0, blockBytes: t.bytes || 0,
        avgBlockBytes: navg.a || 0,
        hot: h.n || 0, sessions: sm.n || 0, withStat: st.n || 0,
        posUsers: up.n || 0, positions: up.pos || 0, posBytes: up.bytes || 0,
        monthUsers: mu.n || 0,
        living: live,
        recent,
        // 内存与缓存（2026-12-09 新增）
        cache: (typeof cacheStat === 'function' ? cacheStat() : null),
        mem: (() => {
          const m = process.memoryUsage();
          return {
            rssMB: Math.round(m.rss / 1048576),
            heapUsedMB: Math.round(m.heapUsed / 1048576),
            heapTotalMB: Math.round(m.heapTotal / 1048576),
            externalMB: Math.round(m.external / 1048576),
            heapLimitMB: Math.round((require('v8').getHeapStatistics().heap_size_limit) / 1048576),
          };
        })(),
      }, 200, req);
    }
    if (p === '/admin/api/feedback') {
      try { return json(res, api['/api/feedback/list'](u2.searchParams), 200, req); }
      catch (e) { return json(res, { error: e.message }, 500, req); }
    }

    res.writeHead(404); return res.end('not found');
   } catch (e) {
    console.error('[admin] 异常:', e.message);
    try {
      res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: e.message }));
    } catch (e2) {}
   }
  }

  // ===== 直播间管理（可视化）=====
  if (p === '/setup' || p === '/setup/') {
    if (!_setupAllowed(req)) { res.writeHead(302, { Location: '/admin' }); return res.end(); }
    try {
      const html = fs.readFileSync(path.join(__dirname, 'public', 'setup.html'), 'utf8');
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      return res.end(html);
    } catch (e) { res.writeHead(500); return res.end('setup.html 缺失'); }
  }
  if (p.startsWith('/api/setup/')) { _handleSetupApi(req, res, p).catch(e => { try { json(res, { error: e.message }, 500, req); } catch (x) {} }); return; }

  // ===== 访问闸门 =====
  // ACCESS_MODE=local 时只允许本机/内网；key 模式要口令
  if (!accessAllowed(req, p)) {
    res.writeHead(403, { 'Content-Type': 'text/html; charset=utf-8' });
    return res.end('<meta charset="utf-8"><body style="background:#12161c;color:#8b95a5;'
      + 'font-family:system-ui;padding:80px;text-align:center">'
      + '<h1 style="color:#f1528f">403</h1><p>此站点目前仅限内网访问</p></body>');
  }

  if (req.method === 'GET' && p.startsWith('/avatar/')) {
    const uidA = p.slice('/avatar/'.length).replace(/\.[a-z]+$/i, '');
    if (!/^\d+$/.test(uidA)) { res.writeHead(404); return res.end(); }
    const fsa = require('fs'), pa = require('path');
    const fpA = pa.join(__dirname, '..', 'data', 'avatars', uidA + '.img');
    try {
      const st = fsa.statSync(fpA);
      res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Cache-Control': 'public, max-age=86400' });
      fsa.createReadStream(fpA).pipe(res);
    } catch (e) { res.writeHead(404); res.end('no avatar'); }
    return;
  }

  if (api[p]) {
    // POST：读 body（限 8KB，防大包攻击）
    if (req.method === 'POST') {
      let raw = '';
      let size = 0;
      req.on('data', (c) => {
        size += c.length;
        if (size > 8192) { req.destroy(); return; }
        raw += c;
      });
      req.on('end', () => {
        let body = {};
        try { body = JSON.parse(raw || '{}'); } catch (e) {}
        body.ip = clientIp(req);
        try {
          const r = api[p](u.searchParams, body);
          if (r && typeof r.then === 'function') {
            r.then(v => json(res, v, 200, req)).catch(e => { console.error('[API ' + pth + '] ' + e.message + '\n' + e.stack); json(res, { error: e.message }, 500, req); });
            return;
          }
          return json(res, r, 200, req);
        } catch (e) { return json(res, { error: e.message }, 500, req); }
      });
      return;
    }
    try {
      const _t0 = Date.now();
      const _slow = (v) => { const ms = Date.now() - _t0; if (ms > 300) { try { fs.appendFileSync(path.join(__dirname, '..', 'logs', 'slow.log'), '[' + new Date().toLocaleString('zh-CN', { hour12: false }) + '] ' + pth + ' ' + ms + 'ms\n'); } catch (e2) {} } return v; };
      const _ttl = ({ '/api/session/detail': 15000, '/api/report/monthly': 30000 })[p];
      if (_ttl) {
        const _ck = 'apicache:' + p + ':' + u.searchParams.toString();
        const _h = CACHE.get(_ck);
        if (_h && Date.now() - _h.t < _ttl) return json(res, cacheGet(_h), 200, req);
        const _r2 = api[p](u.searchParams);
        if (_r2 && typeof _r2.then === 'function') {
          _r2.then(v => { try { cacheSet(_ck, { t: Date.now(), v: v }); } catch (e3) {} json(res, _slow(v), 200, req); }).catch(e => { console.error('[API ' + pth + '] ' + e.message); json(res, { error: e.message }, 500, req); });
          return;
        }
        try { cacheSet(_ck, { t: Date.now(), v: _r2 }); } catch (e3) {}
        return json(res, _slow(_r2), 200, req);
      }
      const r = api[p](u.searchParams);
      if (r && typeof r.then === 'function') {
        r.then(v => json(res, _slow(v), 200, req)).catch(e => { console.error('[API ' + pth + '] ' + e.message + '\n' + e.stack); json(res, { error: e.message }, 500, req); });
        return;
      }
      return json(res, _slow(r), 200, req);
    } catch (e) { return json(res, { error: e.message }, 500, req); }
  }

  let file = p === '/' ? '/index.html' : p;
  const fp = path.join(PUBLIC, file);
  if (!fp.startsWith(PUBLIC)) { res.writeHead(403); return res.end('forbidden'); }

  // 静态文件：gzip 压缩 + ETag + 强缓存
  // 背景：index.html 有 144KB，不压缩每次刷新都要传全量，移动网络下卡好几秒
  fs.readFile(fp, (err, data) => {
    if (err) { res.writeHead(404); return res.end('not found'); }

    const mime = MIME[path.extname(fp)] || 'application/octet-stream';
    const etag = '"' + data.length.toString(16) + '-' + (data.length ? require('crypto').createHash('md5').update(data).digest('hex').slice(0, 16) : '0') + '"';

    // 客户端有缓存且未变 → 304，一个字节都不用传
    const isHtml = /html/.test(mime);
    // HTML 一律不缓存（改动后用户能立刻看到），其他资源走 ETag
    if (!isHtml && req.headers['if-none-match'] === etag) {
      res.writeHead(304, { 'ETag': etag, 'Cache-Control': 'no-cache' });
      return res.end();
    }

    // 支持 gzip 且是文本类 → 压缩（144KB → 约 30KB）
    const acceptGzip = /gzip/.test(req.headers['accept-encoding'] || '');
    const compressible = /\.(html|js|css|json|svg|txt)$/i.test(fp);
    const headers = {
      'Content-Type': mime,
      'ETag': etag,
      // HTML：no-store 彻底不缓存，改完刷新立刻生效
      // 其他资源：no-cache + ETag，走 304 省流量
      'Cache-Control': isHtml ? 'no-store, must-revalidate' : 'no-cache'
    };

    if (acceptGzip && compressible && data.length > 1024) {
      const zlib = require('zlib');
      zlib.gzip(data, { level: 6 }, (e2, gz) => {
        if (e2) {   // 压缩失败就发明文
          headers['Content-Length'] = data.length;
          res.writeHead(200, headers);
          return res.end(data);
        }
        headers['Content-Encoding'] = 'gzip';
        headers['Content-Length'] = gz.length;
        headers['Vary'] = 'Accept-Encoding';
        res.writeHead(200, headers);
        res.end(gz);
      });
      return;
    }

    headers['Content-Length'] = data.length;
    res.writeHead(200, headers);
    res.end(data);
  });
}

// 发言用户数预热：每月只变一次，后台算好存缓存，请求时只读
// 付费日报预热：首次要 4 秒（fans_medal_member 10 万行 GROUP BY 建内存结构）
function warmPay() {
  try {
    const t0 = Date.now();
    const fm = {};
    for (const x of db.prepare('SELECT target_uid, COUNT(*) n FROM fan_medal_member GROUP BY target_uid').all()) {
      fm[x.target_uid] = x.n;
    }
    cacheSet('fmMap', { t: Date.now(), v: fm });
    console.log('[warm] 粉丝团映射 ' + Object.keys(fm).length + ' 主播, ' + (Date.now() - t0) + 'ms');
  } catch (e) { console.log('[warm] 付费预热失败: ' + e.message); }
}

// 月度汇总预热：monthly-all 首次要 4.5 秒（monthBoard 混合计算）
// 启动时把近 3 个月算好，之后每 10 分钟刷新当月
function warmMonthly() {
  const now = new Date();
  for (let i = 0; i < 3; i++) {
    const d = new Date(now.getFullYear(), now.getMonth() - i, 1);
    const m = d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0');
    const ck = 'mall:' + m;
    if (CACHE.get(ck)) continue;
    try {
      const rows = monthBoard(m).map(r => ({
        uid: r.uid, uname: r.uname, group_name: r.group_name,
        sessions: r.sessions || 0,
        days: r.valid_days || r.active_days || 0,
        duration: Math.round((r.hours || 0) * 60),
        danmaku: r.danmaku || 0,
        pay: r.payers || 0,
        gift: r.gift || 0,
        guard: r.guard || 0,
        sc: r.sc || 0,
        total: r.revenue || 0,
        src: r.src
      })).filter(r => r.sessions > 0 || r.total > 0);
      CACHE.set(ck, { t: Date.now(), v: { month: m, rows } });
      console.log('[warm] 月度汇总 ' + m + ': ' + rows.length + ' 主播');
    } catch (e) { console.log('[warm] 月度汇总失败 ' + m + ': ' + e.message); }
  }
}

function warmUserCache() {
  const now = new Date();
  const months = [];
  for (let i = 0; i < 3; i++) {
    const d = new Date(now.getFullYear(), now.getMonth() - i, 1);
    months.push(d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0'));
  }
  for (const m of months) {
    const ck = 'ovusers:' + m;
    if (CACHE.get(ck)) continue;
    if (isExtMonth(m)) { cacheSet(ck, { t: Date.now(), v: 0 }); continue; }
    try {
      // 【2026-12-13 修】原来 COUNT(DISTINCT uid) FROM danmaku —— v2 里这张表不存在，
      //   异常被 catch 吞掉，缓存永远写不进去 → 概览页「发言用户」恒为 0。
      //   改用归档时已经算好的 dm_month_user（每月去重用户，O(1) 取）。
      const u = db.prepare('SELECT COALESCE(SUM(spoke),0) s FROM dm_month_user WHERE month=?').get(m);
      cacheSet(ck, { t: Date.now(), v: u.s || 0 });
      console.log('[warm] 发言用户 ' + m + ': ' + (u.s || 0));
    } catch (e) {}
  }
}


// 【2026-12-12】慢速攻击（Slowloris）防护：攻击者建连接后极慢地发数据，
// 占满连接池让正常用户进不来。限流按请求数算，对这类攻击无效。
// 正常用户毫秒级发完请求，这些超时对真实流量零影响。
server.headersTimeout   = 35000;    // 35 秒内必须发完请求头
server.requestTimeout   = 60000;    // 60 秒内必须收完整个请求
server.keepAliveTimeout = 30000;    // 空闲 keep-alive 连接 30 秒关闭
server.timeout          = 120000;   // 兜底 socket 超时
server.listen(PORT, HOST, () => {
  console.log(`http://${HOST === '0.0.0.0' ? '127.0.0.1' : HOST}:${PORT}`);
  cleanLogs(true);   // 启动时先清一遍
  // ⚠️ 2026-12-09 故障后临时禁用预热
  // 原因：删掉 idx_dm_ts / idx_danmaku_ts 后，warmUserCache 的 ts_ms 范围查询
  //      退化为 400 万行全表扫描，同步阻塞事件循环，导致整个站点无响应。
  // 待重新建立 ts_ms 索引后再启用。
  const WARM_DISABLED = false;   // 2026-12-09：idx_dm_ts 已重建，恢复预热
  if (!WARM_DISABLED) {
    setTimeout(() => {
      warmUserCache();
      warmDailyCache();
      setInterval(warmDailyCache, 10 * 60 * 1000);
    }, 8000);
    setTimeout(warmMonthly, 15000);
    setTimeout(warmPay, 18000);
  } else {
    console.log('[warm] 预热已禁用（ts_ms 索引缺失）');
  }
});
