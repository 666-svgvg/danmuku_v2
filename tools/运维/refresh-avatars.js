#! /usr/bin/env node
// 每日刷新全部主播头像缓存（约 05:10 由 cron 调用）
const fs = require('fs'), path = require('path'), https = require('https'), http = require('http');
const { DatabaseSync } = require('node:sqlite');
const ROOT = path.resolve(__dirname, '..', '..');
const DB = path.join(ROOT, 'data', 'v2.db');
const DIR = path.join(ROOT, 'data', 'avatars');
const db = new DatabaseSync(DB);
db.exec('PRAGMA busy_timeout=30000');   // 写字段撞锁时等 30s
const rows = db.prepare("SELECT uid, face_url FROM channel WHERE COALESCE(face_url,'')<>''").all();
fs.mkdirSync(DIR, { recursive: true });
let ok = 0, fail = 0;
function fetchOne(row, cb){
  const url = row.face_url; if (!/^https?:/i.test(url)) return cb();
  const mod = url.startsWith('https:') ? https : http;
  const req = mod.get(url, { headers: { 'User-Agent': 'Mozilla/5.0', 'Referer': 'https://www.bilibili.com/' }, timeout: 10000 }, (r) => {
    if (r.statusCode !== 200) { r.resume(); fail++; return cb(); }
    const chunks = []; r.on('data', c => chunks.push(c));
    r.on('end', () => { try { fs.writeFileSync(path.join(DIR, row.uid + '.img'), Buffer.concat(chunks)); ok++; } catch (e) { fail++; } cb(); });
  });
  req.on('error', () => { fail++; cb(); });
  req.on('timeout', () => { req.destroy(); });
}
let i = 0;
(function next(){
  if (i >= rows.length) { console.log('[' + new Date().toLocaleString('zh-CN',{hour12:false}) + '] 头像刷新完成 ok=' + ok + ' fail=' + fail); process.exit(0); }
  fetchOne(rows[i++], () => setTimeout(next, 120));
})();
