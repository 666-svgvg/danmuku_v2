#!/usr/bin/env node
'use strict';
/* Default-off rawOnly collector service entry (real bili/ws via RoomRecorder; no fake transport here).
 * It opens only raw_frame schema and writes raw frames. No business parser/wire/db.js is loaded;
 * rawOnly RoomRecorder uses AUTH_REPLY-only control processing. The independent consumer owns
 * raw_consumer_lease + raw_frame_cursor + business tables. No production config is modified. */
const fs = require('node:fs'); const path = require('node:path'); const { DatabaseSync } = require('node:sqlite');
const RoomRecorder = require('./recorder.js'); const rawq = require('./raw-frame-queue.cjs');
function parseArgs(argv) { const out = {}; for (let i = 0; i < argv.length; i += 1) { const a = argv[i]; if (!a.startsWith('--')) throw new Error('unknown argument ' + a); const eq = a.indexOf('='); if (eq > 0) { out[a.slice(2, eq)] = a.slice(eq + 1); continue; } const key = a.slice(2); const next = argv[i + 1]; if (next !== undefined && !next.startsWith('--')) { out[key] = next; i += 1; } else out[key] = '1'; } return out; }
function readChannels(configPath) { const file = path.resolve(configPath || process.env.CONFIG || path.join(__dirname, '..', 'config.json')); const cfg = JSON.parse(fs.readFileSync(file, 'utf8')); if (!Array.isArray(cfg.channels)) throw new Error('RAW_COLLECTOR_CONFIG_NO_CHANNELS'); return cfg.channels; }
function selectChannels(channels, roomIds) { const ids = String(roomIds || '').split(',').map(s => s.trim()).filter(Boolean); const seen = new Set(); const out = []; const missing = []; for (const id of ids) { if (seen.has(id)) continue; seen.add(id); const ch = channels.find(c => String(c.room_id) === id) || channels.find(c => String(c.uid) === id); if (!ch) { missing.push(id); continue; } out.push({ ...ch }); } return { channels: out, missing }; }
function atomicJson(file, obj) { const tmp = file + '.tmp-' + process.pid; fs.writeFileSync(tmp, JSON.stringify(obj)); fs.renameSync(tmp, file); }

