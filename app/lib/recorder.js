// lib/recorder.js — 单房间录制器（登录提示不触发重连）
const WebSocket = require('ws');
const { encode, extractMessages, OP_AUTH, OP_HEARTBEAT, OP_AUTH_REPLY } = require('./proto');
const { parseMessage } = require('./parser');
const bili = require('./bili');

const HEARTBEAT_MS = 30000;

function g2(o, k) { return o && o[k]; }

class RoomRecorder {
  constructor(channel, opts = {}) {
    this.channel = channel;          // { uid, room_id, uname, sessdata? }
    this.onEvent = opts.onEvent || (() => {});
    this.onRedPacket = opts.onRedPacket || null;   // 【2026-12-12】红包事件(type=7)专用回调
    this.onOnline = opts.onOnline || null;   // (rec, onlineCount, watched) => void
    this.onLiveSignal = opts.onLiveSignal || null;   // [2026-12-17] WS LIVE/PREPARING 信号（HTTP 轮询 revision 保护用）
    this.log = opts.log || (() => {});

    this.ws = null;
    this.hbTimer = null;
    this.retry = 0;
    this.stopped = false;
    this.connStart = 0;
    this.lastMsgMs = 0;
    this.msgCount = 0;
    this.connecting = false;
    this.hostIdx = 0;
    this.initDelay = opts.initDelay || 0;   // 首次连接前随机延迟
  }

  get uid() { return this.channel.uid; }
  get roomId() { return this.channel.room_id; }

  // [2026-12-16] 交接用：WS 是否真的连上（rec.start() 是异步的，调用返回 ≠ 连上）
  isOpen() { return !!(this.ws && this.ws.readyState === WebSocket.OPEN); }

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

    // 清掉旧连接
    this.cleanup();

    try {
      const tok = await bili.getDanmuToken(this.roomId, this.channel.sessdata);
      if (this.stopped) { this.connecting = false; return; }
      const hosts = tok.hosts && tok.hosts.length ? tok.hosts : [{ host: tok.host }];
      const host = hosts[this.hostIdx % hosts.length].host;
      this.hostIdx++;

      const url = `wss://${host}/sub`;
      this.ws = new WebSocket(url, {
        headers: { 'User-Agent': bili.UA, Origin: 'https://live.bilibili.com' },
        handshakeTimeout: 12000
      });

      this.connStart = Date.now();

      this.ws.on('open', () => {
        // platform 用 'web'：'danmuji' 实测 180s 后静默失活
        // 登录态下 uid 用账号 uid，可避免 LOG_IN_NOTICE
        const authBody = {
          uid: tok.loggedInUid || 0,
          roomid: this.roomId,
          protover: 3, platform: 'web', type: 2,
          key: tok.token, buvid: tok.buvid3
        };
        this.ws.send(encode(OP_AUTH, JSON.stringify(authBody), 1));

        this.hbTimer = setInterval(() => {
          if (this.ws && this.ws.readyState === WebSocket.OPEN) {
            this.ws.send(encode(OP_HEARTBEAT, '[object Object]', 1));
          }
        }, HEARTBEAT_MS);

        this.retry = 0;
        this.connecting = false;
      });

      this.ws.on('message', (buf) => {
        this.lastMsgMs = Date.now();
        let msgs;
        try { msgs = extractMessages(Buffer.from(buf)); }
        catch (e) { return; }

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

          // [2026-12-17] WS 开下播信号 → 给 HTTP 状态轮询做新鲜度校验（revision）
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

          if (j.cmd === 'DANMU_MSG' || j.cmd === 'INTERACT_WORD' || j.cmd === 'INTERACT_WORD_V2'
              || j.cmd === 'SEND_GIFT' || j.cmd === 'SEND_GIFT_V2' || j.cmd === 'GUARD_BUY'
              || j.cmd === 'USER_TOAST_MSG_V2' || j.cmd === 'USER_TOAST_MSG'
              || j.cmd === 'SUPER_CHAT_MESSAGE' || j.cmd === 'COMBO_SEND'
              || j.cmd === 'LIKE_INFO_V3_CLICK'
              // 【2026-12-12】红包 6 命令：原来只落 unknown-cmd.jsonl，现在走解析入库
              || j.cmd === 'POPULARITY_RED_POCKET_NEW' || j.cmd === 'POPULARITY_RED_POCKET_V2_NEW'
              || j.cmd === 'POPULARITY_RED_POCKET_START' || j.cmd === 'POPULARITY_RED_POCKET_V2_START'
              || j.cmd === 'POPULARITY_RED_POCKET_WINNER_LIST' || j.cmd === 'POPULARITY_RED_POCKET_V2_WINNER_LIST') {
            this.msgCount++;
            // 【2026-12-13 探针】亲密度红包查证：它是 B站 官方活动红包还是主播发的？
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
            // 【2026-12-12】红包事件(type=7)不进弹幕管线，走独立回调直接入库
            if (ev.type === 7) {
              if (this.onRedPacket) { try { this.onRedPacket(this, ev); } catch (e) { this.log('红包入库失败: ' + e.message); } }
            } else {
              this.onEvent(this, ev);
            }
          }
        }
      });

      this.ws.on('close', (code) => {
        this.cleanup();
        this.connecting = false;
        if (this.stopped) return;
        const delay = Math.min(30000, 1500 * Math.pow(2, Math.min(this.retry, 4)));
        this.retry++;
        setTimeout(() => this.start(), delay);
      });

      this.ws.on('error', (e) => {
        this.log(`[${this.channel.uname}] WS错误: ${e.message}`);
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
        const st = bili.circuitState ? bili.circuitState() : { remainMs: 60000 };
        const wait = Math.max(30000, st.remainMs + 2000 + Math.random() * 5000);
        setTimeout(() => this.start(), wait);
        return;
      }

      const delay = Math.min(60000, 3000 * Math.pow(2, Math.min(this.retry, 4)));
      this.retry++;
      setTimeout(() => this.start(), delay);
    }
  }

  cleanup() {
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

    // 熔断期间不主动重连，避免火上浇油
    if (bili.circuitState) {
      const st = bili.circuitState();
      if (st.open) {
        if (!this._quietHealth) {
          this.log(`[${this.channel.uname}] 熔断中，跳过健康检查重连`);
          this._quietHealth = true;
        }
        return;
      }
      this._quietHealth = false;
    }

    if (this.lastMsgMs && Date.now() - this.lastMsgMs > 180000) {
      this.log(`[${this.channel.uname}] 3分钟无消息，主动重连`);
      this.start();
    }
  }
}

module.exports = RoomRecorder;