// 本地粉丝重合度预计算
// 抓完 fan_medal_member 后跑一次，把 79 个主播的两两重合度全算好存起来
// 查询时直接读缓存，零计算、零外部请求

/**
 * 计算所有主播对的重合度
 * @param {object} db 数据库连接
 * @param {object} st prepared statements
 * @param {Array} uids 主播 uid 列表
 * @param {function} log 日志函数
 * @returns {Promise<{pairs:number, elapsedMs:number}>}
 */
async function computeAllOverlaps(db, st, uids, log) {
  const t0 = Date.now();
  const list = [...new Set(uids.map(Number).filter(x => x > 0))];
  if (list.length < 2) return { pairs: 0, elapsedMs: 0 };

  // 1) 一次性把所有人的成员读进内存（uid -> Map(memberUid -> {level, guard})）
  const membersOf = new Map();
  const rows = db.prepare(
    'SELECT target_uid, uid, level, guard_level FROM fan_medal_member WHERE target_uid IN (' +
    list.map(() => '?').join(',') + ')'
  ).all(...list);

  for (const r of rows) {
    const t = Number(r.target_uid);
    if (!membersOf.has(t)) membersOf.set(t, new Map());
    membersOf.get(t).set(Number(r.uid), {
      level: Number(r.level) || 0,
      guard: Number(r.guard_level) || 0
    });
  }

  // 只保留真的有成员的主播
  const active = list.filter(u => membersOf.has(u) && membersOf.get(u).size > 0);
  log(`[重合度计算] ${active.length} 个主播，共 ${rows.length.toLocaleString()} 条成员`);

  // 2) 两两计算
  const LEVEL_BUCKETS = [
    [1, 10, '1~10'], [11, 20, '11~20'], [21, 30, '21~30'],
    [31, 40, '31~40'], [41, 50, '41~50'], [51, 60, '51~60']
  ];

  function levelDist(members) {
    const out = LEVEL_BUCKETS.map(([a, b, range]) => ({ range, count: 0 }));
    for (const m of members.values()) {
      for (let i = 0; i < LEVEL_BUCKETS.length; i++) {
        if (m.level >= LEVEL_BUCKETS[i][0] && m.level <= LEVEL_BUCKETS[i][1]) {
          out[i].count++;
          break;
        }
      }
    }
    return out;
  }

  function guardDist(members) {
    let g1 = 0, g2 = 0, g3 = 0;
    for (const m of members.values()) {
      if (m.guard === 1) g1++;
      else if (m.guard === 2) g2++;
      else if (m.guard === 3) g3++;
    }
    return [{ tier: '舰长', count: g3 }, { tier: '提督', count: g2 }, { tier: '总督', count: g1 }];
  }

  let pairs = 0;
  const now = Date.now();
  db.exec('BEGIN');
  try {
    for (let i = 0; i < active.length; i++) {
      const a = active[i];
      const setA = membersOf.get(a);
      for (let j = i + 1; j < active.length; j++) {
        const b = active[j];
        const setB = membersOf.get(b);

        // 交集：遍历小的那个
        const [small, large] = setA.size <= setB.size ? [setA, setB] : [setB, setA];
        const interA = new Map();   // 交集里属于 setA 的成员
        const interB = new Map();
        let inter = 0, sharedGuard = 0;
        for (const [uid, m] of small) {
          if (large.has(uid)) {
            inter++;
            const lm = large.get(uid);
            if (m.guard > 0 && lm.guard > 0) sharedGuard++;
          }
        }
        // 重新收集交集两边的成员对象（为了算等级/舰队分布）
        for (const [uid, m] of setA) if (setB.has(uid)) interA.set(uid, m);
        for (const [uid, m] of setB) if (setA.has(uid)) interB.set(uid, m);

        const aTotal = setA.size, bTotal = setB.size;
        const aInB = aTotal > 0 ? Math.round(inter / aTotal * 10000) / 100 : 0;
        const bInA = bTotal > 0 ? Math.round(inter / bTotal * 10000) / 100 : 0;

        st.insOverlapLocal.run(
          a, b, aTotal, bTotal, inter, sharedGuard,
          aInB, bInA,
          JSON.stringify(levelDist(interA)), JSON.stringify(levelDist(interB)),
          JSON.stringify(guardDist(interA)), JSON.stringify(guardDist(interB)),
          now
        );
        pairs++;
      }
    }
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }

  const elapsed = Date.now() - t0;
  log(`[重合度计算] ✅ ${pairs} 组，耗时 ${(elapsed / 1000).toFixed(1)} 秒`);
  return { pairs, elapsedMs: elapsed };
}

module.exports = { computeAllOverlaps };
