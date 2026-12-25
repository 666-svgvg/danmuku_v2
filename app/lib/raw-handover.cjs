'use strict';
// raw-handover.cjs — 双进程逐房交接「控制通道」（文件版，原子写）
// 用法（待接入 collector）：
//   const h = createHandover('<项目根>/rawsplit-status/handover.json');
//   新 collector：某房 认证成功+收到首个业务帧() 后 -> h.take(uid, myOwner)
//   旧 collector：每 2-3 秒 -> 对每房 h.isTakenByOther(uid, myOwner) ? 关掉该房 WS : 继续
//   全部房间都交完 -> 旧 collector 退出
const fs = require('node:fs');
const path = require('node:path');

function createHandover(file, opts) {
  opts = opts || {};
  const f = path.resolve(file);
  const now = opts.now || (() => Date.now());
  function readAll() { try { return JSON.parse(fs.readFileSync(f, 'utf8')) || {}; } catch (_) { return {}; } }
  function writeAll(obj) { const tmp = f + '.tmp.' + process.pid; fs.writeFileSync(tmp, JSON.stringify(obj)); fs.renameSync(tmp, f); }
  function reset(epoch) { const e = String(epoch || now()); writeAll({ epoch: e, taken: {} }); return e; }
  function take(uid, owner, epoch) { const o = readAll(); if (epoch && o.epoch && String(o.epoch) !== String(epoch)) throw new Error('HANDOVER_EPOCH_MISMATCH'); o.taken = o.taken || {}; o.taken[String(uid)] = { owner: String(owner), ts: now() }; writeAll(o); return o.taken[String(uid)]; }
  function takenOf(uid) { const o = readAll(); return (o.taken && o.taken[String(uid)]) || null; }
  function isTakenByOther(uid, myOwner) { const t = takenOf(uid); return !!(t && t.owner !== String(myOwner)); }
  function stats() { const o = readAll(); return { epoch: o.epoch || null, taken: Object.keys(o.taken || {}).length }; }
  return { file: f, readAll, reset, take, takenOf, isTakenByOther, stats };
}
module.exports = { createHandover };