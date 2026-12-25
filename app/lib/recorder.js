// lib/recorder.js — 单房间录制器（登录提示不触发重连）
const WebSocket = require('ws');
const { encode, decode, extractMessages, OP_AUTH, OP_HEARTBEAT, OP_AUTH_REPLY } = require('./proto');
// [raw-split] Parser is loaded lazily so rawOnly collector processes never load/execute the legacy business parser.
let _legacyParseMessage = null;
function parseMessage(j, tsMs) { if (!_legacyParseMessage) _legacyParseMessage = require('./parser').parseMessage; return _legacyParseMessage(j, tsMs); }
const bili = require('./bili');
const { BUSINESS_COMMANDS } = require('./recorder-business-policy.cjs');
const { wsProxyAgentForUrl } = require('./ws-proxy.cjs');

const HEARTBEAT_MS = 30000;
const AUTH_TIMEOUT_MS = 15000;
// healthCheck 沉默强拉退避：3 分钟无消息才试一次，之后指数退避（3m→6m→…→30m 封顶）+ 随机抖动。
// 熔断打开或已有 -352 失败计数（circuit.failCount>0）时不重连，避免 83 间一起强拉把 -352 放大。
const HEALTH_SILENCE_MS = 180000;
const HEALTH_BACKOFF_BASE_MS = 180000;
const HEALTH_BACKOFF_MAX_MS = 1800000;

function g2(o, k) { return o && o[k]; }

// 认证拒绝的根因（code/message）只存在于 AUTH_REPLY 帧里；extractMessages 的
// 回调只给 ok 布尔（不改 proto 的旧契约）。这里只在「已判定 rejected」之后做只读解析，
// 给可选注入的 onAuthRejected(code, message) 用，失败返回 null，绝不影响原有认证结论。
function readAuthReply(raw) {
  try {
    for (const f of decode(raw)) {
      if (f.op !== OP_AUTH_REPLY) continue;
      try { return JSON.parse(f.body.toString('utf8')); } catch (_) { return null; }
    }
  } catch (_) {}
  return null;
}