function createRawCollector(options = {}) {
  const dbPath = path.resolve(options.dbPath); const db = new DatabaseSync(dbPath); db.exec('PRAGMA busy_timeout = 20000'); db.exec('PRAGMA journal_mode = WAL'); db.exec('PRAGMA synchronous = NORMAL'); rawq.ensureRawFrameSchema(db);
  const maxBytes = Number(options.maxBytes) > 0 ? Number(options.maxBytes) : 0; const maxRows = Number(options.maxRows) > 0 ? Number(options.maxRows) : 0;
  const startConcurrency = Math.max(1, Math.min(32, Number(options.startConcurrency) > 0 ? Number(options.startConcurrency) : 8)); const onProgress = typeof options.onProgress === 'function' ? options.onProgress : null;
  const makeRecorder = typeof options.makeRecorder === 'function' ? options.makeRecorder : ((channel, opts) => new RoomRecorder(channel, opts)); const log = typeof options.log === 'function' ? options.log : (() => {}); const rooms = []; const startedAtMs = Date.now();
  function makeEntry(channel) {
    const entry = { roomId: Number(channel.room_id), uid: Number(channel.uid), uname: channel.uname || String(channel.room_id), recorder: null, startState: 'pending', startStartedAt: null, startReadyAt: null, startError: null, sink: { appended: 0, duplicate: 0, failed: 0, backpressure: 0, lastError: null } };
    const rawSink = (rec, frame) => { try { const result = rawq.appendRawFrame(db, Object.assign({}, frame, { maxBytes, maxRows })); entry.sink[result.status] = (entry.sink[result.status] || 0) + 1; return result; } catch (error) { entry.sink.failed += 1; if (error && error.code === 'RAW_QUEUE_BACKPRESSURE') entry.sink.backpressure += 1; entry.sink.lastError = String(error && error.message || error); throw error; } };
    const opts = { rawOnly: true, rawSink, log: (text) => log({ event: 'recorder_log', roomId: entry.roomId, text: String(text) }) }; if (options.recorderOptions && typeof options.recorderOptions === 'object') Object.assign(opts, options.recorderOptions); entry.recorder = makeRecorder(channel, opts);
    return entry;
  }
  for (const channel of options.channels || []) rooms.push(makeEntry(channel));
  function syncChannels(channels) {
    const want = new Map(); for (const c of channels || []) want.set(Number(c.uid), c);
    let added = 0, removed = 0;
    for (const e of rooms) { if (e.syncRemoved) continue; if (!want.has(e.uid)) { try { e.recorder.stop(); } catch (_) {} e.syncRemoved = true; e.startState = 'stopped'; removed += 1; } }
    const have = new Set(rooms.filter(e => !e.syncRemoved).map(e => e.uid));
    for (const [uid, c] of want) { if (have.has(uid)) continue; const e = makeEntry(c); rooms.push(e); e.startState = 'starting'; try { Promise.resolve(e.recorder.start()).then(() => { e.startState = 'ready'; e.startReadyAt = Date.now(); }, () => { e.startState = 'error'; }); } catch (_) { e.startState = 'error'; } added += 1; }
    return { added, removed, total: rooms.length, have: have.size, want: want.size };
  }
  let stopped = false; let startPromise = null; let nextIndex = 0; let active = 0; let startupStartedAt = null; let lastProgressAt = null; let finishedAt = null; let progressWrites = 0;
  function startupSummary(now = Date.now()) { const counts = { total: rooms.length, pending: 0, starting: 0, ready: 0, error: 0, stopped: 0 }; for (const r of rooms) counts[r.startState] += 1; const done = counts.pending === 0 && counts.starting === 0; return { ...counts, done, finished: done || stopped, concurrency: startConcurrency, active, startedAt: startupStartedAt, lastProgressAt, finishedAt, elapsedMs: startupStartedAt ? (finishedAt || now) - startupStartedAt : 0, lastProgressAgeMs: lastProgressAt ? Math.max(0, now - lastProgressAt) : null, stalledMs: !done && active > 0 && lastProgressAt ? Math.max(0, now - lastProgressAt) : 0, progressWrites, note: 'ready means RoomRecorder.start resolved (token+WS setup), not necessarily AUTH_REPLY; authenticated per room is separate' }; }
  function publishProgress() { progressWrites += 1; if (onProgress) { try { onProgress(startupSummary(Date.now())); } catch (_) {} } }
  function start() {
    if (startPromise) return startPromise; startupStartedAt = lastProgressAt = Date.now();
    startPromise = new Promise((resolve) => {
      let settled = false; const finish = () => { if (settled) return; settled = true; finishedAt = finishedAt || Date.now(); publishProgress(); resolve(status()); };
      const pump = () => {
        if (stopped) { if (active === 0) finish(); return; }
        while (active < startConcurrency && nextIndex < rooms.length && !stopped) {
          const entry = rooms[nextIndex++]; active += 1; entry.startState = 'starting'; entry.startStartedAt = Date.now(); lastProgressAt = Date.now(); publishProgress();
          let operation; try { operation = Promise.resolve(entry.recorder.start()); } catch (error) { operation = Promise.reject(error); }
          operation.then(() => { if (stopped) { entry.startState = 'stopped'; } else { entry.startState = 'ready'; entry.startReadyAt = Date.now(); } }, (error) => { entry.startState = 'error'; entry.startError = String(error && error.message || error); log({ event: 'start_error', roomId: entry.roomId, error: entry.startError }); }).then(() => { active -= 1; lastProgressAt = Date.now(); if (nextIndex >= rooms.length && active === 0) finishedAt = Date.now(); publishProgress(); pump(); });
        }
        if ((nextIndex >= rooms.length && active === 0) || (stopped && active === 0)) finish();
      };
      pump();
    });
    return startPromise;
  }
  function status() { const now = Date.now(); const s = startupSummary(now); return { type: 'raw-collector-status', pid: process.pid, stopped, dbPath, maxBytes, maxRows, rawOnly: true, startConcurrency, startup: s, rawUsage: stopped ? null : rawq.rawQueueUsage(db), rooms: rooms.map(e => ({ roomId: e.roomId, uid: e.uid, uname: e.uname, streamId: e.recorder && e.recorder.streamId, rawSeq: e.recorder && e.recorder.rawSeq, authenticated: !!(e.recorder && e.recorder.authenticated), sourceSeq: e.recorder && e.recorder.sourceSeq, msgCount: e.recorder && e.recorder.msgCount, startState: e.startState, startStartedAt: e.startStartedAt, startReadyAt: e.startReadyAt, startError: e.startError, sink: { ...e.sink } })) }; }
  function stop() { if (stopped) return; stopped = true; for (const entry of rooms) { try { entry.recorder.stop(); if (entry.startState === 'pending' || entry.startState === 'starting') entry.startState = 'stopped'; } catch (_) {} } try { db.close(); } catch (_) {} }
  return { start, status, stop, rooms, db, syncChannels, get startup() { return startupSummary(Date.now()); } };
}
async function main() {
  const args = parseArgs(process.argv.slice(2)); if (!args.db || !(args.config || args.rooms)) throw new Error('USAGE raw-collector-service.cjs --db PATH --config app/config.json --rooms id[,id...] [--max-bytes N] [--max-rows N] [--status-file FILE] [--start-concurrency N]');
  if (!args.rooms) throw new Error('RAW_COLLECTOR_ROOMS_REQUIRED (explicit low-peak first cut; no implicit all-room start)');
  const all = readChannels(args.config); const selected = selectChannels(all, args.rooms); if (selected.missing.length) throw new Error('RAW_COLLECTOR_UNKNOWN_ROOMS ' + selected.missing.join(',')); if (!selected.channels.length) throw new Error('RAW_COLLECTOR_NO_ROOMS');
  const statusFile = args['status-file'] ? path.resolve(args['status-file']) : null; let collector = null; let stopping = false; let finished = false; let statusTimer = null;
  const writeStatus = () => { if (!statusFile || !collector) return; try { atomicJson(statusFile, Object.assign({ updatedMs: Date.now() }, collector.status())); return true; } catch (_) { return false; } };
  const shutdown = () => { if (finished) return; finished = true; stopping = true; try { if (statusTimer) clearInterval(statusTimer); collector.stop(); } catch (_) {} writeStatus(); process.exit(0); };
  process.on('SIGTERM', shutdown); process.on('SIGINT', shutdown);
  try {
    collector = createRawCollector({ dbPath: args.db, channels: selected.channels, maxBytes: args['max-bytes'] || process.env.RAW_QUEUE_MAX_BYTES, maxRows: args['max-rows'], startConcurrency: Number(args['start-concurrency']) || Number(process.env.RAW_START_CONCURRENCY) || 8, log: (o) => process.stderr.write(JSON.stringify(o) + '\n'), onProgress: () => writeStatus() });
    // Progressive readiness: write pid/status immediately and on every room settle; never block all status until room83 token returns.
    writeStatus(); statusTimer = setInterval(writeStatus, 5000);   // 原 250ms 一次，每次 status() 都要把 raw_frame 全表 COUNT/SUM（45ms）=> 吃掉 collector 大半个 CPU；改 5 秒一次 if (statusTimer.unref) statusTimer.unref();
    // ===== 双进程逐房交接（控制通道 raw-handover.cjs）=====
    const hlog = (o) => process.stderr.write(JSON.stringify(o) + '\n');
    const _HO = args['handover-file'] ? require('./raw-handover.cjs').createHandover(args['handover-file']) : null;
    const _OWNER = String(args.owner || ('collector:' + process.pid));
    if (_HO && args['handover-owner']) {
      // 新 collector：等该房 authenticated 且 rawSeq>0（真在收帧）-> take(uid, OWNER) 宣告接管
      const _tNew = setInterval(() => { try { for (const e of collector.rooms) { if (e.startState !== 'ready') continue; const r = e.recorder; if (!r || !r.authenticated || !(r.rawSeq > 0)) continue; if (_HO.takenOf(e.uid)) continue; _HO.take(e.uid, _OWNER, args.epoch); hlog({ event: 'handover_taken', uid: e.uid, roomId: e.roomId, owner: _OWNER }); } } catch (err) { hlog({ event: 'handover_take_error', error: String(err && err.message || err) }); } }, 1000);
      if (_tNew.unref) _tNew.unref();
    }
    const _cfgSyncTimer = setInterval(() => { try { const cf = readChannels(args.config).filter(c => !c.recordingPaused); const res = collector.syncChannels(cf); hlog({ event: 'config_sync', added: res.added, removed: res.removed, total: res.total, have: res.have, want: res.want }); } catch (e) { try { hlog({ event: 'config_sync_error', error: String(e && e.message || e) }); } catch (_) {} } }, 30000);
    if (_cfgSyncTimer.unref) _cfgSyncTimer.unref();
    const started = await collector.start(); if (stopping) return; writeStatus(); process.stdout.write(JSON.stringify({ type: 'raw-collector-started', pid: process.pid, rooms: collector.rooms.length, startup: collector.startup, rawOnly: true, maxBytes: collector.status().maxBytes }) + '\n');
    if (_HO && args['accept-handover']) {
      // 旧 collector：每 2 秒看有没有房间被别的 owner 接管 -> 关掉那房 WS；全部交完 -> 退出
      const _tOld = setInterval(() => { try { let left = 0; for (const e of collector.rooms) { if (e.startState === 'stopped') continue; if (_HO.isTakenByOther(e.uid, _OWNER)) { try { e.recorder.stop(); } catch (_) {} e.startState = 'stopped'; hlog({ event: 'handover_released', uid: e.uid, roomId: e.roomId }); } else left += 1; } if (left === 0) { hlog({ event: 'handover_all_taken', owner: _OWNER }); clearInterval(_tOld); shutdown(); } } catch (err) { hlog({ event: 'handover_poll_error', error: String(err && err.message || err) }); } }, 2000);
      if (_tOld.unref) _tOld.unref();
      hlog({ event: 'handover_accept_enabled', owner: _OWNER, file: _HO.file });
    }

  } catch (error) { try { collector && collector.stop(); } catch (_) {} if (statusFile) { try { atomicJson(statusFile, { type: 'raw-collector-status', pid: process.pid, stopped: true, fatal: String(error && error.message || error), updatedMs: Date.now(), rooms: [] }); } catch (_) {} } throw error; }
}
if (require.main === module) main().catch(error => { process.stderr.write('RAW_COLLECTOR_FATAL: ' + String(error && error.stack || error) + '\n'); process.exitCode = 1; });
module.exports = { createRawCollector, readChannels, selectChannels, parseArgs };