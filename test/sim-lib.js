'use strict';
// Shared helpers for the kopa simulations (test/sim-*.js). Node core + ws only.
// Also the child-process entry used by the simulations so hub and every daemon get their own
// event loop / memory / CPU accounting (as on separate machines):
//   node test/sim-lib.js hub    '<json opts>'   real src/hub/server.js
//   node test/sim-lib.js daemon '<json opts>'   real src/agent/daemon.js (classic `kopa up` mode)
const fs = require('fs');
const os = require('os');
const net = require('net');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const { fork, spawn } = require('child_process');

const REPO = path.resolve(__dirname, '..');
const BIN = path.join(REPO, 'bin', 'kopa.js');

// ============================================================ child entry
if (require.main === module) {
  childMain(process.argv[2], JSON.parse(process.argv[3] || '{}')).catch((e) => {
    try { process.send({ t: 'crash', stack: String((e && e.stack) || e) }); } catch (_) {}
    process.exit(70);
  });
}

async function childMain(kind, opts) {
  const logs = [];
  const log = (...a) => { logs.push(`${Date.now()} ${a.join(' ')}`); if (logs.length > 400) logs.splice(0, 100); };
  process.on('uncaughtException', (e) => {
    try { process.send({ t: 'crash', stack: String((e && e.stack) || e) }); } catch (_) {}
    process.exit(70);
  });
  process.on('unhandledRejection', (e) => {
    try { process.send({ t: 'crash', stack: 'unhandledRejection: ' + String((e && e.stack) || e) }); } catch (_) {}
  });
  // event-loop lag monitor (max since last query)
  let lagMax = 0; let last = Date.now();
  setInterval(() => { const now = Date.now(); const lag = now - last - 10; if (lag > lagMax) lagMax = lag; last = now; }, 10);
  const base = () => {
    if (global.gc && opts.gcOnStats) { try { global.gc(); } catch (_) {} }
    const mu = process.memoryUsage(); const cu = process.cpuUsage();
    const out = { rss: mu.rss, heapUsed: mu.heapUsed, cpuMs: (cu.user + cu.system) / 1000, lagMax, uptime: process.uptime() };
    lagMax = 0;
    return out;
  };
  if (kind === 'hub') {
    const hubMod = require(path.join(REPO, 'src', 'hub', 'server.js'));
    const h = await hubMod.start(Object.assign({ print: false, log }, opts.hub));
    process.send({ t: 'ready', port: h.port, token: h.token });
    process.on('message', async (m) => {
      if (m.t === 'stats') process.send({ t: 'stats', id: m.id, ...base() });
      else if (m.t === 'logs') process.send({ t: 'logs', id: m.id, logs: logs.slice(-200) });
      else if (m.t === 'close') { try { await h.close(); } catch (_) {} process.exit(0); }
    });
  } else if (kind === 'daemon') {
    const daemon = require(path.join(REPO, 'src', 'agent', 'daemon.js'));
    const d = await daemon.start({ root: opts.root, print: false });
    process.send({ t: 'ready', port: d.port });
    process.on('message', async (m) => {
      if (m.t === 'stats') {
        const s = d.sync; const hk = d.hooks;
        process.send({
          t: 'stats', id: m.id, ...base(),
          welcomed: !!d.conn.welcomed, idle: s.idle(), inflight: s.inflight.size, timers: s.timers.size, trailing: s.trailing.size,
          pendingGets: s.pendingGets.size, files: s.fileCount(), up: s.stats.up, down: s.stats.down, merges: s.stats.merges,
          expect: s.expect.size, expectDel: s.expectDel.size,
          sessions: hk.sessions.size, lastPathTouch: hk.lastPathTouch.size, backlog: hk.backlog.length, seenInbox: hk.seenInbox.size,
          tails: hk.tailer && hk.tailer.tails ? hk.tailer.tails.size : -1,
        });
      } else if (m.t === 'close') { try { await d.close(); } catch (_) {} process.exit(0); }
    });
  } else if (kind === 'latency') {
    // Off-loads "when does this token show up on the other disks" polling from the simulator's event loop.
    // Also watches the AUTHOR's own file: does a just-saved edit ever disappear from the author's disk?
    // "empty" = the file was observed with 0 bytes (kopa writes in place: truncate, then write) — counted separately.
    const lat = {}; let timeouts = 0; const pending = []; const vanish = []; let vanishOpen = 0; let selfWatched = 0; let emptyReads = 0;
    const look = (file, token) => { let txt = null; try { txt = fs.readFileSync(file, 'utf8'); } catch (_) { return 'empty'; } return txt.length === 0 ? 'empty' : txt.includes(token) ? 'yes' : 'no'; };
    const has = (file, token) => look(file, token) === 'yes';
    setInterval(() => {
      const now = Date.now();
      for (let i = pending.length - 1; i >= 0; i--) {
        const it = pending[i];
        for (let j = it.files.length - 1; j >= 0; j--) {
          if (has(it.files[j], it.token)) { (lat[it.kind] = lat[it.kind] || []).push(now - it.t); it.files.splice(j, 1); }
        }
        if (it.self) {
          const seen = look(it.self, it.token);
          if (seen === 'empty') emptyReads++;
          const present = seen === 'yes';
          if (seen === 'no' && it.absentSince == null) it.absentSince = now;
          else if (present && it.absentSince != null) { vanish.push({ ms: now - it.absentSince, kind: it.kind, token: it.token }); it.absentSince = null; }
        }
        const selfDone = !it.self || (it.absentSince == null && now - it.t > (opts.selfWatchMs || 1200));
        if (!it.files.length && selfDone) pending.splice(i, 1);
        else if (now - it.t > (opts.giveUpMs || 12000)) {
          timeouts += it.files.length;
          if (it.self && it.absentSince != null) { vanishOpen++; vanish.push({ ms: now - it.absentSince, kind: it.kind, token: it.token, open: true }); }
          pending.splice(i, 1);
        }
      }
    }, opts.pollMs || 3);
    // Independent hook-latency probe: a POST without session_id is answered `{}` by the daemon without touching any
    // state, so this measures how quickly the daemon's event loop can answer a hook, free of the simulator's own load.
    const pings = [];
    if (Array.isArray(opts.pingPorts) && opts.pingPorts.length) {
      const body = Buffer.from(JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Read', tool_input: {} }));
      const agent = new http.Agent({ keepAlive: true });
      let k = 0;
      setInterval(() => {
        const port = opts.pingPorts[k++ % opts.pingPorts.length];
        const t0 = process.hrtime.bigint();
        const rq = http.request({ host: '127.0.0.1', port, path: '/kopa-hook/PreToolUse', method: 'POST', agent, headers: { 'content-type': 'application/json', 'content-length': body.length } }, (rs) => { rs.resume(); rs.on('end', () => pings.push(Number(process.hrtime.bigint() - t0) / 1e6)); });
        rq.on('error', () => {}); rq.end(body);
      }, opts.pingEveryMs || 50);
    }
    process.send({ t: 'ready' });
    process.on('message', (m) => {
      if (m.t === 'track') { if (pending.length < (opts.maxPending || 80)) { if (m.self) selfWatched++; pending.push({ token: m.token, kind: m.kind, t: m.at, files: m.files, self: m.self || null, absentSince: null }); } }
      else if (m.t === 'stats') process.send({ t: 'stats', id: m.id, lat, timeouts, pending: pending.length, vanish, vanishOpen, selfWatched, emptyReads, pings, cpuMs: (process.cpuUsage().user + process.cpuUsage().system) / 1000 });
      else if (m.t === 'close') process.exit(0);
    });
  } else {
    throw new Error('unknown child kind ' + kind);
  }
}

// ============================================================ basics
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, timeout = 3000, step = 10) {
  const t0 = Date.now();
  for (;;) {
    try { const v = await fn(); if (v) return v; } catch (_) {}
    if (Date.now() - t0 >= timeout) return null;
    await sleep(step);
  }
}
function freePort() {
  return new Promise((res) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)); }); });
}
const sha1 = (buf) => crypto.createHash('sha1').update(buf).digest('hex');
function pct(arr, p) {
  if (!arr.length) return NaN;
  const s = [...arr].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor(s.length * p))];
}
const fmt = (n, d = 0) => (Number.isFinite(n) ? n.toFixed(d) : '—');
function latLine(arr, d = 0) {
  if (!arr.length) return 'n=0';
  return `p50 ${fmt(pct(arr, 0.5), d)} / p95 ${fmt(pct(arr, 0.95), d)} / max ${fmt(Math.max(...arr), d)} ms (n=${arr.length})`;
}

