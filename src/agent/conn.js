'use strict';
// Single persistent WebSocket to the hub with fast auto-reconnect.
const EventEmitter = require('events');
const WebSocket = require('ws');
const { wsUrl } = require('../shared/protocol');

class Conn extends EventEmitter {
  constructor({ hub, token, user, machine }) {
    super();
    this.url = wsUrl(hub, { token, role: 'agent', user, machine });
    this.ws = null;
    this.connected = false; // socket open
    this.welcomed = false; // received welcome
    this.closed = false;
    this.backoff = 300;
    this.reqSeq = 0;
    this.pingTimer = null;
    this.reconnectTimer = null;
    this.lastError = null;
    this.badToken = false;
    this.lastRx = 0;
  }

  start() {
    this._connect();
    return this;
  }

  nextReqId() {
    return 'r' + Date.now().toString(36) + '-' + (++this.reqSeq);
  }

  _connect() {
    if (this.closed) return;
    let ws;
    try {
      ws = new WebSocket(this.url, { perMessageDeflate: false, handshakeTimeout: 5000 });
    } catch (e) {
      this.lastError = e.message;
      return this._scheduleReconnect();
    }
    this.ws = ws;
    ws.on('open', () => {
      this.connected = true;
      this.backoff = 300;
      this.lastError = null;
      this.badToken = false;
      try { ws._socket && ws._socket.setNoDelay(true); } catch (_) {}
      clearInterval(this.pingTimer);
      // The hub answers every ping, so silence means the link is dead even if the socket still
      // looks open (sleeping laptop, dropped tunnel, NAT timeout): kill it and reconnect.
      const pingMs = Number(process.env.KOPA_PING_MS) || 7000;
      const deadMs = Number(process.env.KOPA_DEAD_MS) || 20000;
      this.lastRx = Date.now();
      this.pingTimer = setInterval(() => {
        if (Date.now() - this.lastRx > deadMs) {
          this.lastError = 'no answer from hub';
          try { ws.terminate(); } catch (_) {}
          return;
        }
        this.send({ t: 'ping' });
      }, pingMs);
      this.emit('open');
    });
    ws.on('message', (data) => {
      this.lastRx = Date.now();
      let msg;
      try { msg = JSON.parse(data.toString()); } catch (_) { return; }
      if (!msg || typeof msg.t !== 'string') return;
      if (msg.t === 'welcome') this.welcomed = true;
      this.emit('message', msg);
    });
    ws.on('unexpected-response', (_req, res) => {
      if (res.statusCode === 401) this.badToken = true;
      this.lastError = 'HTTP ' + res.statusCode;
    });
    ws.on('error', (e) => { this.lastError = e.message; });
    ws.on('close', (code) => {
      if (code === 4001) this.badToken = true;
      const was = this.connected;
      this.connected = false;
      this.welcomed = false;
      clearInterval(this.pingTimer);
      if (this.ws === ws) this.ws = null;
      if (was) this.emit('down');
      this._scheduleReconnect();
    });
  }

  _scheduleReconnect() {
    if (this.closed) return;
    clearTimeout(this.reconnectTimer);
    const delay = this.badToken ? 5000 : this.backoff;
    this.backoff = Math.min(3000, Math.round(this.backoff * 1.6));
    this.reconnectTimer = setTimeout(() => this._connect(), delay);
    this.emit('status');
  }

  // Fire-and-forget. Returns true if handed to the socket.
  send(msg) {
    const ws = this.ws;
    if (!ws || ws.readyState !== WebSocket.OPEN) return false;
    try {
      ws.send(JSON.stringify(msg));
      return true;
    } catch (_) {
      return false;
    }
  }

  close() {
    this.closed = true;
    clearInterval(this.pingTimer);
    clearTimeout(this.reconnectTimer);
    if (this.ws) {
      try { this.ws.terminate(); } catch (_) {}
    }
    this.ws = null;
    this.connected = false;
  }
}

module.exports = { Conn };
