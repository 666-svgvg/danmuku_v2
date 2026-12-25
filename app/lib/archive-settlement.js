'use strict';
const {gunzipSync}=require('node:zlib');
const {decodeEvents}=require('../../lib/codec-decode');
const money=['guard_income','total_income','gift_income','sc_income'];
const pay=['gift_users','gift_cnt','guard_users','guard_cnt','guard_lv1','guard_lv2','guard_lv3','sc_users','sc_cnt','gang_users','gang_cnt','pay_users'];
const exists=(db,t)=>!!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(t);
function events(db,sid){
  const sm=db.prepare('SELECT skey FROM session_map WHERE session_id=?').get(sid);if(!sm)return [];
  const out=[];for(const b of db.prepare('SELECT payload FROM dm_blob WHERE skey=? ORDER BY seq_from').all(sm.skey))out.push(...decodeEvents(JSON.parse(gunzipSync(b.payload))));
  for(const h of db.prepare('SELECT uid,type,ts_ms,text,extra,guard_level FROM dm_hot WHERE skey=? AND type IN (2,3,4)').all(sm.skey)){
    out.push({uid:h.uid,type:h.type,ts:h.ts_ms,text:h.text,guardLevel:h.guard_level,price:h.type===4?Number(JSON.parse(h.extra||'{}').price)||0:0});
  }return out;
}
function localDay(ms) {
  const d = new Date(ms);
  return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
}

/**
 * 算某一天
 * 返回 [{ day, uid, gift_users, gift_cnt, ... }]
 */