// seedable randomness: SIM_SEED env, always printed
const SEED = Number(process.env.SIM_SEED) > 0 ? Number(process.env.SIM_SEED) >>> 0 : ((Date.now() ^ (process.pid << 8)) >>> 0) % 1000000 + 1;
function makeRng(seed) {
  let a = seed >>> 0;
  const f = () => { a = (a + 0x6D2B79F5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  f.int = (lo, hi) => lo + Math.floor(f() * (hi - lo + 1));
  f.pick = (arr) => arr[Math.floor(f() * arr.length)];
  f.chance = (p) => f() < p;
  f.fork = (n) => makeRng((seed * 2654435761 + n * 40503 + 17) >>> 0);
  return f;
}

// event-loop lag of the simulator process itself (its hook timings include this)
const selfLag = { max: 0, samples: [] };
if (require.main !== module) {
  let last = Date.now();
  const t = setInterval(() => { const now = Date.now(); const lag = now - last - 10; if (lag > selfLag.max) selfLag.max = lag; if (lag > 0) selfLag.samples.push(lag); if (selfLag.samples.length > 20000) selfLag.samples.splice(0, 10000); last = now; }, 10);
  t.unref();
}

// ============================================================ HTTP
const keepAlive = new http.Agent({ keepAlive: true, maxSockets: 64 });
function request(port, method, p, body, headers) {
  return new Promise((res) => {
    const data = body == null ? null : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));
    const t0 = process.hrtime.bigint();
    const h = Object.assign({}, headers);
    if (data) { h['content-type'] = 'application/json'; h['content-length'] = data.length; }
    const r = http.request({ host: '127.0.0.1', port, path: p, method, agent: keepAlive, headers: h }, (resp) => {
      let b = ''; resp.on('data', (c) => (b += c)); resp.on('end', () => {
        let j = null; try { j = b ? JSON.parse(b) : {}; } catch (_) { j = { _raw: b }; }
        res({ status: resp.statusCode, json: j, ms: Number(process.hrtime.bigint() - t0) / 1e6 });
      });
    });
    r.setTimeout(10000, () => r.destroy(new Error('timeout')));
    r.on('error', (e) => res({ status: 0, json: null, ms: Number(process.hrtime.bigint() - t0) / 1e6, error: e.code || e.message }));
    r.end(data || undefined);
  });
}
const post = (port, p, body, headers) => request(port, 'POST', p, body, headers);
const get = (port, p, headers) => request(port, 'GET', p, null, headers);
const ctxOf = (r) => (r && r.json && r.json.hookSpecificOutput && r.json.hookSpecificOutput.additionalContext) || '';
const decisionOf = (r) => (r && r.json && r.json.hookSpecificOutput && r.json.hookSpecificOutput.permissionDecision) || null;

