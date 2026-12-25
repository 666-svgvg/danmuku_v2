#!/usr/bin/env node
/**
 * v2 数据库备份（VACUUM INTO + gzip）
 * 策略：近 7 天每天一份（日备份）+ 每月 1 号留一份（月备份，保留 6 个）
 * 用法：
 *   node backup-v2.js           手动备份
 *   node backup-v2.js --list    列出
 *   node backup-v2.js --clean   只清理过期
 */
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { execSync } = require('child_process');

// 原来用 __dirname，但脚本在 tools/备份/ 下，
//   拼出来的路径是 tools/备份/data/v2.db（不存在）→ 备份一直失败。
//   改成往上两级拿到真正的项目根。
const APP = require('path').resolve(__dirname, '../..');
const DB = path.join(APP, 'data', 'v2.db');
const ROOT = path.join(APP, 'backup');
const DAILY = path.join(ROOT, 'daily');
const WEEKLY = path.join(ROOT, 'weekly');
const MONTHLY = path.join(ROOT, 'monthly');
// 保留策略：3 天日备 + 2 周周备 + 2 月月备 = 最多 7 份
//   原来 7 天 + 6 月，一年下来 60+ 份，磁盘扛不住。
const KEEP_DAILY = 3;
const KEEP_WEEKLY = 2;
const KEEP_MONTHLY = 2;

function ensure() {
  for (const d of [DAILY, WEEKLY, MONTHLY]) if (!fs.existsSync(d)) fs.mkdirSync(d, { recursive: true });
}
function stamp(d) {
  const p = n => String(n).padStart(2, '0');
  return d.getFullYear() + p(d.getMonth() + 1) + p(d.getDate()) + '_' + p(d.getHours()) + p(d.getMinutes());
}
function sizeStr(b) {
  if (b > 1048576) return (b / 1048576).toFixed(1) + ' MB';
  if (b > 1024) return (b / 1024).toFixed(0) + ' KB';
  return b + ' B';
}

async function backup(kind) {
  ensure();
  const lock = path.join(ROOT, '.lock');
  try {
    if (fs.existsSync(lock)) {
      const age = Date.now() - fs.statSync(lock).mtimeMs;
      if (age < 30 * 60000) { console.log('[!] 已有备份在跑，跳过'); return null; }
      fs.unlinkSync(lock);
    }
    fs.writeFileSync(lock, String(process.pid));
  } catch (e) {}

  const dir = kind === 'monthly' ? MONTHLY : (kind === 'weekly' ? WEEKLY : DAILY);
  const name = 'v2_' + stamp(new Date()) + '.db';
  const dest = path.join(dir, name);
  const t0 = Date.now();
  try {
    // VACUUM INTO：WAL 模式下也能拿到一致快照，比 cp 安全
    // 直接在 Node 里做，不走 shell（避免引号嵌套出错）
    const { DatabaseSync } = require('node:sqlite');
    const d = new DatabaseSync(DB, { readOnly: false });
    d.exec("VACUUM INTO '" + dest.replace(/'/g, "''") + "'");
    d.close();
  } catch (e) {
    console.log('[X] VACUUM INTO 失败，改用文件复制: ' + e.message.split('\n')[0]);
    try {
      fs.copyFileSync(DB, dest);
      for (const ext of ['-wal', '-shm']) if (fs.existsSync(DB + ext)) fs.copyFileSync(DB + ext, dest + ext);
    } catch (e2) { console.log('[X] 备份失败: ' + e2.message); try { fs.unlinkSync(lock); } catch (e3) {} return null; }
  }

  const raw = fs.statSync(dest).size;
  // 原来用 readFileSync + gzipSync，把 295MB 整个读进内存再压，
  //   会把整个库读进内存再压，内存暴涨（数百 MB），数据再涨就会 OOM。
  //   改成流式压缩：边读边压，内存占用恒定（约 16KB 缓冲）。
  const gzPath = dest + '.gz';
  try {
    const { createReadStream, createWriteStream } = require('fs');
    const { pipeline } = require('stream/promises');
    const { createGzip } = require('zlib');
    await pipeline(
      createReadStream(dest, { highWaterMark: 1024 * 1024 }),
      createGzip({ level: 9 }),
      createWriteStream(gzPath)
    );
    fs.unlinkSync(dest);
  } catch (e) { console.log('[!] 压缩失败，保留原文件: ' + e.message.split('\n')[0]); }

  const out = fs.existsSync(gzPath) ? gzPath : dest;
  const sz = fs.statSync(out).size;
  console.log('[OK] ' + path.basename(out) + '  ' + sizeStr(raw) + ' -> ' + sizeStr(sz) +
    '  省 ' + Math.round((1 - sz / raw) * 100) + '%  ' + ((Date.now() - t0) / 1000).toFixed(1) + 's');
  try { fs.unlinkSync(lock); } catch (e) {}
  return out;
}

function clean() {
  ensure();
  // 三级保留：日 3 份 / 周 2 份 / 月 2 份，最多 7 份
  for (const [dir, keep] of [[DAILY, KEEP_DAILY], [WEEKLY, KEEP_WEEKLY], [MONTHLY, KEEP_MONTHLY]]) {
    const files = fs.readdirSync(dir).filter(f => f.endsWith('.gz') || f.endsWith('.db'))
      .map(f => ({ f, t: fs.statSync(path.join(dir, f)).mtimeMs }))
      .sort((a, b) => b.t - a.t);
    for (const x of files.slice(keep)) {
      try { fs.unlinkSync(path.join(dir, x.f)); console.log('[清] ' + dir.split('/').pop() + '/' + x.f); } catch (e) {}
    }
  }
}

function list() {
  ensure();
  for (const [dir, label] of [[DAILY, '日备份'], [WEEKLY, '周备份'], [MONTHLY, '月备份']]) {
    console.log('--- ' + label + ' ---');
    const files = fs.readdirSync(dir).sort();
    if (!files.length) { console.log('  （空）'); continue; }
    for (const f of files) console.log('  ' + f + '  ' + sizeStr(fs.statSync(path.join(dir, f)).size));
  }
}

const arg = process.argv[2];
if (arg === '--list') list();
else if (arg === '--clean') { clean(); list(); }
else {
  const now = new Date();
  const isFirst = now.getDate() === 1;
  const isMonday = now.getDay() === 1;   // 每周一存一份周备份
  // backup 改成 async（流式压缩），调用处加 await
  (async function(){ await backup('daily'); if (isMonday && !isFirst) await backup('weekly'); if (isFirst) await backup('monthly'); clean(); list(); })();
  clean();
  list();
}
