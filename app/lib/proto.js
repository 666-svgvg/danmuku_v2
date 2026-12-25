// lib/proto.js — B站直播 WS 协议编解码
const zlib = require('zlib');

const OP_HEARTBEAT = 2;
const OP_HEARTBEAT_REPLY = 3;
const OP_MESSAGE = 5;
const OP_AUTH = 7;
const OP_AUTH_REPLY = 8;

function encode(op, body, ver = 1) {
  const b = Buffer.isBuffer(body) ? body : Buffer.from(String(body), 'utf8');
  const n = Buffer.alloc(16 + b.length);
  n.writeUInt32BE(16 + b.length, 0);
  n.writeUInt16BE(16, 4);
  n.writeUInt16BE(ver, 6);
  n.writeUInt32BE(op, 8);
  n.writeUInt32BE(1, 12);
  b.copy(n, 16);
  return n;
}

function decode(buf) {
  const out = [];
  let off = 0;
  while (off + 16 <= buf.length) {
    const len = buf.readUInt32BE(off);
    if (len < 16 || off + len > buf.length) break;
    const hl = buf.readUInt16BE(off + 4);
    const ver = buf.readUInt16BE(off + 6);
    const op = buf.readUInt32BE(off + 8);
    out.push({ op, ver, body: buf.slice(off + hl, off + len) });
    off += len;
  }
  return out;
}

// 从 buffer 里逐一取出完整 JSON 对象（兼容粘连与截断）
function takeJson(buf) {
  const out = [];
  let i = 0;
  const len = buf.length;
  while (i < len) {
    // 跳过空白/分隔符
    while (i < len && buf[i] !== 0x7b) i++;  // 找 '{'
    if (i >= len) break;
    // 从 '{' 开始做括号配对（字符串感知）
    let depth = 0, inStr = false, esc = false, j = i;
    let end = -1;
    for (; j < len; j++) {
      const c = buf[j];
      if (esc) { esc = false; continue; }
      if (c === 0x5c) { esc = true; continue; }   // \\
      if (c === 0x22) { inStr = !inStr; continue; } // "
      if (inStr) continue;
      if (c === 0x7b) depth++;
      else if (c === 0x7d) { depth--; if (depth === 0) { end = j; break; } }
    }
    if (end < 0) break;             // 不完整，丢弃
    const str = buf.slice(i, end + 1).toString('utf8');
    try { out.push(JSON.parse(str)); } catch {}
    i = end + 1;
  }
  return out;
}

// 把一条 WS 消息展开成所有业务 JSON
function extractMessages(buf, onAuthReply, initiallyAuthenticated = false) {
  const msgs = [];
  let accepted = initiallyAuthenticated;
  for (const f of decode(buf)) {
    if (f.op === OP_AUTH_REPLY) {
      if (onAuthReply) {
        let reply;
        try { reply = JSON.parse(f.body.toString("utf8")); } catch {}
        const ok = reply?.code === 0;
        accepted = ok;
        onAuthReply(ok);
      }
      continue;
    }
    if (f.op !== OP_MESSAGE || !accepted) continue;
    if (f.ver === 2 || f.ver === 3) {
      let inner = null;
      try {
        inner = f.ver === 2 ? zlib.inflateSync(f.body) : zlib.brotliDecompressSync(f.body);
      } catch { continue; }
      // 解压后可能是多包，也可能是粘连 JSON
      const sub = decode(inner);
      if (sub.length && sub.every(x => x.op === OP_MESSAGE)) {
        for (const g of sub) for (const j of takeJson(g.body)) msgs.push(j);
      } else {
        for (const j of takeJson(inner)) msgs.push(j);
      }
    } else {
      for (const j of takeJson(f.body)) msgs.push(j);
    }
  }
  return msgs;
}

module.exports = { encode, decode, extractMessages, takeJson, OP_AUTH, OP_HEARTBEAT, OP_MESSAGE, OP_AUTH_REPLY };