// ============================================================ result table
class Report {
  constructor(title) { this.title = title; this.rows = []; this.failed = 0; this.notes = []; this.t0 = Date.now(); }
  ok(cond, name, detail) {
    const pass = !!cond;
    if (!pass) this.failed++;
    this.rows.push({ pass, name, detail: detail == null ? '' : String(detail) });
    console.log(`${pass ? 'PASS' : 'FAIL'}  ${name}${detail ? '  · ' + detail : ''}`);
    return pass;
  }
  info(name, detail) { this.rows.push({ pass: null, name, detail: String(detail) }); console.log(`INFO  ${name}  · ${detail}`); }
  note(s) { this.notes.push(s); }
  finish() {
    const w = Math.min(70, Math.max(...this.rows.map((r) => r.name.length), 10));
    console.log(`\n===== ${this.title} · seed ${SEED} · ${((Date.now() - this.t0) / 1000).toFixed(1)} s =====`);
    for (const r of this.rows) console.log(`${r.pass == null ? 'INFO' : r.pass ? 'PASS' : 'FAIL'} | ${r.name.padEnd(w)} | ${r.detail}`);
    for (const n of this.notes) console.log('note: ' + n);
    const total = this.rows.filter((r) => r.pass != null).length;
    console.log(`\n${total - this.failed}/${total} passed · seed ${SEED} · rerun: SIM_SEED=${SEED} node ${path.relative(REPO, process.argv[1])}`);
    return this.failed ? 1 : 0;
  }
}

// ============================================================ child processes (hub / classic daemon)
const children = new Set();
class Child {
  constructor(kind, opts, env) {
    this.kind = kind; this.opts = opts; this.crashes = []; this.exited = false; this.stderr = '';
    this.waiters = new Map(); this.seq = 0;
    this.proc = fork(__filename, [kind, JSON.stringify(opts)], {
      env: Object.assign({}, process.env, env || {}), execArgv: ['--expose-gc'], stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
    });
    children.add(this);
    this.proc.stderr.on('data', (c) => { this.stderr += c; if (this.stderr.length > 20000) this.stderr = this.stderr.slice(-10000); });
    this.ready = new Promise((resolve, reject) => {
      this.proc.on('message', (m) => {
        if (m.t === 'ready') resolve(m);
        else if (m.t === 'crash') { this.crashes.push(m.stack); reject(new Error(m.stack)); }
        else if (m.id && this.waiters.has(m.id)) { const w = this.waiters.get(m.id); this.waiters.delete(m.id); w(m); }
      });
      this.proc.on('exit', (code, sig) => {
        this.exited = true; this.exitCode = code; this.exitSignal = sig; children.delete(this);
        for (const w of this.waiters.values()) w(null);
        this.waiters.clear();
        reject(new Error(`${kind} exited ${code} ${sig || ''} ${this.stderr.slice(-400)}`));
      });
    });
    this.ready.catch(() => {});
  }
  get pid() { return this.proc.pid; }
  ask(t, timeout = 4000) {
    if (this.exited) return Promise.resolve(null);
    return new Promise((resolve) => {
      const id = ++this.seq;
      const timer = setTimeout(() => { this.waiters.delete(id); resolve(null); }, timeout);
      this.waiters.set(id, (m) => { clearTimeout(timer); resolve(m); });
      try { this.proc.send({ t, id }); } catch (_) { clearTimeout(timer); this.waiters.delete(id); resolve(null); }
    });
  }
  stats() { return this.ask('stats'); }
  async close(timeout = 4000) {
    if (this.exited) return;
    const done = new Promise((r) => this.proc.once('exit', r));
    try { this.proc.send({ t: 'close' }); } catch (_) {}
    const t = setTimeout(() => { try { this.proc.kill('SIGKILL'); } catch (_) {} }, timeout);
    await done; clearTimeout(t);
  }
  async kill9() {
    if (this.exited) return;
    const done = new Promise((r) => this.proc.once('exit', r));
    try { this.proc.kill('SIGKILL'); } catch (_) {}
    await done;
  }
}
// Latency tracker child: track(token, kind, t, [absolute files to watch]) -> result() = {lat:{kind:[ms]}, timeouts}
async function startLatencyTracker(opts) {
  const c = new Child('latency', opts || {});
  await c.ready;
  c.track = (token, kind, at, files, self) => { try { c.proc.send({ t: 'track', token, kind, at, files, self }); } catch (_) {} };
  c.result = async () => (await c.ask('stats')) || { lat: {}, timeouts: 0, pending: 0, vanish: [], vanishOpen: 0, selfWatched: 0, pings: [] };
  return c;
}
function killAllChildren() { for (const c of children) { try { c.proc.kill('SIGKILL'); } catch (_) {} } }
process.on('exit', killAllChildren);

async function startHub({ port, data, token, project, env, hub }) {
  // KOPA_HOME inside the temp dir: the hub must never pick up a real ~/.kopa/anthropic-key
  const c = new Child('hub', { hub: Object.assign({ port: port || 0, data, token, project: project || 'sim' }, hub || {}), gcOnStats: true }, Object.assign({ KOPA_HOME: path.join(path.dirname(data), 'kopa-home') }, env));
  const r = await c.ready;
  c.port = r.port; c.token = r.token; c.data = data;
  return c;
}

