/** 5000 条分块 */
const { packBlock, unpackBlock } = require('./codec');

const BLOCK_SIZE = 5000;

/**
 * 把按 ts 升序的行切成块
 * @returns [{ seqFrom, seqTo, rows }]
 */
function splitBlocks(rows, size, offset) {
  const n = size || BLOCK_SIZE;
  const base = Number(offset) || 0;      // 已归档的最大 seq，新块的 seq 从这里往后接
  const out = [];
  for (let i = 0; i < rows.length; i += n) {
    const part = rows.slice(i, i + n);
    out.push({ seqFrom: base + i + 1, seqTo: base + i + part.length, rows: part });
  }
  return out;
}

/** 打包一个块 */
function packChunk(chunk, opt) {
  return {
    seqFrom: chunk.seqFrom,
    seqTo: chunk.seqTo,
    nItems: chunk.rows.length,
    payload: packBlock(chunk.rows, opt),
  };
}

/**
 * 从块里取指定 seq 区间的事件（seq 是 1-based 全局序号）
 * @returns 事件数组，附带其全局 seq
 */
function sliceChunk(payload, seqFrom, wantFrom, wantTo) {
  const { events } = unpackBlock(payload);
  const out = [];
  for (let i = 0; i < events.length; i++) {
    const seq = seqFrom + i;
    if (seq < wantFrom) continue;
    if (seq > wantTo) break;
    out.push({ seq, ...events[i] });
  }
  return out;
}

module.exports = { splitBlocks, packChunk, sliceChunk, BLOCK_SIZE };
