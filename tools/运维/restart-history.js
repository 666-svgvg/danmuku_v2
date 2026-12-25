#!/usr/bin/env node
// 记录服务重启历史。
// 起因：systemd 服务内 sudo journalctl 会卡死，Web 页面读不到历史。
// 方案：由 root cron 定期跑本脚本，把 journalctl 里的 Started/Stopping/Failed 抽出来存 JSON，
//       Web 页面只读这个 JSON（毫秒级）。
const { execSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const OUT = path.join(__dirname, '..', '..', 'logs', 'restarts.json');
// 采集/消费分离（可选）也带上：split collector / consumer，以及当前存在的 danmaku-split-* 临时 unit（交接用 handover*）
const BASE = ['danmaku-v2-web', 'danmaku-v2-recorder', 'danmaku-split-collector', 'danmaku-split-consumer'];
let extra = [];
try {
  const u = execSync("systemctl list-units --all --plain --no-legend 'danmaku-split-*' --no-pager 2>/dev/null | awk '{print $1}'", { encoding: 'utf8', timeout: 10000, shell: '/bin/bash' });
  extra = u.split('\n').map(function (x) { return x.trim().replace(/\.service$/, ''); }).filter(Boolean);
} catch (e) {}
const SERVICES = BASE.concat(extra.filter(function (x) { return BASE.indexOf(x) < 0; }));

const JC = (process.getuid && process.getuid() === 0) ? 'journalctl' : 'sudo -n journalctl';
const out = {};
for (const svc of SERVICES) {
  const list = [];
  try {
    const raw = execSync(
      JC + ' -u ' + svc + ' --since "90 days ago" --no-pager -o short-iso 2>/dev/null | grep -E "Started|Stopping|Failed" | tail -200',
      { encoding: 'utf8', timeout: 30000, shell: '/bin/bash' }
    );
    for (const line of raw.split('\n')) {
      if (!line.trim()) continue;
      const m = /^(\S+)\s+\S+\s+\S+\s+(.*)$/.exec(line);
      const ts = m ? m[1] : '';
      const msg = (m ? m[2] : line).replace(/^systemd\[\d+\]:\s*/, '');
      let kind = 'other';
      if (/Started/.test(msg)) kind = 'start';
      else if (/Stopping/.test(msg)) kind = 'stop';
      else if (/Failed|FAILURE/.test(msg)) kind = 'fail';
      list.push({ ts: ts, kind: kind, msg: msg.slice(0, 140) });
    }
  } catch (e) { /* 保留空数组 */ }
  out[svc] = list;
}
fs.writeFileSync(OUT, JSON.stringify({ updated: Date.now(), services: out }, null, 1));
const total = Object.values(out).reduce(function (a, x) { return a + x.length; }, 0);
console.log('[' + new Date().toLocaleString('zh-CN', { hour12: false }) + '] 已更新重启历史，共 ' + total + ' 条');