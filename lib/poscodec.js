/**
 * uid 倒排位置编解码
 *
 * v1（旧格式，gz=0/1）：每条位置 6 字节 = skey(3B 大端) + (seq<<3 | type)(3B)
 *   n<=20 原样存；>20 整体 gzip。
 *
 * v2（新格式，gz=2/3）：把「弹幕(1)」和「进房(5)」折叠成每个 (uid, skey) 的计数，不再逐条存 seq；
 *   其它类型（2 礼物 / 3 舰长 / 4 SC / 6 点赞 …）仍逐条存 seq 位置。
 *   结构：uint32 nSeq + nSeq*6B(编码同 v1) + uint32 nCnt + nCnt*(skey 3B + uleb128 c1 + uleb128 c5)
 *   原始长度 <= 20 个位置 → gz=2 不压缩；否则 gzip-9 → gz=3。
 *   n 列 = 原始位置总数（= seq 条数 + 计数之和），与原语义一致。
 */
const zlib = require('zlib');

const RAW_LIMIT = 20;
const MAX_SKEY = 0xFFFFFF;      // 16,777,215
const MAX_SEQ = 0x1FFFFF;       // 2,097,151（seq<<3 仍在 24 位内）
const V2_RAW = 2, V2_GZ = 3;

function _varintPush(arr, v) {
  v = v >>> 0;
  while (v >= 0x80) { arr.push((v & 0x7f) | 0x80); v >>>= 7; }
  arr.push(v);
}
function _varintRead(buf, off) {
  let v = 0, shift = 0, b;
  do { b = buf[off++]; v |= (b & 0x7f) << shift; shift += 7; } while (b & 0x80);
  return [v >>> 0, off];
}

function _encodeSeqBuf(seqs) {
  const out = Buffer.alloc(seqs.length * 6);
  let off = 0;
  for (let i = 0; i < seqs.length; i++) {
    const skey = seqs[i][0], seq = seqs[i][1], type = seqs[i][2] || 0;
    if (skey > MAX_SKEY) throw new Error('skey 溢出: ' + skey);
    if (seq > MAX_SEQ) throw new Error('seq 溢出: ' + seq);
    out.writeUIntBE(skey, off, 3);
    out.writeUIntBE(((seq << 3) | (type & 7)) >>> 0, off + 3, 3);
    off += 6;
  }
  return out;
}

/** 统一编码出口：seqs（逐条 [[skey,seq,type]]）+ counts（Map skey → [c1,c5]） */
function encodeMixed(seqs, counts) {
  seqs = seqs || []; counts = counts || new Map();
  seqs.sort(function (a, b) { return (a[0] - b[0]) || (a[1] - b[1]); });
  const seqBuf = _encodeSeqBuf(seqs);
  const skeys = Array.from(counts.keys()).sort(function (a, b) { return a - b; });
  const cb = [];
  let n = seqs.length;
  for (const sk of skeys) {
    const c = counts.get(sk) || [0, 0];
    if (sk > MAX_SKEY) throw new Error('skey 溢出: ' + sk);
    const h = Buffer.alloc(3); h.writeUIntBE(sk, 0, 3);
    cb.push(h[0], h[1], h[2]);
    _varintPush(cb, c[0] || 0); _varintPush(cb, c[1] || 0);
    n += (c[0] || 0) + (c[1] || 0);
  }
  const buf = Buffer.alloc(8 + seqBuf.length + cb.length);
  buf.writeUInt32BE(seqs.length, 0);
  seqBuf.copy(buf, 4);
  buf.writeUInt32BE(skeys.length, 4 + seqBuf.length);
  Buffer.from(cb).copy(buf, 8 + seqBuf.length);
  if (n <= RAW_LIMIT) return { pos: buf, gz: V2_RAW, n: n };
  return { pos: zlib.gzipSync(buf, { level: 9 }), gz: V2_GZ, n: n };
}

/** list: [[skey, seq, type], ...] → 折叠 type1/5 后编码为 v2 */
function encodePositions(list) {
  const counts = new Map(); const seqs = [];
  for (let i = 0; i < list.length; i++) {
    const sk = list[i][0], sq = list[i][1], t = list[i][2] || 0;
    if (t === 1 || t === 5) {
      let c = counts.get(sk); if (!c) { c = [0, 0]; counts.set(sk, c); }
      if (t === 1) c[0]++; else c[1]++;
    } else seqs.push([sk, sq, t]);
  }
  return encodeMixed(seqs, counts);
}

function _decodeV2(buf) {
  const nSeq = buf.readUInt32BE(0);
  const seqs = []; let off = 4;
  for (let i = 0; i < nSeq; i++) {
    const skey = buf.readUIntBE(off, 3);
    const v = buf.readUIntBE(off + 3, 3);
    seqs.push([skey, v >>> 3, v & 7]);
    off += 6;
  }
  const nCnt = buf.readUInt32BE(off); off += 4;
  const counts = [];
  for (let i = 0; i < nCnt; i++) {
    const skey = buf.readUIntBE(off, 3); off += 3;
    let r = _varintRead(buf, off); const c1 = r[0]; off = r[1];
    r = _varintRead(buf, off); const c5 = r[0]; off = r[1];
    counts.push([skey, c1, c5]);
  }
  return { seqs: seqs, counts: counts };
}

/** 统一解码：v1（gz=0/1）→ seqs=全部位置、counts=[]；v2（gz=2/3）→ {seqs, counts} */
function decodePositionsFull(pos, gz) {
  const buf = Buffer.isBuffer(pos) ? pos : Buffer.from(pos);
  if (gz === V2_RAW) return _decodeV2(buf);
  if (gz === V2_GZ) return _decodeV2(zlib.gunzipSync(buf));
  const raw = gz ? zlib.gunzipSync(buf) : buf;
  const out = new Array(Math.floor(raw.length / 6));
  for (let i = 0, off = 0; i < out.length; i++, off += 6) {
    const v = raw.readUIntBE(off + 3, 3);
    out[i] = [raw.readUIntBE(off, 3), v >>> 3, v & 7];
  }
  return { seqs: out, counts: [] };
}

/** 兼容旧调用：只返回带 seq 的位置（v2 下不含已折叠的弹幕/进房） */
function decodePositions(pos, gz) { return decodePositionsFull(pos, gz).seqs; }

module.exports = { encodePositions, encodeMixed, decodePositions, decodePositionsFull, RAW_LIMIT, MAX_SKEY, MAX_SEQ };