class RoomRecorder {
  constructor(channel, opts = {}) {
    this.channel = channel;          // { uid, room_id, uname, sessdata? }
    this.onEvent = opts.onEvent || (() => {});
    this.onRedPacket = opts.onRedPacket || null;   // 红包事件(type=7)专用回调
    this.onOnline = opts.onOnline || null;   // (rec, onlineCount, watched) => void
    this.onLiveSignal = opts.onLiveSignal || null;   // WS LIVE/PREPARING 信号（HTTP 轮询 revision 保护用）
    this.onStream = opts.onStream || null;   // (rec, stream_id) => void
    this.onCollected = opts.onCollected || null;   // (rec, event) => void; return false blocks business callbacks
    // Optional raw binary message sink, DEFAULT OFF (null).
    // Called synchronously for every WS message payload, before authentication/decompression/business
    // parsing. Return value false or a thrown error means the raw frame was not durably accepted:
    // the socket is closed and this recorder retries instead of continuing with unqueued data.
    // Args: (rec, { stream_id, source_seq, room_id, uid, received_ms, bytes: Buffer }). raw source_seq
    // is per-WS-connection and independent of ev.source_seq (which still counts parsed whitelist events).
    this.rawSink = typeof opts.rawSink === 'function' ? opts.rawSink : null;
    // [raw-split] rawOnly=true makes this recorder a transport: rawSink + AUTH_REPLY parsing only.
    // It never calls extractMessages (no zlib/JSON business expansion), parseMessage, onCollected,
    // onEvent, onRedPacket, onOnline or onLiveSignal. Default false preserves the legacy path.
    this.rawOnly = opts.rawOnly === true;
    if (this.rawOnly && !this.rawSink) throw new Error('RAW_ONLY_REQUIRES_RAWSINK');
    this.rawSeq = 0;
    this.log = opts.log || (() => {});

    // 正式依赖注入接缝（全部可选；不传时逐字保持原行为）：
    //   getDanmuToken(roomId, sessdata) -> { token, host, hosts, buvid3, loggedInUid? }
    //   createWebSocket(url, wsOptions) -> ws 兼容对象；或 WebSocketImpl 类
    //   onAuthRejected(code, message)   -> AUTH_REPLY code !== 0 时（terminate 之前）调用
    //   onDisconnected(code, wasAuthenticated) -> 非主动 stop 的对端 close 时调用
    //   circuitState() -> { open, remainMs }；默认沿用 bili.circuitState
 // userAgent / origin 默认即原来的 bili.UA / 
    this.getDanmuToken = typeof opts.getDanmuToken === 'function'
      ? opts.getDanmuToken
      : ((roomId, sessdata) => bili.getDanmuToken(roomId, sessdata));
    this.WebSocketImpl = opts.WebSocketImpl || WebSocket;
    this.createWebSocket = typeof opts.createWebSocket === 'function'
      ? opts.createWebSocket
      : ((url, wsOptions) => new this.WebSocketImpl(url, wsOptions));
    this.wsOpenState = Number.isInteger(this.WebSocketImpl && this.WebSocketImpl.OPEN) ? this.WebSocketImpl.OPEN : WebSocket.OPEN;
    this.onAuthRejected = typeof opts.onAuthRejected === 'function' ? opts.onAuthRejected : null;
    this.onDisconnected = typeof opts.onDisconnected === 'function' ? opts.onDisconnected : null;
    this.getCircuitState = typeof opts.circuitState === 'function'
      ? opts.circuitState
      : (typeof opts.getCircuitState === 'function' ? opts.getCircuitState : (() => (bili.circuitState ? bili.circuitState() : null)));
    // 健康检查的权威在播判据（'online' | 'offline' | 'unknown' 或 { state }）；不传时保持旧行为。
    // 只有已确认在播的房间才会因「3 分钟无消息」被强制重连；离线/未知房不会被反复撬。
    this.roomLiveness = typeof opts.roomLiveness === 'function' ? opts.roomLiveness : null;
    // 非破坏式健康重连接口：由调用方先建候选，成功后才切换；不传时保持旧行为。
    this.onHealthReconnect = typeof opts.onHealthReconnect === 'function' ? opts.onHealthReconnect : null;
    this.healthSilenceMs = Number(opts.healthSilenceMs) > 0 ? Number(opts.healthSilenceMs) : HEALTH_SILENCE_MS;
    this.healthBackoffBaseMs = Number(opts.healthBackoffBaseMs) > 0 ? Number(opts.healthBackoffBaseMs) : HEALTH_BACKOFF_BASE_MS;
    this.healthBackoffMaxMs = Number(opts.healthBackoffMaxMs) > 0 ? Number(opts.healthBackoffMaxMs) : HEALTH_BACKOFF_MAX_MS;
    this.healthReconnect = { attempts: 0, nextAt: 0 };
    this.userAgent = opts.userAgent || bili.UA;
    this.origin = opts.origin || 'https://live.bilibili.com';

    this.ws = null;
    this.authenticated = false;
    this.hbTimer = null;
    this.authTimer = null;
    this.retry = 0;
    this.stopped = false;
    this.connStart = 0;
    this.connSeq = 0;
    this.streamId = null;
    this.sourceSeq = 0;
    this.lastMsgMs = 0;
    this.msgCount = 0;
    this.connecting = false;
    this.hostIdx = 0;
    this.initDelay = opts.initDelay || 0;   // 首次连接前随机延迟
  }

  get uid() { return this.channel.uid; }
  get roomId() { return this.channel.room_id; }

  // 交接用：WS 是否真的连上（rec.start() 是异步的，调用返回 ≠ 连上）
  isOpen() { return !!(this.ws && this.ws.readyState === this.wsOpenState); }
  isAuthenticated() { return this.authenticated && this.isOpen(); }

