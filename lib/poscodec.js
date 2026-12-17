/**
 * uid 倒排位置编解码
 *
 * 每条记录 6 字节：
 *   字节 0-2  skey（3 字节大端，最大 16,777,215）
 *   字节 3-5  seq << 3 | type
 *             seq 最大 2,097,151（21 位）；type 0-7（3 位）
 *
 * 用户位置数 <= 20 直接存原样；> 20 整体 gzip
 */
const zlib = require('zlib');

const RAW_LIMIT = 20;
const MAX_SKEY = 0xFFFFFF;      // 16,777,215
const MAX_SEQ = 0x1FFFFF;       // 2,097,151（seq<<3 仍在 24 位内：2^21-1）

/** @param {Array<[number,number,number]>} list [[skey,seq,type], ...] */
function encodePositions(list) {
  const n = list.length;
  const buf = Buffer.alloc(n * 6);
  let off = 0;
  for (let i = 0; i < n; i++) {
    const skey = list[i][0], seq = list[i][1], type = list[i][2] || 0;
    if (skey > MAX_SKEY) throw new Error("skey 溢出: " + skey);
    if (seq > MAX_SEQ) throw new Error("seq 溢出: " + seq);
    buf.writeUIntBE(skey, off, 3);
    buf.writeUIntBE((seq << 3) | (type & 7), off + 3, 3);
    off += 6;
  }
  const raw = buf.subarray(0, off);
  if (n <= RAW_LIMIT) return { pos: raw, gz: 0, n };
  return { pos: zlib.gzipSync(raw, { level: 9 }), gz: 1, n };
}

/** @returns Array<[number,number,number]> [[skey,seq,type], ...] */
function decodePositions(pos, gz) {
  const buf = Buffer.isBuffer(pos) ? pos : Buffer.from(pos);
  const raw = gz ? zlib.gunzipSync(buf) : buf;
  const n = Math.floor(raw.length / 6);
  const out = new Array(n);
  for (let i = 0, off = 0; i < n; i++, off += 6) {
    const v = raw.readUIntBE(off + 3, 3);
    out[i] = [raw.readUIntBE(off, 3), v >>> 3, v & 7];
  }
  return out;
}

module.exports = { encodePositions, decodePositions, RAW_LIMIT, MAX_SKEY, MAX_SEQ };
