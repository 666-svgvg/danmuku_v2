#! /usr/bin/env node
// 日志轮转：超过 5MB 的 *.log 切分为 .1 .2 ...，保留最近 7 个历史文件；每天 04:30 由 cron 调用
const fs = require('fs'), path = require('path');
const dir = path.resolve(__dirname, '..', '..', 'logs');
const MAX = 20 * 1024 * 1024, KEEP = 10;
let n = 0;
try { for (const f of fs.readdirSync(dir)) {
  if (!f.endsWith('.log')) continue;
  const fp = path.join(dir, f); let st; try { st = fs.statSync(fp); } catch (e) { continue; }
  if (!st.isFile() || st.size < MAX) continue;
  for (let i = KEEP; i >= 1; i--) { const old = fp + '.' + i, nw = fp + '.' + (i + 1); if (fs.existsSync(nw)) fs.unlinkSync(nw); if (fs.existsSync(old)) fs.renameSync(old, nw); }
  fs.renameSync(fp, fp + '.1'); fs.writeFileSync(fp, ''); n++;
} } catch (e) { console.error(e.message); }
let rm = 0; const KEEP_DAYS = 180, now = Date.now();
try { for (const f of fs.readdirSync(dir)) { if (!/^access-\d{4}-\d{2}-\d{2}\.log$/.test(f)) continue; const fp2 = path.join(dir, f); if (now - fs.statSync(fp2).mtimeMs > KEEP_DAYS*86400000) { fs.unlinkSync(fp2); rm++; } } } catch (e) {}
console.log('[' + new Date().toLocaleString('zh-CN',{hour12:false}) + '] 日志轮转完成 ' + n + ' 个，清理旧访问日志 ' + rm + ' 个');
