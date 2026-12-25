#!/usr/bin/env node
'use strict';
/* Shared whitelist for events that the legacy recorder used to hand to parsed/business callbacks.
 * Control-only commands (auth, heartbeat, online rank, LIVE hints, LOG_IN_NOTICE) are not in this set.
 * rawOnly collectors never inspect these; raw-consuming parser adapters use the same policy. */
const BUSINESS_COMMANDS = Object.freeze(new Set([
  'DANMU_MSG', 'INTERACT_WORD', 'INTERACT_WORD_V2', 'SEND_GIFT', 'SEND_GIFT_V2', 'GUARD_BUY',
  'USER_TOAST_MSG_V2', 'USER_TOAST_MSG', 'SUPER_CHAT_MESSAGE', 'COMBO_SEND', 'LIKE_INFO_V3_CLICK',
  'WARNING', 'CUT_OFF', 'ROOM_LOCK',
  'POPULARITY_RED_POCKET_NEW', 'POPULARITY_RED_POCKET_V2_NEW',
  'POPULARITY_RED_POCKET_START', 'POPULARITY_RED_POCKET_V2_START',
  'POPULARITY_RED_POCKET_WINNER_LIST', 'POPULARITY_RED_POCKET_V2_WINNER_LIST',
]));
module.exports = { BUSINESS_COMMANDS };