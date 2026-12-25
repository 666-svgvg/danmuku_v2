'use strict';
// 权威在播状态判定小工具（snapshotLoop / 巡查共用，纯函数可测）。
//
// 规则：某房间的批量状态响应必须结构有效、live_status ∈ {0,1,2}、且归属匹配
// （uid 一致；room_id 一致或 short_id 对应）才算一次「成功权威读取」。
// 缺失/无效响应 = 未知：不得覆盖 lastSnap/lastSnap.batchCheckedAt，不得写 snapshot /
// channel.is_living，也不得 reconcile；巡查只有在近期有过成功权威读取时才允许强制收尾。
function isValidRoomStatus(info, ch) {
  if (!info || info.live_status == null) return false;
  const status = Number(info.live_status);
  if (![0, 1, 2].includes(status)) return false;
  if (ch) {
    if (info.room_id != null && Number(info.room_id) !== Number(ch.room_id) && Number(info.short_id || 0) !== Number(ch.room_id)) return false;
    if (info.uid != null && Number(info.uid) !== Number(ch.uid)) return false;
  }
  return true;
}

function hasFreshAuthority(snapOrCheckedAt, now, maxAgeMs) {
  const at = snapOrCheckedAt && typeof snapOrCheckedAt === 'object'
    ? Number(snapOrCheckedAt.batchCheckedAt) || 0
    : Number(snapOrCheckedAt) || 0;
  const n = Number(now);
  const max = Number(maxAgeMs);
  if (!(at > 0) || !Number.isFinite(n) || !(max > 0)) return false;
  const age = n - at;
  return age >= 0 && age <= max;
}

module.exports = { isValidRoomStatus, hasFreshAuthority };
