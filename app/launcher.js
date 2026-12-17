#!/usr/bin/env node
// 弹幕数据站 · 一键启动/停止
const { spawn, execSync } = require('child_process');
const http = require('http');
const path = require('path');

const DIR = __dirname;
// 端口/监听地址优先级：环境变量 PORT/HOST > app/config.json 的 port/host > 8788 / 127.0.0.1
let _cfg = {};
try { _cfg = JSON.parse(require('fs').readFileSync(path.join(DIR, 'config.json'), 'utf8').replace(/^\uFEFF/, '')); } catch (e) {}
const PORT = Number(process.env.PORT) || Number(_cfg.port) || 8788;
const HOST = String(process.env.HOST || _cfg.host || '127.0.0.1').trim();
const BROWSE = (HOST === '0.0.0.0' || HOST === '::') ? '127.0.0.1' : HOST;
const childEnv = Object.assign({}, process.env, { PORT: String(PORT), HOST });
// 把 .url 快捷方式里的端口改成本次实际端口
function updateUrlFiles() {
  try {
    const fsm = require('fs');
    const base = 'http://' + BROWSE + ':' + PORT;
    const map = { '打开主站.url': base + '/', '打开管理页.url': base + '/setup' };
    for (const name of Object.keys(map)) {
      const f = path.join(DIR, '..', name);
      const want = '[InternetShortcut]\r\nURL=' + map[name] + '\r\n';
      try { if (fsm.readFileSync(f, 'utf8') !== want) fsm.writeFileSync(f, want); } catch (e) {}
    }
  } catch (e) {}
}
const log = (...a) => console.log(...a);

function sh(cmd) {
  try { return execSync(cmd, { encoding: 'utf8', stdio: ['pipe','pipe','ignore'] }); }
  catch (e) { return ''; }
}

function portPids() {
  const out = sh('netstat -ano | findstr ":' + PORT + '" | findstr "LISTENING"');
  const pids = [];
  for (const line of out.trim().split(/\r?\n/)) {
    const parts = line.trim().split(/\s+/);
    // 只认本地地址端口正好等于 PORT 的监听行（避免 :8788 误匹配 :87880）
    if (!parts[1] || !parts[1].endsWith(':' + PORT)) continue;
    const pid = parts[parts.length - 1];
    if (/^\d+$/.test(pid) && Number(pid) > 0) pids.push(pid);
  }
  return [...new Set(pids)];
}

function recorderPids() {
  // 只匹配 node.exe 且命令行是录制器 index.js；排除 DSH 宿主等其它含 index.js 的进程
  const out = sh('powershell -NoProfile -Command "Get-CimInstance Win32_Process | Where-Object { $_.Name -eq \'node.exe\' -and $_.CommandLine -match \'index\\.js\' -and $_.CommandLine -notmatch \'app\\.asar|node_modules|deepseek|workbuddy\' } | ForEach-Object { $_.ProcessId }"');
  const pids = [];
  for (const line of out.trim().split(/\r?\n/)) {
    const pid = line.trim();
    if (/^\d+$/.test(pid)) pids.push(pid);
  }
  return [...new Set(pids)];
}

function kill(pid, label) {
  try { execSync('taskkill /F /PID ' + pid, { stdio: 'ignore' }); log('  已停止' + label + ' PID ' + pid); }
  catch (e) {}
}

// 自动备份数据库（保留最近 20 份，自动清理 7 天前）
function autoBackup(tag) {
  try {
    const fs = require('fs');
    const BK = path.join(DIR, 'backups');
    if (!fs.existsSync(BK)) fs.mkdirSync(BK, { recursive: true });
    const d = new Date();
    const p = n => String(n).padStart(2, '0');
    const name = 'data_' + d.getFullYear() + p(d.getMonth() + 1) + p(d.getDate()) + '_' +
      p(d.getHours()) + p(d.getMinutes()) + p(d.getSeconds()) + (tag ? '_' + tag : '') + '.db';
    const dest = path.join(BK, name);
    const DB = path.join(DIR, '..', 'data', 'v2.db');
    if (!fs.existsSync(DB)) return;
    // VACUUM INTO 一致性快照
    let ok = false;
    try {
      const { DatabaseSync } = require('node:sqlite');
      const db = new DatabaseSync(DB);
      db.exec("VACUUM INTO '" + dest.replace(/\\/g, '/') + "'");
      db.close();
      ok = true;
    } catch (e) {
      try { fs.copyFileSync(DB, dest); ok = true; } catch (e2) {}
    }
    if (!ok) return;

    // 清理：保留最近 20 份 + 删除 7 天前
    const all = fs.readdirSync(BK).filter(f => f.endsWith('.db'))
      .map(f => ({ f, t: fs.statSync(path.join(BK, f)).mtime.getTime() }))
      .sort((a, b) => b.t - a.t);
    const cutoff = Date.now() - 7 * 86400000;
    for (let i = 20; i < all.length; i++) {
      if (all[i].t < cutoff) { try { fs.unlinkSync(path.join(BK, all[i].f)); } catch (e) {} }
    }
    log('  [备份] ' + name);
  } catch (e) {}
}

const action = process.argv[2] || 'start';