  async start() {
    if (this.stopped || this.connecting) return;
    this.connecting = true;

    // 首次连接前抖动（避免多房间同时打 getDanmuInfo）
    if (this.initDelay > 0) {
      const d = this.initDelay;
      this.initDelay = 0;
      await new Promise(r => setTimeout(r, d));
      if (this.stopped) { this.connecting = false; return; }
    }

    try {
      const tok = await this.getDanmuToken(this.roomId, this.channel.sessdata);
      if (this.stopped) { this.connecting = false; return; }
      // token 全局限速串行，先拿到token再关旧socket；
      // 否则几十个静默房同时 healthCheck 会先清掉旧连接、再排队几分钟换不到token，
      // 造成实际连接数骤降、入库停写。token失败时旧连接继续保留。
      this.cleanup();
      const hosts = tok.hosts && tok.hosts.length ? tok.hosts : [{ host: tok.host }];
      const host = hosts[this.hostIdx % hosts.length].host;
      this.hostIdx++;

      const url = `wss://${host}/sub`;
      const wsOptions = {
        headers: { 'User-Agent': this.userAgent, Origin: this.origin },
        handshakeTimeout: 12000
      };
      // ws ignores the process proxy environment by itself. Attach the same
      // HTTPS_PROXY/NO_PROXY-aware agent used for Bilibili token requests so
      // WebSocket handshakes also leave through the phone exit when configured.
      // With no proxy env this is null and behavior is unchanged.
      const proxyAgent = wsProxyAgentForUrl(url);
      if (proxyAgent) wsOptions.agent = proxyAgent;
      this.ws = this.createWebSocket(url, wsOptions);

      this.connStart = Date.now();
      this.connSeq++;
      this.streamId = "live:" + this.roomId + ":" + this.connStart + ":" + this.connSeq;
      this.sourceSeq = 0;
      this.rawSeq = 0;
      if (this.onStream) {
        try { this.onStream(this, this.streamId); } catch (e) {
          this.log(`[${this.channel.uname}] stream 注册失败: ${e.message}`);
          this.cleanup();
          this.connecting = false;
          if (!this.stopped) {
            this.retry++;
            const delay = Math.min(60000, 3000 * Math.pow(2, Math.min(this.retry, 4)));
            setTimeout(() => this.start(), delay);
          }
          return;
        }
      }

      const trace = String(this.uid) === process.env.RECORDER_TRACE_UID;
      const seen = new Set();
      const note = (stage, value = '') => {
        if (!trace || seen.has(stage)) return;
        seen.add(stage);
        this.log(`[录制诊断] uid=${this.uid} ${stage}${value === '' ? '' : '=' + value}`);
      };

      this.ws.on('open', () => {
        note('ws_open');
        // platform 用 'web'：'danmuji' 试过 180s 后静默失活
        // 登录态下 uid 用账号 uid，可避免 LOG_IN_NOTICE
        const authBody = {
          uid: tok.loggedInUid || 0,
          roomid: this.roomId,
          protover: 3, platform: 'web', type: 2,
          key: tok.token, buvid: tok.buvid3
        };
        this.ws.send(encode(OP_AUTH, JSON.stringify(authBody), 1));
        if (this.authTimer) clearTimeout(this.authTimer);
        this.authTimer = setTimeout(() => {
          if (this.ws === socket && !this.authenticated) {
            this.log(`[${this.channel.uname}] WS 认证超时，断开并退避重连`);
            socket.terminate();
          }
        }, AUTH_TIMEOUT_MS);

        this.hbTimer = setInterval(() => {
          if (this.ws && this.ws.readyState === this.wsOpenState) {
            this.ws.send(encode(OP_HEARTBEAT, '[object Object]', 1));
          }
        }, HEARTBEAT_MS);

        this.connecting = false;
      });

      const socket = this.ws;
      socket.on('message', (buf) => {
        if (this.ws !== socket || socket.readyState !== this.wsOpenState) return;
        // Default-off raw hook. Persist the bytes exactly as delivered,
        // before extractMessages/parseMessage or any business callback can observe this frame.
        if (this.rawSink) {
          const rawBytes = Buffer.from(buf);
          const candidateRawSeq = this.rawSeq + 1;
          try {
            const accepted = this.rawSink(this, {
              stream_id: this.streamId, source_seq: candidateRawSeq, room_id: String(this.roomId), uid: String(this.uid),
              received_ms: Date.now(), bytes: rawBytes,
            });
            if (accepted && typeof accepted.then === 'function') throw new Error('rawSink must be synchronous');
            if (accepted === false) throw new Error('rawSink rejected the frame');
          } catch (e) {
            this.log(`[${this.channel.uname}] rawSink 写入失败: ${e.message}`);
            this.cleanup();
            this.connecting = false;
            if (!this.stopped) {
              this.retry++;
              const delay = Math.min(60000, 3000 * Math.pow(2, Math.min(this.retry, 4)));
              setTimeout(() => this.start(), delay);
            }
            return;
          }
          this.rawSeq = candidateRawSeq;
          if (this.rawOnly) {
            this.lastMsgMs = Date.now();
            if (this.healthReconnect) { this.healthReconnect.attempts = 0; this.healthReconnect.nextAt = 0; }
            this._handleRawOnlyFrame(rawBytes, socket);
            return;
          }
        }
        this.lastMsgMs = Date.now();
        // [诊断] 仅观察：在候选认证状态机之前只读扫描首个 AUTH_REPLY 的 code，绝不改变认证结果。
        if (trace && !seen.has('auth_reply')) {
          try {
            const raw = Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
            for (let offset = 0; offset + 16 <= raw.length;) {
              const length = raw.readUInt32BE(offset);
              const header = raw.readUInt16BE(offset + 4);
              if (header < 16 || length < header || offset + length > raw.length) break;
              if (raw.readUInt32BE(offset + 8) === OP_AUTH_REPLY) {
                let code = 'unreadable';
                try {
                  const reply = JSON.parse(raw.subarray(offset + header, offset + length));
                  if (Number.isInteger(reply.code)) code = reply.code;
                } catch {}
                note('auth_reply', code);
                break;
              }
              offset += length;
            }
          } catch {}
        }
        let msgs, rejected = false;
        try { msgs = extractMessages(Buffer.from(buf), ok => {
          this.authenticated = ok;
          if (!ok) rejected = true;
        }, this.authenticated); }
        catch (e) { return; }
        if (rejected) {
          this.authenticated = false;
          this.log(`[${this.channel.uname}] WS 认证未通过，断开并退避重连`);
          if (this.onAuthRejected) {
            try {
              const reply = readAuthReply(Buffer.isBuffer(buf) ? buf : Buffer.from(buf));
              this.onAuthRejected(reply && Number.isInteger(reply.code) ? reply.code : null, (reply && reply.message) || null);
            } catch (e) { this.log(`[${this.channel.uname}] onAuthRejected 回调失败: ${e.message}`); }
          }
          if (this.authTimer) { clearTimeout(this.authTimer); this.authTimer = null; }
          socket.terminate();
          return;
        }
        if (this.authenticated) {
          this.retry = 0;
          if (this.authTimer) { clearTimeout(this.authTimer); this.authTimer = null; }
        }
        // 只有解出业务消息才证明链路真正恢复：清空沉默重连的指数退避账本。
        // AUTH_REPLY 不算（重连后只回认证、继续静默时仍要按退避递减重试，不能每 3 分钟重置）。
        if (this.healthReconnect && msgs.length > 0) {
          this.healthReconnect.attempts = 0;
          this.healthReconnect.nextAt = 0;
        }
        if (!this.authenticated) return;

        for (const j of msgs) {
          // 登录提示不等于断线；保留当前连接，尊重平台返回的身份字段。
          if (j.cmd === 'LOG_IN_NOTICE') continue;

          // 实时同接数据（关键：online 字段是人气值，这两个才是真实人数）
          if (j.cmd === 'ONLINE_RANK_COUNT') {
            // online_count: 当前在线观看人数（同接）
            const oc = Number(g2(j.data || {}, 'online_count')) || 0;
            if (oc > 0) this.onOnline && this.onOnline(this, oc, null);
            continue;
          }
          if (j.cmd === 'WATCHED_CHANGE') {
            // num: 累计看过人数
            const w = Number(g2(j.data || {}, 'num')) || 0;
            if (w > 0) this.onOnline && this.onOnline(this, null, w);
            continue;
          }

          // WS 开下播信号 → 给 HTTP 状态轮询做新鲜度校验（revision）
          if (j.cmd === 'LIVE' || j.cmd === 'PREPARING') {
            if (this.onLiveSignal) { try { this.onLiveSignal(this, j.cmd, j.data); } catch (e) {} }
            continue;
          }

          // 临时调试：记录所有礼物类命令
          if (process.env.DEBUG_GIFT && /GIFT|BLIND|BOX/.test(j.cmd || '')) {
            try {
              require('fs').appendFileSync(
                require('path').join(__dirname, '..', 'appdata', 'gifts.log'),
                JSON.stringify({ cmd: j.cmd, data: j.data }).slice(0, 2000) + '\n'
              );
            } catch (e) {}
          }

          if (BUSINESS_COMMANDS.has(j.cmd)) {
            this.msgCount++;
            // 亲密度红包查证：它是 B站 官方活动红包还是主播发的？
            //   这类红包 gift_id=0、gift_pic 空，我们一直按「不花钱、不产生流水」跳过入库，
            //   但从没留过原始报文，所以不知道发送人是谁。
            //   探针只在遇到「亲密度」字样时落盘，不影响正常流程；查到一次就可以撤掉。
            try {
              const _raw = JSON.stringify(j);
              if (_raw.indexOf('亲密度') >= 0) {
                const _p = require('path').join(__dirname, '..', 'appdata', 'intimacy-probe.jsonl');
                require('fs').appendFileSync(_p, JSON.stringify({ ts: new Date().toISOString(), cmd: j.cmd, data: j.data }) + String.fromCharCode(10));
              }
            } catch (e) { /* 探针失败不影响主流程 */ }
            const ev = parseMessage(j, Date.now());
            if (!ev) continue;
            note('first_parsed_type', Number(ev.type) || 0);
            ev.stream_id = this.streamId;
            const candidateSeq = this.sourceSeq + 1;
            ev.source_seq = candidateSeq;
            if (this.onCollected) {
              let accepted = false;
              try { accepted = this.onCollected(this, ev) !== false; }
              catch (e) {
                this.log(`[${this.channel.uname}] inbox 写入失败: ${e.message}`);
                this.cleanup();
                this.connecting = false;
                if (!this.stopped) {
                  this.retry++;
                  const delay = Math.min(60000, 3000 * Math.pow(2, Math.min(this.retry, 4)));
                  setTimeout(() => this.start(), delay);
                }
                return;
              }
              if (!accepted) {
                this.cleanup();
                this.connecting = false;
                if (!this.stopped) {
                  this.retry++;
                  const delay = Math.min(60000, 3000 * Math.pow(2, Math.min(this.retry, 4)));
                  setTimeout(() => this.start(), delay);
                }
                return;
              }
            }
            this.sourceSeq = candidateSeq;
            // 红包事件(type=7)不进弹幕管线，走独立回调直接入库
            if (ev.type === 7) {
              if (this.onRedPacket) { try { this.onRedPacket(this, ev); } catch (e) { this.log('红包入库失败: ' + e.message); } }
            } else {
              this.onEvent(this, ev);
            }
          }
        }
      });

      this.ws.on('close', (code, reason) => {
        const wasAuthenticated = this.authenticated;
        const _closeAt = Date.now();
        if (!this.stopped) { try { const _rs = reason && typeof reason.toString === 'function' ? reason.toString('utf8').slice(0,200) : String(reason || ''); this.log(`[${this.channel.uname}] WS关闭 code=${code} reason=${JSON.stringify(_rs)} authenticated=${wasAuthenticated} lastMsgAge=${this.lastMsgMs ? Math.round((_closeAt-this.lastMsgMs)/1000) : 'never'}s`); } catch (_) {} }
        this.cleanup();
        this.connecting = false;
        if (this.stopped) return;
        if (this.onDisconnected) {
          try { this.onDisconnected(code, wasAuthenticated); } catch (e) { this.log(`[${this.channel.uname}] onDisconnected 回调失败: ${e.message}`); }
        }
        const delay = Math.min(30000, 1500 * Math.pow(2, Math.min(this.retry, 4)));
        this.retry++;
        setTimeout(() => this.start(), delay);
      });

      this.ws.on('error', (e) => {
        this.log(`[${this.channel.uname}] WS错误: ${e.message}${e && e.code ? ' code=' + e.code : ''}`);
      });

    } catch (e) {
      this.connecting = false;

      // 熔断中：不打印每个房间的失败（避免日志刷屏），安静等待
      if (e.circuitOpen) {
        if (!this._quietCircuit) {
          this.log(`[${this.channel.uname}] 熔断中，${Math.ceil(e.remainMs / 1000)} 秒后重试`);
          this._quietCircuit = true;
        }
        if (this.stopped) return;
        // 在熔断结束前 1 秒重试，让全局闸门统一放行
        const wait = Math.max(5000, e.remainMs + 1000 + Math.random() * 3000);
        setTimeout(() => { this._quietCircuit = false; this.start(); }, wait);
        return;
      }

      this.log(`[${this.channel.uname}] 启动失败: ${e.message}`);
      if (this.stopped) return;

      // -352：遵循全局熔断，不自行重试
      if (/-352/.test(e.message)) {
        const st = this.getCircuitState() || { remainMs: 60000 };
        const wait = Math.max(30000, st.remainMs + 2000 + Math.random() * 5000);
        setTimeout(() => this.start(), wait);
        return;
      }

      const delay = Math.min(60000, 3000 * Math.pow(2, Math.min(this.retry, 4)));
      this.retry++;
      setTimeout(() => this.start(), delay);
    }
  }

