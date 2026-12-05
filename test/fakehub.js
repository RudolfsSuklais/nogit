'use strict';
// Minimal fake hub implementing the SPEC protocol subset the daemon needs. For client tests only.
const http = require('http');
const WebSocket = require('ws');
const { sha1 } = require('../src/shared/protocol');

let diff3P = null;
const diff3 = () => (diff3P = diff3P || import('node-diff3'));

async function startFakeHub({ port = 0, token = 'tok', files } = {}) {
  const hub = {
    token,
    files: new Map(files || []), // path -> {version, hash, buf}
    history: new Map(), // path -> Map(version -> buf)
    received: [], // {meta, msg, ts}
    sessions: new Map(),
    claims: new Map(),
    labelSeq: {},
    sockets: new Set(),
    putCount: 0,
  };
  const queues = new Map();

  function remember(p, v, buf) {
    let h = hub.history.get(p);
    if (!h) hub.history.set(p, (h = new Map()));
    h.set(v, buf);
  }
  for (const [p, f] of hub.files) remember(p, f.version, f.buf);

  function stateMsg() {
    return { t: 'state', sessions: [...hub.sessions.values()], claims: [...hub.claims.values()], online: [...hub.sockets].map((s) => s.meta), settings: Object.assign({ conflictMode: 'ask' }, hub.settings) };
  }
  function send(ws, msg) { if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg)); }
  function broadcast(msg, except) { for (const ws of hub.sockets) if (ws !== except) send(ws, msg); }
  hub.broadcastState = () => broadcast(stateMsg());
  hub.pushTo = (user, msg) => { for (const ws of hub.sockets) if (ws.meta.role === 'agent' && (!user || ws.meta.user === user)) send(ws, msg); };
  hub.count = (pred) => hub.received.filter(pred).length;
  hub.find = (pred) => hub.received.find(pred);
  hub.setSession = (s) => { hub.sessions.set(s.key, s); hub.broadcastState(); };
  hub.setClaim = (c) => { hub.claims.set(c.path, c); hub.broadcastState(); };
  hub.setMode = (m) => { hub.settings = Object.assign(hub.settings || {}, { conflictMode: m }); hub.broadcastState(); };

  async function onPut(ws, m) {
    hub.putCount++;
    const buf = Buffer.from(m.b64 || '', 'base64');
    const hash = m.hash || sha1(buf);
    const cur = hub.files.get(m.path);
    const origin = { user: ws.meta.user, machine: ws.meta.machine, sessionKey: m.origin && m.origin.sessionKey };
    const accept = (content, merged) => {
      const version = (cur ? cur.version : (hub.deletedVersion && hub.deletedVersion[m.path]) || 0) + 1;
      const h = sha1(content);
      hub.files.set(m.path, { version, hash: h, buf: content });
      remember(m.path, version, content);
      if (!merged) {
        send(ws, { t: 'file.ack', path: m.path, version, hash: h, reqId: m.reqId });
        broadcast({ t: 'file.update', path: m.path, version, hash: h, b64: content.toString('base64'), origin, merged: false }, ws);
      } else {
        for (const o of hub.sockets) {
          const msg = { t: 'file.update', path: m.path, version, hash: h, b64: content.toString('base64'), origin, merged: true };
          if (o === ws) { msg.reqId = m.reqId; msg.yourHash = hash; }
          send(o, msg);
        }
      }
    };
    if (!cur) return accept(buf, false);
    if (cur.hash === hash) return send(ws, { t: 'file.ack', path: m.path, version: cur.version, hash, reqId: m.reqId });
    if (m.baseVersion === cur.version) return accept(buf, false);
    // stale base -> diff3 (ours wins on conflict)
    const baseBuf = (m.baseVersion != null && hub.history.get(m.path) && hub.history.get(m.path).get(m.baseVersion)) || Buffer.alloc(0);
    const { diff3Merge } = await diff3();
    const o = baseBuf.toString('utf8').split('\n');
    const a = cur.buf.toString('utf8').split('\n');
    const b = buf.toString('utf8').split('\n');
    const out = [];
    let conflict = false;
    for (const r of diff3Merge(a, o, b)) {
      if (r.ok) out.push(...r.ok);
      else { conflict = true; out.push(...r.conflict.b); }
    }
    hub.lastMerge = { path: m.path, conflict };
    return accept(Buffer.from(out.join('\n')), true);
  }

  function handle(ws, m) {
    hub.received.push({ meta: ws.meta, msg: m, ts: Date.now() });
    switch (m.t) {
      case 'ping': return send(ws, { t: 'pong' });
      case 'file.put': {
        const q = (queues.get(m.path) || Promise.resolve()).then(() => onPut(ws, m)).catch(() => {});
        queues.set(m.path, q);
        return;
      }
      case 'file.del': {
        const cur = hub.files.get(m.path);
        if (!cur) return send(ws, { t: 'file.ack', path: m.path, version: 0, hash: null, deleted: true, reqId: m.reqId });
        if (m.baseVersion != null && m.baseVersion !== cur.version) {
          return send(ws, { t: 'file.update', path: m.path, version: cur.version, hash: cur.hash, b64: cur.buf.toString('base64'), origin: {}, merged: false, reqId: m.reqId, restored: true });
        }
        send(ws, { t: 'file.ack', path: m.path, version: cur.version + 1, hash: null, deleted: true, reqId: m.reqId });
        hub.files.delete(m.path);
        hub.deletedVersion = hub.deletedVersion || {};
        hub.deletedVersion[m.path] = cur.version + 1;
        return broadcast({ t: 'file.deleted', path: m.path, version: cur.version + 1, origin: { user: ws.meta.user, machine: ws.meta.machine } }, ws);
      }
      case 'file.get': {
        const paths = m.paths === '*' ? [...hub.files.keys()] : m.paths || [];
        const files = paths.map((p) => {
          const f = hub.files.get(p);
          if (!f) return { path: p, version: (hub.deletedVersion && hub.deletedVersion[p]) || 0, hash: null, deleted: true };
          return { path: p, version: f.version, hash: f.hash, b64: f.buf.toString('base64') };
        });
        // chunked like the real hub: one file per frame, done only on the last
        files.forEach((f, i) => send(ws, { t: 'file.data', files: [f], reqId: m.reqId, done: i === files.length - 1 }));
        if (!files.length) send(ws, { t: 'file.data', files: [], reqId: m.reqId, done: true });
        return;
      }
      case 'session.upsert': {
        const prev = hub.sessions.get(m.sessionKey);
        let label = prev && prev.label;
        if (!label) {
          if (m.agentId) {
            const parent = hub.sessions.get(m.sessionId);
            label = `${parent ? parent.label : ws.meta.user}/${m.agentType || 'agent'}`;
          } else {
            hub.labelSeq[ws.meta.user] = (hub.labelSeq[ws.meta.user] || 0) + 1;
            label = `${ws.meta.user}#${hub.labelSeq[ws.meta.user]}`;
          }
        }
        hub.sessions.set(m.sessionKey, Object.assign({}, prev, {
          key: m.sessionKey, sessionId: m.sessionId, agentId: m.agentId, agentType: m.agentType, user: ws.meta.user, machine: ws.meta.machine,
          label, status: m.status, lastActivityAt: Date.now(), recentFiles: (prev && prev.recentFiles) || [], startedAt: (prev && prev.startedAt) || Date.now(),
        }));
        return hub.broadcastState();
      }
      case 'session.end': {
        for (const k of [...hub.sessions.keys()]) if (k === m.sessionKey || k.startsWith(m.sessionKey + ':')) hub.sessions.delete(k);
        for (const [p, c] of hub.claims) if (c.sessionKey === m.sessionKey) hub.claims.delete(p);
        return hub.broadcastState();
      }
      case 'claim': {
        const s = hub.sessions.get(m.sessionKey);
        hub.claims.set(m.path, { path: m.path, sessionKey: m.sessionKey, user: ws.meta.user, label: s && s.label, task: s && s.task, since: Date.now(), lastTouch: Date.now() });
        return hub.broadcastState();
      }
      case 'activity': {
        const s = hub.sessions.get(m.sessionKey);
        if (s) { s.lastActivityAt = Date.now(); if (m.kind === 'tool') { s.currentTool = m.tool; s.currentFile = m.file; } if (m.kind === 'assistant_text') s.lastText = m.text; }
        return;
      }
      case 'message': {
        return hub.pushTo(m.to && m.to.user, { t: 'inbox', to: m.to, from: ws.meta.user, text: m.text, ts: Date.now(), id: 'm' + Date.now() + Math.random() });
      }
      default: return;
    }
  }

  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    const tok = u.searchParams.get('token') || req.headers['x-kopa-token'];
    if (u.pathname === '/health') { res.writeHead(200); return res.end('{"ok":true}'); }
    if (tok !== hub.token) { res.writeHead(401); return res.end('{}'); }
    if (u.pathname === '/api/state') {
      res.writeHead(200, { 'content-type': 'application/json' });
      const st = stateMsg(); delete st.t;
      return res.end(JSON.stringify({ project: 'fake', state: st, events: [] }));
    }
    if (u.pathname === '/api/settings' && req.method === 'POST') {
      let b = ''; req.on('data', (c) => (b += c)); req.on('end', () => {
        const j = JSON.parse(b || '{}');
        hub.settings = Object.assign(hub.settings || {}, { conflictMode: j.conflictMode });
        hub.received.push({ meta: { role: 'http' }, msg: Object.assign({ t: 'settings' }, j), ts: Date.now() });
        res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ ok: true, settings: hub.settings }));
        hub.broadcastState();
      });
      return;
    }
    if (u.pathname === '/api/message' && req.method === 'POST') {
      let b = ''; req.on('data', (c) => (b += c)); req.on('end', () => {
        const j = JSON.parse(b || '{}');
        hub.received.push({ meta: { role: 'http' }, msg: Object.assign({ t: 'message' }, j), ts: Date.now() });
        const to = typeof j.to === 'string' ? (['all', 'visi', '*'].includes(j.to) ? { all: true } : { user: j.to }) : (j.to || { all: true });
        hub.pushTo(to.user, { t: 'inbox', to, from: j.from, text: j.text, ts: Date.now(), id: 'h' + Date.now(), kind: 'message' });
        // like the real hub: how many connected computers got it, and whether it is kept for someone offline
        const delivered = [...hub.sockets].filter((ws) => ws.meta.role === 'agent' && (!to.user || ws.meta.user === to.user)).length;
        res.writeHead(200); res.end(JSON.stringify({ ok: true, delivered, queued: delivered ? 0 : (to.user ? 1 : 0) }));
      });
      return;
    }
    res.writeHead(404); res.end('{}');
  });
  const wss = new WebSocket.Server({ noServer: true });
  server.on('upgrade', (req, sock, head) => {
    const u = new URL(req.url, 'http://x');
    if (u.pathname !== '/ws' || u.searchParams.get('token') !== hub.token) { sock.write('HTTP/1.1 401 Unauthorized\r\n\r\n'); return sock.destroy(); }
    wss.handleUpgrade(req, sock, head, (ws) => {
      ws.meta = { role: u.searchParams.get('role'), user: u.searchParams.get('user'), machine: u.searchParams.get('machine'), since: Date.now() };
      hub.sockets.add(ws);
      ws.on('close', () => hub.sockets.delete(ws));
      ws.on('message', (d) => { let m; try { m = JSON.parse(d); } catch (_) { return; } handle(ws, m); });
      const st = stateMsg(); delete st.t;
      send(ws, {
        t: 'welcome', project: 'fake', you: ws.meta, state: st, events: [], ai: { mode: 'off' },
        manifest: [...hub.files.entries()].map(([p, f]) => ({ path: p, version: f.version, hash: f.hash })),
        deleted: Object.entries(hub.deletedVersion || {}).filter(([p]) => !hub.files.has(p)).map(([p, v]) => ({ path: p, version: v })),
        claimLeaseMs: 90000,
      });
      hub.broadcastState();
    });
  });
  await new Promise((r) => server.listen(port, '127.0.0.1', r));
  hub.port = server.address().port;
  hub.url = `http://127.0.0.1:${hub.port}`;
  hub.close = () => new Promise((r) => {
    for (const ws of hub.sockets) { try { ws.terminate(); } catch (_) {} }
    wss.close();
    server.close(() => r());
    if (server.closeAllConnections) server.closeAllConnections();
  });
  return hub;
}

module.exports = { startFakeHub };