function aggOneDay(db, day, anchorUid) {
  // 该天开播的所有场次（排除 off- 容器）
  const from = new Date(day + 'T00:00:00').getTime();
  const to = new Date(day + 'T00:00:00').getTime() + 86400000;
  const sessions = db.prepare(`
    SELECT l.session_id, l.uid
      FROM live_session l
     WHERE l.start_ms >= ? AND l.start_ms < ? AND l.uid=?
       AND l.session_id NOT LIKE 'off-%'
  `).all(from, to, anchorUid);

  if (!sessions.length) return [];

  // 每个主播一个聚合器
  const byAnchor = new Map();   // uid -> { giftSet, guardSet, scSet, gangSet, paySet, counts... }

  for (const s of sessions) {
    const evs = events(db, s.session_id);
    for (const e of evs) {
      if (!e.uid) continue;
      if (e.type !== 2 && e.type !== 3 && e.type !== 4) continue;
      let a = byAnchor.get(s.uid);
      if (!a) {
        a = {
          giftSet: new Set(), guardSet: new Set(), scSet: new Set(), gangSet: new Set(), paySet: new Set(),
          gift_cnt: 0, guard_cnt: 0, sc_cnt: 0, gang_cnt: 0,
          guard_lv1: 0, guard_lv2: 0, guard_lv3: 0,
        };
        byAnchor.set(s.uid, a);
      }
      a.paySet.add(e.uid);
      if (e.type === 2) { a.giftSet.add(e.uid); a.gift_cnt++; }
      else if (e.type === 3) {
        a.guardSet.add(e.uid); a.guard_cnt++;
        const lv = Number(e.guardLevel) || 0;
        if (lv === 1) a.guard_lv1++;
        else if (lv === 2) a.guard_lv2++;
        else if (lv === 3) a.guard_lv3++;
      } else if (e.type === 4) {
        const price = Number(e.price) || 0;
        a.scSet.add(e.uid); a.sc_cnt++;
        if (price < 30) { a.gangSet.add(e.uid); a.gang_cnt++; }
      }
    }
  }

  const out = [];
  for (const [uid, a] of byAnchor) {
    out.push({
      day, uid,
      gift_users: a.giftSet.size, gift_cnt: a.gift_cnt,
      guard_users: a.guardSet.size, guard_cnt: a.guard_cnt,
      guard_lv1: a.guard_lv1, guard_lv2: a.guard_lv2, guard_lv3: a.guard_lv3,
      sc_users: a.scSet.size, sc_cnt: a.sc_cnt,
      gang_users: a.gangSet.size, gang_cnt: a.gang_cnt,
      pay_users: a.paySet.size,
    });
  }
  return out;
}
function settle(db,key){
  db.exec('BEGIN IMMEDIATE');
  try {
    const r=db.prepare('SELECT q.version,m.session_id,m.uid,l.start_ms,l.status FROM dm_settlement_pending q JOIN session_map m USING(skey) JOIN live_session l USING(session_id) WHERE q.skey=?').get(key);
    if(!r||r.status!=='ended'||db.prepare('SELECT 1 FROM dm_hot WHERE skey=? LIMIT 1').get(key)||
      (exists(db,'dm_hot_outbox')&&db.prepare('SELECT 1 FROM dm_hot_outbox WHERE session_id=? LIMIT 1').get(r.session_id))||
      (exists(db,'dm_session_stat_pending')&&db.prepare('SELECT 1 FROM dm_session_stat_pending WHERE skey=?').get(key))||
      db.prepare('SELECT MAX(seq_to) AS n FROM dm_blob WHERE skey=?').get(key).n!==r.version){db.exec('ROLLBACK');return false;}
    const old=db.prepare('SELECT '+money.join(',')+' FROM live_session WHERE session_id=?').get(r.session_id);
    const stat=db.prepare('SELECT '+money.join(',')+' FROM dm_session_stat WHERE skey=?').get(key);if(!stat)throw Error('missing archive stats');
    if(money.some(k=>(old[k]||0)!==(stat[k]||0))){
      db.prepare('INSERT OR REPLACE INTO live_session_guard_bak (session_id,old_guard,new_guard,old_total,new_total,old_gift,new_gift,old_sc,new_sc,src,replaced_ms) VALUES(?,?,?,?,?,?,?,?,?,?,?)').run(r.session_id,...money.flatMap(k=>[old[k]||0,stat[k]||0]),'dm_session_stat',Date.now());
      db.prepare('UPDATE live_session SET '+money.map(k=>k+'=?').join(',')+' WHERE session_id=?').run(...money.map(k=>stat[k]||0),r.session_id);
    }
    if(!r.session_id.startsWith('off-')){
      const day=localDay(r.start_ms), row=aggOneDay(db,day,r.uid)[0]||{};
      db.prepare('INSERT INTO pay_daily_stat(day,uid,'+pay.join(',')+') VALUES('+Array(14).fill('?').join(',')+') ON CONFLICT(day,uid) DO UPDATE SET '+pay.map(k=>k+'=excluded.'+k).join(',')).run(day,r.uid,...pay.map(k=>row[k]||0));
    }
    db.prepare('DELETE FROM sc_index WHERE skey=?').run(key);
    const put=db.prepare('INSERT OR REPLACE INTO sc_index(skey,session_id,anchor_uid,ts_ms,uid,uname,price,message) VALUES(?,?,?,?,?,?,?,?)');
    const names=db.prepare('SELECT uname FROM user WHERE uid=?');
    for(const e of events(db,r.session_id))if(e.type===4)put.run(key,r.session_id,r.uid,e.ts||0,e.uid||0,e.uname||names.get(e.uid||0)?.uname||null,Number(e.price)||0,e.text||'');
    db.prepare('DELETE FROM dm_settlement_pending WHERE skey=? AND version=?').run(key,r.version);
    db.exec('COMMIT');return true;
  }catch(e){if(db.isTransaction)db.exec('ROLLBACK');throw e;}
}
function drain(db,log,limit=2){
  if(!exists(db,'dm_settlement_pending'))return 0;let done=0;
  for(const {skey,version} of db.prepare('SELECT skey,version FROM dm_settlement_pending WHERE retry_ms<=? ORDER BY retry_ms,skey LIMIT ?').all(Date.now(),limit)){
    try{if(settle(db,skey)){done++;continue;}}catch(e){log('[场次结算] '+skey+': '+e.message);}
    db.prepare('UPDATE dm_settlement_pending SET retry_ms=? WHERE skey=? AND version=?').run(Date.now()+60000,skey,version);
  }return done;
}
module.exports={drain,settle};