// A person = project folder + classic-mode daemon child (`kopa up` equivalent) + hook helper.
class Person {
  constructor({ name, root, hubUrl, token, hookPort, env }) {
    this.name = name; this.root = root; this.hubUrl = hubUrl; this.token = token; this.hookPort = hookPort; this.env = env || {};
    this.child = null; this.hookMs = []; this.writeMs = []; this.hookErrors = 0;
    this.machine = `${name}-sim`;
  }
  writeConfig(extra) {
    fs.mkdirSync(path.join(this.root, '.kopa'), { recursive: true });
    fs.writeFileSync(path.join(this.root, '.kopa', 'config.json'), JSON.stringify(Object.assign(
      { hub: this.hubUrl, token: this.token, user: this.name, machine: this.machine, hookPort: this.hookPort }, extra || {}), null, 2));
  }
  async start() {
    if (!fs.existsSync(path.join(this.root, '.kopa', 'config.json'))) this.writeConfig();
    this.child = new Child('daemon', { root: this.root, gcOnStats: !!this.gcOnStats }, this.env);
    await this.child.ready;
    return this;
  }
  async stop() { if (this.child) await this.child.close(); }
  async kill9() { if (this.child) await this.child.kill9(); }
  stats() { return this.child ? this.child.stats() : Promise.resolve(null); }
  abs(rel) { return path.join(this.root, ...rel.split('/')); }
  read(rel) { try { return fs.readFileSync(this.abs(rel), 'utf8'); } catch (_) { return null; } }
  readBuf(rel) { try { return fs.readFileSync(this.abs(rel)); } catch (_) { return null; } }
  write(rel, content) { const a = this.abs(rel); fs.mkdirSync(path.dirname(a), { recursive: true }); fs.writeFileSync(a, content); }
  exists(rel) { return fs.existsSync(this.abs(rel)); }
  payload(sid, extra) {
    return Object.assign({ session_id: sid, transcript_path: path.join(this.root, '.kopa', `t-${sid}.jsonl`), cwd: this.root, permission_mode: 'default' }, extra);
  }
  async hook(event, sid, extra) {
    const r = await post(this.hookPort, `/kopa-hook/${event}`, this.payload(sid, Object.assign({ hook_event_name: event }, extra)));
    // the first write after a prompt may wait for the coordinator's verdict (by design, bounded): measured apart
    const isWrite = event === 'PreToolUse' && extra && ['Edit', 'Write', 'MultiEdit', 'NotebookEdit', 'Bash'].includes(extra.tool_name);
    if (r.status === 200) (isWrite ? this.writeMs : this.hookMs).push(r.ms); else this.hookErrors++;
    return r;
  }
}

// ============================================================ probe: passive agent connection to the hub
// Sees every file.update / file.deleted / event the hub broadcasts. Never sends file.put.
class Probe {
  constructor(hubPort, token, name = 'probe') {
    const WebSocket = require('ws');
    this.WebSocket = WebSocket; this.hubPort = hubPort; this.token = token; this.name = name;
    this.manifest = new Map(); // path -> {version, hash, deleted}
    this.updates = []; // {ts, path, version, merged, origin, deleted}
    this.events = []; this.eventCount = {}; this.state = null; this.lastChangeAt = Date.now(); this.closed = false;
    this.waiters = new Map(); this.seq = 0; this.connected = false; this.welcomes = 0; this.onEvent = null;
    this.bytesBy = {}; this.msgsBy = {}; // what the hub pushes at every agent connection, by message type
    this._connect();
  }
  _connect() {
    if (this.closed) return;
    const ws = new this.WebSocket(`ws://127.0.0.1:${this.hubPort}/ws?token=${this.token}&role=agent&user=${this.name}&machine=sim-${this.name}`, { perMessageDeflate: false, maxPayload: 256 * 1024 * 1024 });
    this.ws = ws;
    ws.on('message', (d) => {
      let m; try { m = JSON.parse(d.toString()); } catch (_) { return; }
      const now = Date.now();
      this.bytesBy[m.t] = (this.bytesBy[m.t] || 0) + d.length; this.msgsBy[m.t] = (this.msgsBy[m.t] || 0) + 1;
      if (m.t === 'welcome') {
        this.connected = true; this.welcomes++;
        this.state = m.state;
        const seen = new Set();
        for (const f of m.manifest || []) { seen.add(f.path); this.manifest.set(f.path, { version: f.version, hash: f.hash, deleted: false }); }
        for (const f of m.deleted || []) { seen.add(f.path); this.manifest.set(f.path, { version: f.version, hash: null, deleted: true }); }
        for (const p of [...this.manifest.keys()]) if (!seen.has(p)) this.manifest.delete(p);
        this.lastChangeAt = now;
      } else if (m.t === 'state') this.state = m;
      else if (m.t === 'file.update') {
        this.manifest.set(m.path, { version: m.version, hash: m.hash, deleted: false });
        this.updates.push({ ts: now, path: m.path, version: m.version, merged: !!m.merged, origin: m.origin, hash: m.hash });
        this.lastChangeAt = now;
      } else if (m.t === 'file.deleted') {
        this.manifest.set(m.path, { version: m.version, hash: null, deleted: true });
        this.updates.push({ ts: now, path: m.path, version: m.version, deleted: true, origin: m.origin });
        this.lastChangeAt = now;
      } else if (m.t === 'event') {
        this.events.push(m); this.eventCount[m.kind] = (this.eventCount[m.kind] || 0) + 1;
        if (this.onEvent) { try { this.onEvent(m); } catch (_) {} }
      } else if (m.t === 'file.data') {
        const w = this.waiters.get(m.reqId);
        if (w) { for (const f of m.files || []) w.files.push(f); if (m.done !== false) { this.waiters.delete(m.reqId); w.resolve(w.files); } }
      }
    });
    ws.on('error', () => {});
    ws.on('close', () => { this.connected = false; if (!this.closed) setTimeout(() => this._connect(), 150); });
  }
  live() { const out = new Map(); for (const [p, f] of this.manifest) if (!f.deleted) out.set(p, f); return out; }
  versionSum() { let s = 0; for (const f of this.manifest.values()) s += f.version; return s; }
  // in-memory content of every file on the hub
  fetchAll(timeout = 15000) {
    return new Promise((resolve) => {
      if (!this.connected) return resolve(null);
      const reqId = 'probe-' + (++this.seq);
      const timer = setTimeout(() => { this.waiters.delete(reqId); resolve(null); }, timeout);
      this.waiters.set(reqId, { files: [], resolve: (files) => { clearTimeout(timer); const out = new Map(); for (const f of files) if (!f.deleted) out.set(f.path, Buffer.from(f.b64 || '', 'base64')); resolve(out); } });
      this.ws.send(JSON.stringify({ t: 'file.get', paths: '*', reqId }));
    });
  }
  count(kind) { return this.eventCount[kind] || 0; }
  close() { this.closed = true; try { this.ws.terminate(); } catch (_) {} }
}

