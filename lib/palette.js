/** 弹幕颜色调色板（实测历史仅 6 种，100% 覆盖） */

const PALETTE = ["#ffffff", "#e33fff", "#ffed4f", "#00fffc", "#ff9800", "#7eff00"];
const DEFAULT_COLOR_IDX = 0;

const _idx = new Map();
PALETTE.forEach((c, i) => _idx.set(c.toLowerCase(), i));

/**
 * 颜色 -> 索引。已知颜色返回数字，未知颜色返回原始字符串（原样保存）
 */
function colorToIdx(color) {
  if (!color) return DEFAULT_COLOR_IDX;
  const i = _idx.get(String(color).toLowerCase());
  return i === undefined ? String(color) : i;
}

/** 索引 -> 颜色。数字查表，字符串原样返回 */
function idxToColor(v) {
  if (typeof v === "string") return v;
  const i = Number(v);
  if (!isFinite(i) || i < 0 || i >= PALETTE.length) return PALETTE[DEFAULT_COLOR_IDX];
  return PALETTE[i];
}

module.exports = { PALETTE, DEFAULT_COLOR_IDX, colorToIdx, idxToColor };
