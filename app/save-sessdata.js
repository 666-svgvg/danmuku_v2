#!/usr/bin/env node
// 把 B站登录 Cookie（SESSDATA）写进 app/settings.json —— bili.js 启动时会读它（环境变量 SESSDATA 优先）。
// 用法： node app/save-sessdata.js <SESSDATA>
// 提醒：SESSDATA 等同账号登录态，建议用小号；别发群里、别提交仓库（app/settings.json 已在 .gitignore）。
// 写完重启录制器，日志出现 “[登录] ✅ SESSDATA 有效（来源: file）” 即成功。
const fs = require('fs');
const path = require('path');

const v = (process.argv[2] || '').trim();
const SETTINGS = path.join(__dirname, 'settings.json');
if (!v) { console.log('用法: node app/save-sessdata.js <SESSDATA>'); process.exit(1); }
if (v.length < 30) console.log('[!] 值长度只有 ' + v.length + '，可能不完整（正常 60~100 字符）');

let s = {};
try { s = JSON.parse(fs.readFileSync(SETTINGS, 'utf8')) || {}; } catch (e) {}
s.sessdata = v;
s.updatedAt = new Date().toISOString();
fs.writeFileSync(SETTINGS, JSON.stringify(s, null, 2) + '\n', { mode: 0o600 });
try { fs.chmodSync(SETTINGS, 0o600); } catch (e) {}

console.log('OK 已保存 SESSDATA（' + v.length + ' 字符）→ ' + SETTINGS);
console.log('下一步：重启录制器，日志出现 “[登录] ✅ SESSDATA 有效（来源: file）” 即成功。');
console.log('提醒：建议用小号（SESSDATA 等同账号登录态），别发群里 / 别提交仓库。');