// ============================================================ trees
// Files that take part in sync, by an independent (deliberately simple) rule set — NOT kopa's own matcher.
const NEVER_SYNC = [/(^|\/)\.kopa(\/|$)/, /(^|\/)\.git(\/|$)/, /(^|\/)node_modules(\/|$)/, /(^|\/)\.env(\..*)?$/, /(^|\/)dist(\/|$)/, /\.log$/, /(^|\/)\.claude\/settings\.local\.json$/];
const neverSync = (rel) => NEVER_SYNC.some((re) => re.test(rel));
function walkTree(root, { skip = neverSync, withBuf = false } = {}) {
  const out = new Map();
  const stack = [root];
  while (stack.length) {
    const dir = stack.pop();
    let ents; try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch (_) { continue; }
    for (const d of ents) {
      const abs = path.join(dir, d.name);
      const rel = path.relative(root, abs).split(path.sep).join('/');
      if (skip && skip(rel)) continue;
      if (d.isDirectory()) stack.push(abs);
      else if (d.isFile()) {
        let buf; try { buf = fs.readFileSync(abs); } catch (_) { continue; }
        out.set(rel, withBuf ? { hash: sha1(buf), buf } : { hash: sha1(buf) });
      }
    }
  }
  return out;
}
// named: {name: Map(rel -> {hash})}. Returns list of human-readable differences (empty = identical).
function diffTrees(named, limit = 12) {
  const names = Object.keys(named);
  const all = new Set();
  for (const n of names) for (const k of named[n].keys()) all.add(k);
  const diffs = [];
  for (const rel of [...all].sort()) {
    const hs = names.map((n) => (named[n].get(rel) ? named[n].get(rel).hash.slice(0, 7) : 'MISSING'));
    if (new Set(hs).size > 1) diffs.push(`${rel}: ` + names.map((n, i) => `${n}=${hs[i]}`).join(' '));
  }
  diffs.total = diffs.length;
  return diffs.length > limit ? Object.assign(diffs.slice(0, limit), { total: diffs.length }) : diffs;
}
const MARKER_RE = /^(<{7}|={7}|>{7})( |$)/m;

// Wait until the system is quiet and every folder equals the hub's in-memory copy.
// Returns {ok, ms, diffs, hubFiles, trees}
async function converge({ people, probe, timeout = 15000, quietMs = 500, hubDataDir = null, skip = neverSync, mock = null }) {
  const t0 = Date.now();
  let diffs = null; let trees = null; let hubFiles = null;
  for (;;) {
    // the hub may still be waiting for the (mock) AI with more puts queued behind it: that is not "quiet"
    const aiBusy = mock && (mock.calls.inFlight > 0 || Date.now() - mock.calls.lastActiveAt < quietMs);
    const quiet = !aiBusy && Date.now() - probe.lastChangeAt >= quietMs;
    let idle = quiet && probe.connected;
    if (idle) {
      const st = await Promise.all(people.map((p) => p.stats()));
      idle = st.every((s) => s && s.welcomed && s.idle && s.trailing === 0);
    }
    if (idle) {
      hubFiles = await probe.fetchAll();
      if (hubFiles) {
        trees = { hub: new Map([...hubFiles].filter(([p]) => !skip || !skip(p)).map(([p, b]) => [p, { hash: sha1(b) }])) };
        for (const p of people) trees[p.name] = walkTree(p.root, { skip });
        diffs = diffTrees(trees);
        if (!diffs.length && Date.now() - probe.lastChangeAt >= quietMs && !(mock && mock.calls.inFlight > 0)) break;
      }
    }
    if (Date.now() - t0 > timeout) break;
    await sleep(120);
  }
  const out = { ok: !!diffs && diffs.length === 0, ms: Date.now() - t0, diffs: diffs || ['(never became idle: daemons busy / hub unreachable)'], hubFiles, trees };
  if (out.ok && hubDataDir) {
    // persisted copy (debounced 500 ms) must match the in-memory one too
    const ok = await waitFor(() => {
      const disk = walkTree(path.join(hubDataDir, 'files'), { skip });
      const d = diffTrees({ hubMem: trees.hub, hubDisk: disk });
      out.diskDiffs = d;
      return d.length === 0;
    }, 3000, 150);
    out.diskOk = !!ok;
  }
  return out;
}
// After convergence: do file versions keep growing with no writers? Returns number of version bumps seen.
async function pingPong(probe, ms = 3000) {
  const n0 = probe.updates.length;
  await sleep(ms);
  return { bumps: probe.updates.length - n0, sample: probe.updates.slice(n0, n0 + 5).map((u) => `${u.path}@v${u.version}${u.merged ? ' merged' : ''} by ${(u.origin && (u.origin.label || u.origin.user)) || '?'}`) };
}