  // rawOnly transport control path: only inspect outer AUTH_REPLY opcodes. Business OP_MESSAGE bytes are
  // deliberately left opaque (even malformed/compressed/unrecognised ones), after rawSink returned success.
  _handleRawOnlyFrame(rawBytes, socket) {
    let frames = [];
    try { frames = decode(rawBytes); } catch (_) { return; }
    for (const f of frames) {
      if (f.op !== OP_AUTH_REPLY) continue;
      let reply = null;
      try { reply = JSON.parse(f.body.toString('utf8')); } catch (_) {}
      if (reply && reply.code === 0) {
        this.authenticated = true; this.retry = 0;
        if (this.authTimer) { clearTimeout(this.authTimer); this.authTimer = null; }
        return;
      }
      this.authenticated = false;
      this.log(`[${this.channel.uname}] WS 认证未通过，断开并退避重连`);
      if (this.onAuthRejected) {
        try { this.onAuthRejected(reply && Number.isInteger(reply.code) ? reply.code : null, (reply && reply.message) || null); } catch (e) { this.log(`[${this.channel.uname}] onAuthRejected 回调失败: ${e.message}`); }
      }
      if (this.authTimer) { clearTimeout(this.authTimer); this.authTimer = null; }
      socket.terminate();
      return;
    }
  }

