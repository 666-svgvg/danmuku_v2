#!/usr/bin/env node
'use strict';
/*
 * Authoritative room liveness classification shared by same-process rolling reconnect
 * and cross-process main handoff.
 *
 * Source of truth: lastSnap.living, written ONLY from an HTTP live-status snapshot
 * (batchStatus / ws-confirm / complete startup batch), together with batchCheckedAt.
 *   living === true  -> online: a new connection must prove real flow with a post-auth
 *                       first business frame before it may take over.
 *   living === false -> offline: WebSocket open + auth success is enough; do NOT wait for
 *                       a first frame (offline rooms receive no business frames).
 *   anything else    -> unknown: keep the old connection and wait for the authoritative
 *                       snapshot; never blindly cut over.
 *
 * A fresh WS LIVE hint conflicting with living=false makes the state unknown until the
 * ws-confirm path writes the new authoritative snapshot. __forceLive likewise wins as a
 * conflict -> unknown. For true/false never trust channel.is_living caches here.
 */
const STATES = Object.freeze({ ONLINE: 'online', OFFLINE: 'offline', UNKNOWN: 'unknown' });
const WS_LIVE_FRESH_MS = 30000;

function normalizeLiveness(value) {
  if (value === true) return STATES.ONLINE;
  if (value === false) return STATES.OFFLINE;
  let v = value;
  if (v && typeof v === 'object') v = v.state !== undefined ? v.state : v.liveness;
  if (v === 'online' || v === 'live' || v === '1' || v === 1) return STATES.ONLINE;
  if (v === 'offline' || v === 'off' || v === '0' || v === 0) return STATES.OFFLINE;
  return STATES.UNKNOWN;
}

function classifyRoomLiveness(uid, deps = {}) {
  const u = Number(uid);
  let now = deps.now;
  if (typeof now === 'function') { try { now = now(); } catch (_) { now = Date.now(); } }
  if (!Number.isFinite(Number(now))) now = Date.now();
  if (!u) return Object.freeze({ state: STATES.UNKNOWN, reason: 'BAD_UID' });
  let snap = null;
  try { snap = deps.lastSnap && typeof deps.lastSnap.get === 'function' ? deps.lastSnap.get(u) : null; } catch (_) { snap = null; }
  if (!snap || typeof snap.living !== 'boolean') return Object.freeze({ state: STATES.UNKNOWN, reason: 'NO_AUTHORITATIVE_SNAPSHOT' });
  const checkedAt = Number(snap.batchCheckedAt) || 0;
  if (!checkedAt) return Object.freeze({ state: STATES.UNKNOWN, reason: 'NO_AUTHORITY_TIMESTAMP' });
  const maxAgeMs = Number(deps.maxAgeMs) > 0 ? Number(deps.maxAgeMs) : 0;
  if (maxAgeMs && now - checkedAt > maxAgeMs) return Object.freeze({ state: STATES.UNKNOWN, reason: 'STALE_SNAPSHOT', checkedAt, ageMs: now - checkedAt });
  if (snap.living === true) return Object.freeze({ state: STATES.ONLINE, reason: 'IS_LIVING_1', checkedAt });
  if (snap.__forceLive) return Object.freeze({ state: STATES.UNKNOWN, reason: 'FORCE_LIVE_CONFLICT', checkedAt });
  let hint = null;
  try { hint = deps.wsStatusHint && typeof deps.wsStatusHint.get === 'function' ? deps.wsStatusHint.get(u) : null; } catch (_) { hint = null; }
  if (hint && hint.value === 1 && Number(hint.at) && now - Number(hint.at) < WS_LIVE_FRESH_MS) {
    return Object.freeze({ state: STATES.UNKNOWN, reason: 'WS_LIVE_FRESH_UNCONFIRMED', checkedAt });
  }
  return Object.freeze({ state: STATES.OFFLINE, reason: 'IS_LIVING_0', checkedAt });
}

module.exports = { STATES, WS_LIVE_FRESH_MS, normalizeLiveness, classifyRoomLiveness };