// ============================================================ tokens
const TOKEN_RE = /tk_[a-z0-9]+_\d{5}/g;
function tokensIn(text) { return new Set(String(text).match(TOKEN_RE) || []); }
function allTokens(fileMap) { // Map(path -> Buffer|string)
  const out = new Set();
  for (const v of fileMap.values()) for (const t of tokensIn(Buffer.isBuffer(v) ? v.toString('utf8') : v)) out.add(t);
  return out;
}

// ============================================================ mock Anthropic Messages API
// Fast model = prompt analysis: conflict when the new prompt shares a "[topic:x]" tag with an active session.
// Merge model = keyed 3-way union merge (keeps every token of both sides), LF-only output like an LLM.
function section(text, name) {
  const a = text.indexOf(`<<<${name}>>>\n`); const b = text.indexOf(`\n<<<END ${name}>>>`);
  return a < 0 || b < a ? '' : text.slice(a + name.length + 7, b);
}
const KEY_RE = /^([A-Za-z0-9_#.@ -]{1,40}):( |$)/;
function unionMerge(base, ours, theirs) {
  const L = (s) => (s ? s.replace(/\r/g, '').split('\n') : []);
  const bl = L(base); const ol = L(ours); const tl = L(theirs);
  const endsNl = theirs.endsWith('\n') || ours.endsWith('\n');
  if (endsNl) { for (const a of [bl, ol, tl]) if (a.length && a[a.length - 1] === '') a.pop(); }
  const keyOf = (l) => { const m = l.match(KEY_RE); return m ? m[1] : null; };
  const out = tl.slice();
  const inTheirs = new Set(tl); const inBase = new Set(bl); const inOurs = new Set(ol);
  const oursKeys = new Map(); for (const l of ol) { const k = keyOf(l); if (k) oursKeys.set(k, l); }
  // deletions made by ours
  for (let i = out.length - 1; i >= 0; i--) {
    const l = out[i]; const k = keyOf(l);
    if (inBase.has(l) && !inOurs.has(l) && !(k && oursKeys.has(k))) out.splice(i, 1);
  }
  // keyed lines changed on both sides: union of whitespace separated items
  for (let i = 0; i < out.length; i++) {
    const k = keyOf(out[i]);
    if (!k || !oursKeys.has(k) || oursKeys.get(k) === out[i]) continue;
    const items = []; const seen = new Set();
    for (const src of [out[i], oursKeys.get(k)]) for (const it of src.slice(k.length + 1).split(/\s+/).filter(Boolean)) if (!seen.has(it)) { seen.add(it); items.push(it); }
    out[i] = `${k}: ${items.join(' ')}`.replace(/\s+$/, items.length ? '' : ' ');
  }
  // lines only ours has
  const outKeys = new Set(out.map(keyOf).filter(Boolean));
  let anchor = -1;
  for (const l of ol) {
    const k = keyOf(l);
    const idx = out.indexOf(l);
    if (idx >= 0) { anchor = idx; continue; }
    if (k && outKeys.has(k)) { anchor = out.findIndex((x) => keyOf(x) === k); continue; }
    if (inTheirs.has(l)) continue;
    out.splice(anchor + 1, 0, l); anchor++;
    if (k) outKeys.add(k);
  }
  return out.join('\n') + (endsNl ? '\n' : '');
}
function startMockAI({ analyzeMs = [80, 200], mergeMs = [250, 600], rnd = Math.random, analyze } = {}) {
  const calls = { analyze: 0, merge: 0, mergePaths: [], inFlight: 0, maxInFlight: 0, lastActiveAt: 0, mergeInFlight: 0 };
  const srv = http.createServer((req, resp) => {
    let b = ''; req.on('data', (c) => (b += c)); req.on('end', () => {
      let body = {}; try { body = JSON.parse(b); } catch (_) {}
      const user = (body.messages && body.messages[0] && body.messages[0].content) || '';
      let out; let delay;
      if (body.model === 'mock-merge') {
        calls.merge++;
        const pm = user.match(/^File: (.*)$/m); calls.mergePaths.push(pm ? pm[1] : '?');
        if (srv.failFor && srv.failFor(pm ? pm[1] : '?')) { // AI unavailable / overloaded for this file
          calls.failed = (calls.failed || 0) + 1; calls.lastActiveAt = Date.now();
          resp.writeHead(529, { 'content-type': 'application/json' });
          return resp.end(JSON.stringify({ type: 'error', error: { type: 'overloaded_error', message: 'mock overloaded' } }));
        }
        out = srv.mergeFn ? srv.mergeFn(section(user, 'BASE'), section(user, 'OURS'), section(user, 'THEIRS'), pm ? pm[1] : '?') : unionMerge(section(user, 'BASE'), section(user, 'OURS'), section(user, 'THEIRS'));
        delay = mergeMs[0] + rnd() * (mergeMs[1] - mergeMs[0]);
      } else {
        calls.analyze++;
        const custom = analyze ? analyze(user) : null;
        if (custom) out = JSON.stringify(custom);
        else {
          const np = (user.match(/NEW PROMPT from [^\n]*\n"""\n([\s\S]*?)\n"""/) || [])[1] || '';
          const topic = (np.match(/\[topic:([\w-]+)\]/) || [])[1];
          let conflict = null;
          if (topic) {
            for (const line of user.split('ACTIVE SESSIONS:')[1].split('\n')) {
              const lm = line.match(/^- (\S+) \(([^)]*)\)/);
              if (lm && line.includes(`[topic:${topic}]`)) { conflict = { with: lm[1], reason: `Abi strādā pie temata ${topic}.`, suggestion: 'Vienojieties.' }; break; }
            }
          }
          out = JSON.stringify({ task: topic ? `Temats ${topic}` : 'Cits darbs', conflict });
        }
        delay = analyzeMs[0] + rnd() * (analyzeMs[1] - analyzeMs[0]);
      }
      const isMerge = body.model === 'mock-merge';
      calls.inFlight++; calls.maxInFlight = Math.max(calls.maxInFlight, calls.inFlight); calls.lastActiveAt = Date.now();
      if (isMerge) calls.mergeInFlight++;
      setTimeout(() => {
        calls.inFlight--; calls.lastActiveAt = Date.now();
        if (isMerge) calls.mergeInFlight--;
        resp.writeHead(200, { 'content-type': 'application/json' });
        resp.end(JSON.stringify({ id: 'msg_mock', type: 'message', role: 'assistant', model: body.model, content: [{ type: 'text', text: out }], stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 } }));
      }, delay);
    });
  });
  return new Promise((res) => srv.listen(0, '127.0.0.1', () => {
    srv.calls = calls;
    // KOPA_API_KEY wins over any key file / real ANTHROPIC_API_KEY on this machine; the base URL is the mock: nothing leaves localhost
    srv.env = { KOPA_AI: 'api', KOPA_API_KEY: 'sim-mock-key', ANTHROPIC_API_KEY: 'sim-mock-key', ANTHROPIC_BASE_URL: `http://127.0.0.1:${srv.address().port}`, KOPA_AI_FAST_MODEL: 'mock-fast', KOPA_AI_MERGE_MODEL: 'mock-merge' };
    res(srv);
  }));
}

