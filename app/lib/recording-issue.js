'use strict';
/**
 * Per-session recording quality flags. This module is read-only at request time.
 * The explicit backfill script creates/updates the independent recording_issue table.
 * Existing recorder/live_session fields are never modified.
 */
const TABLE = 'recording_issue';
const LABEL = '录制有失误';
const MESSAGE = '数据可能缺失';
// 规则 = 「哪些时间窗内哪些场次缺数据」的人工标注清单，属于各站点自己的运维数据。
// 开源版默认留空；要启用时按下面的字段格式填自己的窗口（scope:'all' 表示窗口内所有场次，
// scope:'session' 需给 target=场次 session_id）：
//   { code, severity:'warning'|'critical', scope:'all'|'session', target?, start:'YYYY-MM-DD HH:MM:SS', end:'...', reason, source }
// 填好后跑对应的回填脚本把这些标注写进 recording_issue 表即可。
const RULES = [
];
const SCHEMA_SQL = [
  'CREATE TABLE IF NOT EXISTS recording_issue (',
  '  session_id TEXT NOT NULL,',
  '  issue_code TEXT NOT NULL,',
  '  uid INTEGER NOT NULL,',
  '  start_ms INTEGER NOT NULL,',
  '  severity TEXT NOT NULL CHECK (severity IN (\'warning\',\'critical\')),',
  '  reason TEXT NOT NULL,',
  '  source TEXT NOT NULL,',
  '  window_start_ms INTEGER NOT NULL,',
  '  window_end_ms INTEGER NOT NULL,',
  '  active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0,1)),',
  '  marked_ms INTEGER NOT NULL,',
  '  PRIMARY KEY (session_id, issue_code)',
  ');',
  'CREATE INDEX IF NOT EXISTS idx_recording_issue_active_uid_start ON recording_issue(uid,start_ms) WHERE active=1'
].join('\n');
function localMs(s) { return Date.parse(String(s).replace(' ','T') + '+08:00'); }
function hasTable(db) { return !!db.prepare("SELECT 1 x FROM sqlite_master WHERE type='table' AND name=?").get(TABLE); }
function normalize(r) { return {...r, window_start_ms:localMs(r.start), window_end_ms:localMs(r.end)}; }
function selectAffected(db, rules=RULES) {
  if (!db.prepare("SELECT 1 x FROM sqlite_master WHERE type='table' AND name='live_session'").get()) throw new Error('live_session missing');
  const pair = db.prepare("SELECT l.session_id,l.uid,l.start_ms,l.end_ms,l.danmaku_count,COALESCE(c.uname,'') uname FROM live_session l LEFT JOIN channel c ON c.uid=l.uid WHERE l.session_id NOT LIKE 'off-%' AND l.start_ms<=? AND (l.end_ms IS NULL OR l.end_ms>=?)" + (''));
  const one = db.prepare("SELECT l.session_id,l.uid,l.start_ms,l.end_ms,l.danmaku_count,COALESCE(c.uname,'') uname FROM live_session l LEFT JOIN channel c ON c.uid=l.uid WHERE l.session_id=? AND l.session_id NOT LIKE 'off-%' AND l.start_ms<=? AND (l.end_ms IS NULL OR l.end_ms>=?)");
  const out=[];
  for (const rawRule of rules) {
    const rule=normalize(rawRule);
    let rows;
    if (rule.scope === 'session') { const r=one.get(rule.target,rule.window_end_ms,rule.window_start_ms); rows=r?[r]:[]; }
    else rows=pair.all(rule.window_end_ms,rule.window_start_ms);
    for (const s of rows) out.push({ session_id:s.session_id, issue_code:rule.code, uid:s.uid, start_ms:s.start_ms, severity:rule.severity, reason:rule.reason, source:rule.source, window_start_ms:rule.window_start_ms, window_end_ms:rule.window_end_ms, session_start_ms:s.start_ms, session_end_ms:s.end_ms, danmaku_count:s.danmaku_count, uname:s.uname });
  }
  return out;
}
function aggregate(rows) {
  const map=new Map();
  for (const r of rows) { let s=map.get(r.session_id); if(!s){s={items:[]};map.set(r.session_id,s);} s.items.push({code:r.issue_code,severity:r.severity,reason:r.reason,source:r.source,window_start_ms:r.window_start_ms,window_end_ms:r.window_end_ms}); }
  const out=new Map();
  for (const [sid,s] of map) { s.items.sort((a,b)=>a.window_start_ms-b.window_start_ms||a.code.localeCompare(b.code)); const severity=s.items.some(x=>x.severity==='critical')?'critical':'warning'; out.set(String(sid),{ flagged:true, kind:'recording_error', label:LABEL, message:MESSAGE, severity, details:s.items }); }
  return out;
}
function getIssueMap(db, sessionIds) {
  const ids=[...new Set((sessionIds||[]).map(String).filter(Boolean))]; const out=new Map(); if(!ids.length|| !hasTable(db)) return out;
  for(let i=0;i<ids.length;i+=300){
    const part=ids.slice(i,i+300); const ph=part.map(()=>'?').join(',');
    const rows=db.prepare('SELECT session_id,issue_code,severity,reason,source,window_start_ms,window_end_ms FROM recording_issue WHERE active=1 AND session_id IN ('+ph+')').all(...part);
    for (const [sid,v] of aggregate(rows)) out.set(sid,v);
  }
  return out;
}
function getIssue(db, sessionId) { return getIssueMap(db,[sessionId]).get(String(sessionId)) || null; }
function decorateRows(db, rows) { const m=getIssueMap(db,(rows||[]).map(r=>r.session_id).filter(Boolean)); for(const r of rows||[]) r.issue=r.session_id?(m.get(String(r.session_id))||null):null; return rows; }
module.exports={TABLE,LABEL,MESSAGE,RULES,SCHEMA_SQL,localMs,hasTable,normalize,selectAffected,aggregate,getIssueMap,getIssue,decorateRows};