// 单独控制：网站 / 录制器
if (action === 'stopweb') { const a = portPids(); for (const q of a) kill(q, '网站服务'); if (!a.length) log('网站服务没有在运行'); process.exit(0); }
if (action === 'stoprec') { const b = recorderPids(); for (const q of b) kill(q, '录制器'); if (!b.length) log('录制器没有在运行'); process.exit(0); }
if (action === 'restartweb') {
  for (const q of portPids()) kill(q, '网站服务');
  setTimeout(() => {
    spawn(process.execPath, ['server.js'], { cwd: DIR, detached: true, stdio: 'ignore', windowsHide: true, env: childEnv }).unref();
    log('网站服务已重新启动'); process.exit(0);
  }, 800);
  return;
}
if (action === 'restartrec') {
  // 【2026-12-17 规则】录制器一律无缝交接重启：不杀旧进程，直接起新 index.js（它检测到旧 pid 后接管，旧进程收到 SIGUSR2 刷盘退出）
  spawn(process.execPath, ['index.js'], { cwd: DIR, detached: true, stdio: 'ignore', windowsHide: true, env: childEnv }).unref();
  log('已启动新录制器进程（无缝交接模式，旧进程会在接管后自动退出）');
  return;
}
if (action === 'restart') {
  // 【2026-12-17 规则】全部重启：网站正常重启；录制器走无缝交接（不杀旧进程，新进程接管后旧进程自动退出）
  log('正在重启弹幕数据站（录制器无缝交接）...');
  autoBackup('before-restart');
  for (const q of portPids()) kill(q, '网站服务');
  spawn(process.execPath, ['index.js'], { cwd: DIR, detached: true, stdio: 'ignore', windowsHide: true, env: childEnv }).unref();
  setTimeout(() => {
    spawn(process.execPath, ['server.js'], { cwd: DIR, detached: true, stdio: 'ignore', windowsHide: true, env: childEnv }).unref();
    log('网站服务已重新启动；录制器交接中');
    process.exit(0);
  }, 1200);
  return;
}

if (action === 'stop') {
  log('正在停止弹幕数据站...');
  const a = portPids();
  const b = recorderPids();
  if (!a.length && !b.length) { log('  没有运行中的进程。'); process.exit(0); }
  // 先备份再停（保证数据完整）
  log('[备份] 停止前保存数据快照…');
  autoBackup('before-stop');
  for (const q of a) kill(q, '网站服务');
  for (const q of b) kill(q, '录制器');
  log('全部已停止。');
  process.exit(0);
}

if (action === 'open') {
  // 先检测服务是否在跑
  const check = () => new Promise(resolve => {
    const req = http.get('http://' + BROWSE + ':' + PORT + '/api/stats', { timeout: 2500 }, res => {
      res.resume();
      resolve(res.statusCode === 200);
    });
    req.on('error', () => resolve(false));
    req.on('timeout', () => { req.destroy(); resolve(false); });
  });

  check().then(ok => {
    if (ok) {
      updateUrlFiles();
      try { execSync('start "" http://' + BROWSE + ':' + PORT, { shell: 'cmd.exe', stdio: 'ignore' }); } catch (e) {}
      log('');
      log('已在浏览器打开 http://' + BROWSE + ':' + PORT);
      log('');
      process.exit(0);
    } else {
      log('');
      log('========================================');
      log('  [X] 网站服务没有在运行');
      log('========================================');
      log('');
      log('  端口 ' + PORT + ' 没有监听，浏览器即使打开也是空白页。');
      log('');
      log('  请先双击：启动服务.bat');
      log('');
      log('  或者直接运行：node 启动器.js start');
      log('');
      process.exit(1);
    }
  });
  return;
}

log('');
log('========================================');
log('  弹幕数据站 启动器');
log('========================================');
log('');

const existing = portPids();
if (existing.length) {
  log('[!] 端口 ' + PORT + ' 被占用，正在清理...');
  for (const q of existing) kill(q, '网站服务');
}

log('[备份] 启动前保存数据快照…');
autoBackup('before-start');

log('[1/2] 启动录制器...');
spawn(process.execPath, ['index.js'], { cwd: DIR, detached: true, stdio: 'ignore', windowsHide: true, env: childEnv }).unref();

setTimeout(() => {
  log('[2/2] 启动网站服务...');
  spawn(process.execPath, ['server.js'], { cwd: DIR, detached: true, stdio: 'ignore', windowsHide: true, env: childEnv }).unref();

  setTimeout(() => {
    updateUrlFiles();
    http.get('http://' + BROWSE + ':' + PORT + '/api/stats', res => {
      let d = '';
      res.on('data', c => d += c);
      res.on('end', () => {
        log('');
        log('========================================');
        log('  ✓ 启动成功');
        try {
          const s = JSON.parse(d);
          log('  主播 ' + s.channels + ' 个 | 场次 ' + s.sessions + ' | 事件 ' + s.danmaku + ' | 录制中 ' + s.living);
        } catch (e) {}
        log('');
        log('  网站地址：http://' + BROWSE + ':' + PORT);
        log('  关闭窗口不影响服务，停止请双击「停止服务」');
        log('========================================');
        try { execSync('start "" http://' + BROWSE + ':' + PORT, { shell: 'cmd.exe' }); } catch (e) {}
        setTimeout(() => process.exit(0), 1500);
      });
    }).on('error', () => {
      log('  [!] 网站未响应，检查 server.log');
      process.exit(1);
    });
  }, 3000);
}, 2000);