// ============================================================ throttling / fault-injecting TCP proxy
// delayMs: one-way latency. kbps: bandwidth per direction. cut(): reset everything + refuse.
// stall(): hold bytes (delivered on unstall, like TCP retransmit after a short blackout). blackhole(): drop silently.
class Proxy {
  constructor({ target, delayMs = 0, kbps = 0 }) {
    this.target = target; this.delayMs = delayMs; this.kbps = kbps; this.mode = 'ok'; this.pairs = new Set();
    this.accepted = 0; this.refused = 0; this.bytes = [0, 0]; this.maxConns = Infinity;
    this.server = net.createServer((c) => this._onConn(c));
  }
  listen() { return new Promise((res) => this.server.listen(0, '127.0.0.1', () => { this.port = this.server.address().port; res(this); })); }
  _onConn(c) {
    if (this.mode === 'cut' || this.accepted >= this.maxConns) { this.refused++; c.destroy(); return; }
    this.accepted++;
    const u = net.connect(this.target, '127.0.0.1');
    const pair = { c, u, held: [], next: [0, 0], dead: false };
    this.pairs.add(pair);
    c.setNoDelay(true); u.setNoDelay(true);
    const kill = () => { if (pair.dead) return; pair.dead = true; this.pairs.delete(pair); c.destroy(); u.destroy(); };
    pair.kill = kill;
    const pipe = (src, dst, dir) => {
      src.on('data', (chunk) => {
        if (this.mode === 'blackhole' || pair.silent) return;
        if (this.mode === 'stall') { pair.held.push([dst, chunk, dir]); return; }
        this._deliver(pair, dst, chunk, dir);
      });
      src.on('end', () => {
        const wait = Math.max(0, pair.next[dir] - Date.now()) + this.delayMs;
        if (this.mode === 'blackhole' || pair.silent) return;
        setTimeout(() => { try { dst.end(); } catch (_) {} }, wait);
      });
      src.on('error', () => { if (!pair.silent) kill(); });
      src.on('close', () => { if (this.mode !== 'blackhole' && !pair.silent) setTimeout(kill, Math.max(0, pair.next[dir] - Date.now()) + this.delayMs + 5); });
    };
    pipe(c, u, 0); pipe(u, c, 1);
  }
  _deliver(pair, dst, chunk, dir) {
    this.bytes[dir] += chunk.length;
    if (!this.kbps && !this.delayMs) { if (!pair.dead) dst.write(chunk); return; }
    const rate = this.kbps ? (this.kbps * 1000) / 8 / 1000 : Infinity; // bytes per ms
    const SL = this.kbps ? 2048 : chunk.length;
    for (let o = 0; o < chunk.length; o += SL) {
      const part = chunk.subarray(o, Math.min(chunk.length, o + SL));
      const now = Date.now();
      pair.next[dir] = Math.max(pair.next[dir], now) + (rate === Infinity ? 0 : part.length / rate);
      const at = pair.next[dir] + this.delayMs;
      setTimeout(() => { if (!pair.dead && !pair.silent && this.mode !== 'blackhole') { try { dst.write(part); } catch (_) {} } }, Math.max(0, at - now));
    }
  }
  queuedMs() { let m = 0; const now = Date.now(); for (const p of this.pairs) m = Math.max(m, p.next[0] - now, p.next[1] - now); return Math.max(0, m); }
  cut() { this.mode = 'cut'; for (const p of [...this.pairs]) p.kill(); }
  resume() { this.mode = 'ok'; }
  stall() { this.mode = 'stall'; }
  unstall() { this.mode = 'ok'; for (const p of this.pairs) { const h = p.held; p.held = []; for (const [dst, chunk, dir] of h) this._deliver(p, dst, chunk, dir); } }
  blackhole() { this.mode = 'blackhole'; }
  // Connections that exist now go silent for good (no data either way, no FIN/RST reaches the other end): what a
  // NAT / firewall / Wi-Fi change does to an established connection. New connections work normally.
  silenceExisting() { let n = 0; for (const p of this.pairs) { p.silent = true; n++; } return n; }
  resetAll() { for (const p of [...this.pairs]) p.kill(); }
  close() { for (const p of [...this.pairs]) p.kill(); return new Promise((r) => this.server.close(() => r())); }
}