  cleanup() {
    this.authenticated = false;
    if (this.authTimer) { clearTimeout(this.authTimer); this.authTimer = null; }
    if (this.hbTimer) { clearInterval(this.hbTimer); this.hbTimer = null; }
    if (this.ws) {
      try { this.ws.removeAllListeners(); this.ws.terminate(); } catch {}
      this.ws = null;
    }
  }

  stop() {
    this.stopped = true;
    this.cleanup();
  }

  // 超过 3 分钟无消息则主动重连
  healthCheck() {
    if (!this.ws || this.stopped) return;
    const now = Date.now();
    // 只有「权威状态=在播」的房才适用“无消息强拉”。离线房本来就没帧；未知房不盲目撬。
    if (this.roomLiveness) {
      let lv = null;
      try { lv = this.roomLiveness(this); } catch (_) { lv = null; }
      if (lv && typeof lv === 'object') lv = lv.state !== undefined ? lv.state : lv.liveness;
      const online = lv === true || lv === 'online' || lv === 'live' || lv === 1 || lv === '1';
      if (!online) return;
    }

    // 熔断打开，或已有未恢复的 -352 失败计数（pressure，尚未到熔断阈值）时都不重连，避免火上浇油。
    const circuit = this.getCircuitState && this.getCircuitState();
    if (circuit) {
      const open = circuit.open === true;
      const pressured = Number(circuit.failCount) > 0;
      if (open || pressured) {
        if (!this._quietHealth) {
          this.log(`[${this.channel.uname}] ${open ? '熔断中' : '-352 压力中'}，跳过健康检查重连`);
          this._quietHealth = true;
        }
        return;
      }
      this._quietHealth = false;
    }

    if (!this.lastMsgMs || now - this.lastMsgMs <= this.healthSilenceMs) return;
    const hr = this.healthReconnect;
    if (hr.nextAt && now < hr.nextAt) return;   // 指数退避 + 抖动窗口未到：绝不再每分钟敲一次
    const exp = Math.min(hr.attempts, 10);
    const backoff = Math.min(this.healthBackoffMaxMs, this.healthBackoffBaseMs * Math.pow(2, exp));
    const jitter = Math.floor(Math.random() * Math.max(1, Math.round(backoff * 0.25)));
    hr.nextAt = now + backoff + jitter;
    hr.attempts += 1;
    this.log(`[${this.channel.uname}] ${Math.round((now - this.lastMsgMs) / 1000)}秒无消息，尝试候选重连（第${hr.attempts}次，下次退避${Math.round((backoff + jitter) / 1000)}s）`);
    if (this.onHealthReconnect) { try { this.onHealthReconnect(this); } catch (e) { this.log(`[${this.channel.uname}] 健康重连请求失败: ${e.message}`); } return; }
    this.start();
  }
}

module.exports = RoomRecorder;
