/** 紧凑弹幕编解码 —— 统一入口 */
const zlib = require('zlib');
const { decodeEvents, T, P, TYPE_MAP, EV_TO_TYPE } = require('./codec-decode');
const { encodeBlock } = require('./codec-encode');

/** 编码并 gzip -> Buffer */
function packBlock(rows, opt) {
  const arr = encodeBlock(rows, opt);
  return zlib.gzipSync(JSON.stringify(arr), { level: 9 });
}

/** 解压并解码 -> 事件数组 */
function unpackBlock(buf, prefix) {
  const arr = JSON.parse(zlib.gunzipSync(buf).toString("utf8"));
  return { meta: arr[4] || {}, events: decodeEvents(arr, prefix) };
}

module.exports = { packBlock, unpackBlock, encodeBlock, decodeEvents, T, P, TYPE_MAP, EV_TO_TYPE };