// ============================================================ machine-agent CLI (plugin mode)
function cli(argv, env, { stdin, cwd, timeout = 60000 } = {}) {
  return new Promise((resolve) => {
    const t0 = Date.now();
    const ch = spawn(process.execPath, [BIN, ...argv], { env, cwd: cwd || os.tmpdir() });
    let out = ''; let err = '';
    ch.stdout.on('data', (c) => (out += c)); ch.stderr.on('data', (c) => (err += c));
    const timer = setTimeout(() => { try { ch.kill('SIGKILL'); } catch (_) {} }, timeout);
    ch.on('close', (code) => { clearTimeout(timer); resolve({ code, out, err, ms: Date.now() - t0 }); });
    ch.stdin.end(stdin || '');
  });
}
// "clean one-line error": exit 1, a single stderr line, no stack frames, nothing that looks like a JS error dump
function cleanError(r) {
  const lines = r.err.split('\n').filter((l) => l.trim());
  const problems = [];
  if (r.code !== 1) problems.push(`exit ${r.code}`);
  if (lines.length !== 1) problems.push(`${lines.length} stderr lines`);
  if (/\n\s+at .+\(.+:\d+:\d+\)|\n\s+at .+:\d+:\d+|node:internal|TypeError|ReferenceError|ECONNREFUSED|UND_ERR|\[object Object\]|undefined/.test('\n' + r.err)) problems.push('stack trace / raw error text');
  return { ok: problems.length === 0, problems, line: (lines[0] || '').slice(0, 160) };
}

// ============================================================ project generator + edit model (scale / chaos)
// 3 kinds of files, every edit adds exactly one unique token that must survive forever:
//  own    — only one session ever writes it
//  region — shared hot file, every session inserts lines in its OWN region (clean diff3 merge expected)
//  line   — shared hot file, every session appends to the SAME line (true conflict -> AI merge expected)
function makeProject(dir, { files = 300, sessions = 20, regionFiles = 8, lineFiles = 4 }) {
  const layout = { own: [], region: [], line: [], all: [] };
  const areas = ['apps/web/src/components', 'apps/web/src/pages/admin', 'apps/api/src/routes/v1', 'packages/core/lib/util', 'packages/ui/src/forms/fields', 'docs/guides'];
  for (let i = 0; i < files; i++) {
    const area = areas[i % areas.length];
    let rel; let body;
    if (i < regionFiles) {
      rel = `${area}/hot-region-${i}.js`;
      const l = [`// hot file ${i}: every session owns a region`];
      for (let s = 0; s < sessions; s++) l.push(`//== region S${String(s).padStart(2, '0')} ==`, `// pad S${s} a`, `// pad S${s} b`, `// pad S${s} c`);
      body = l.join('\n') + '\n';
      layout.region.push(rel);
    } else if (i < regionFiles + lineFiles) {
      rel = `${area}/hot-line-${i}.js`;
      body = `// hot line file ${i}\n// pad a\n// pad b\nHOT: \n// pad c\n// pad d\n`;
      layout.line.push(rel);
    } else {
      rel = `${area}/m${i % 4}/file-${String(i).padStart(3, '0')}.js`;
      const l = [`// own file ${i}`, `export const id = ${i};`, '// @begin'];
      for (let k = 0; k < 14; k++) l.push(`const v${k} = ${k}; // filler ${i}-${k}`);
      l.push('// @end');
      body = l.join('\n') + '\n';
      layout.own.push(rel);
    }
    layout.all.push(rel);
    const abs = path.join(dir, ...rel.split('/'));
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, body);
  }
  return layout;
}
// Each returns the new content or null when the file is not editable right now (missing / marker not found = "Edit failed, retry").
const edits = {
  own(text, token, rnd) {
    if (text == null || !text.includes('// @begin')) return null;
    const lines = text.split('\n');
    if (rnd.chance(0.5)) {
      const i = lines.indexOf('// @begin');
      lines.splice(i + 1 + rnd.int(0, 3), 0, `// note ${token}`);
    } else {
      const idx = lines.map((l, i) => (/^const v\d+ = /.test(l) ? i : -1)).filter((i) => i >= 0);
      if (!idx.length) return null;
      const i = rnd.pick(idx);
      lines[i] = `${lines[i]} ${token}`;
    }
    return lines.join('\n');
  },
  region(text, token, sessionIdx) {
    if (text == null) return null;
    const marker = `//== region S${String(sessionIdx).padStart(2, '0')} ==`;
    const lines = text.split('\n');
    const i = lines.indexOf(marker);
    if (i < 0) return null;
    lines.splice(i + 1, 0, `S${sessionIdx} ${token}`);
    return lines.join('\n');
  },
  line(text, token) {
    if (text == null) return null;
    const lines = text.split('\n');
    const i = lines.findIndex((l) => l.startsWith('HOT:'));
    if (i < 0) return null;
    lines[i] = `${lines[i].replace(/\s+$/, '')} ${token}`.replace(/^HOT:(\S)/, 'HOT: $1');
    return lines.join('\n');
  },
};

function mkTmp(prefix) { return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix))); }
function rmTmp(dir) { if (process.env.SIM_KEEP) { console.log('kept: ' + dir); return; } try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) {} }

module.exports = {
  REPO, BIN, SEED, selfLag, makeRng, sleep, waitFor, freePort, sha1, pct, fmt, latLine, request, post, get, ctxOf, decisionOf, keepAlive,
  Report, Child, Person, Probe, Proxy, startHub, startLatencyTracker, killAllChildren, walkTree, diffTrees, converge, pingPong, MARKER_RE, neverSync,
  TOKEN_RE, tokensIn, allTokens, startMockAI, unionMerge, cli, cleanError, makeProject, edits, mkTmp, rmTmp,
};
