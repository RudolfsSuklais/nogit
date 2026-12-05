'use strict';
// ~/.kopa (machine-wide state of the plugin-mode agent). Core modules only: also loaded by the fast hook shim.
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { spawn } = require('child_process');

const DEFAULT_AGENT_PORT = 4546;

function kopaHome() {
  return process.env.KOPA_HOME ? path.resolve(process.env.KOPA_HOME) : path.join(os.homedir(), '.kopa');
}
function statePath() { return path.join(kopaHome(), 'agent.json'); }

function readState() {
  try {
    const s = JSON.parse(fs.readFileSync(statePath(), 'utf8'));
    return s && typeof s === 'object' ? s : {};
  } catch (_) { return {}; }
}

function writeState(state) {
  fs.mkdirSync(kopaHome(), { recursive: true });
  const tmp = statePath() + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2) + '\n', { mode: 0o600 });
  try { fs.renameSync(tmp, statePath()); } catch (_) { fs.writeFileSync(statePath(), JSON.stringify(state, null, 2) + '\n'); }
}

// Saved UI language for this computer ('lv' | 'en'), or null when not set. Stored in ~/.kopa/agent.json.
function readLang() {
  const v = String(readState().lang || '').toLowerCase();
  return v === 'lv' || v === 'en' ? v : null;
}
function writeLang(v) {
  v = String(v || '').toLowerCase();
  if (v !== 'lv' && v !== 'en') return null;
  const st = readState();
  st.lang = v;
  writeState(st);
  return v;
}

// Port of the machine agent: explicit > env > what the running/last agent used > default.
function agentPort(explicit) {
  const n = Number(explicit) || Number(process.env.KOPA_PORT) || Number(readState().port) || DEFAULT_AGENT_PORT;
  return Number.isInteger(n) && n > 0 && n < 65536 ? n : DEFAULT_AGENT_PORT;
}

// Walk up from dir to a folder with .kopa/config.json. Returns {root, cfg} or null.
function findProject(dir) {
  if (!dir || typeof dir !== 'string') return null;
  let cur = path.resolve(dir);
  for (let i = 0; i < 64; i++) {
    try {
      const cfg = JSON.parse(fs.readFileSync(path.join(cur, '.kopa', 'config.json'), 'utf8'));
      if (cfg && typeof cfg === 'object') return { root: cur, cfg };
    } catch (_) {}
    const up = path.dirname(cur);
    if (up === cur) break;
    cur = up;
  }
  return null;
}

function request(port, method, urlPath, body, { timeoutMs = 3000, headers } = {}) {
  return new Promise((resolve) => {
    const data = body == null ? null : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));
    const h = Object.assign({}, headers);
    if (data) { h['content-type'] = 'application/json'; h['content-length'] = data.length; }
    const req = http.request({ host: '127.0.0.1', port, path: urlPath, method, headers: h }, (res) => {
      let b = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { b += c; });
      res.on('end', () => {
        let json = null;
        try { json = b ? JSON.parse(b) : null; } catch (_) { json = null; }
        resolve({ ok: res.statusCode === 200, status: res.statusCode, text: b, json });
      });
      res.on('error', () => resolve({ ok: false, status: 0, text: '', json: null }));
    });
    req.setTimeout(timeoutMs, () => { req.destroy(); });
    req.on('error', (e) => resolve({ ok: false, status: 0, text: '', json: null, error: e && e.code }));
    req.end(data || undefined);
  });
}

// What the agent on `port` says about itself: {kopa, version, built, pid, ready?} or null when nothing
// (or something that is not kopa) answers. Unauthenticated and localhost-only, a few ms.
async function pingInfo(port, timeoutMs = 700) {
  const r = await request(port, 'GET', '/kopa-ctl/ping', null, { timeoutMs });
  return r.ok && r.json && r.json.kopa === true ? r.json : null;
}
async function ping(port, timeoutMs = 700) {
  return !!(await pingInfo(port, timeoutMs));
}

// A full plugin copy (not the single-file MCP copy ~/.kopa/kopa.cjs) may run the agent even from inside
// ~/.kopa: `nogit update` installs to ~/.kopa/plugin and restarts the agent from there.
function isAgentScript(file) {
  if (!file) return false;
  const home = kopaHome();
  const f = path.resolve(file);
  return !f.startsWith(home + path.sep) || f.startsWith(path.join(home, 'plugin') + path.sep);
}

// Which script should a freshly spawned agent run? Normally ourselves; a copy living in ~/.kopa
// (used by the desktop-app MCP entry) defers to the script the agent last ran from (the plugin bundle).
function agentScript() {
  const self = process.argv[1] ? path.resolve(process.argv[1]) : null;
  if (self && isAgentScript(self)) return self;
  const prev = readState().script;
  if (prev && fs.existsSync(prev)) return prev;
  return self;
}

// script: run this bundle instead of our own (nogit update). takeover: the new agent replaces an OLDER
// agent that still holds the port (see machine.js); without it a second agent just exits.
function spawnAgent(port, { script, takeover } = {}) {
  script = script || agentScript();
  if (!script) return false;
  try {
    const env = Object.assign({}, process.env);
    if (port) env.KOPA_PORT = String(port);
    const argv = [script, 'agent'];
    if (takeover) argv.push('--takeover');
    const ch = spawn(process.execPath, argv, { detached: true, stdio: 'ignore', windowsHide: true, env });
    ch.on('error', () => {});
    ch.unref();
    return true;
  } catch (_) { return false; }
}

// One line into ~/.kopa/agent.log from a CLI or hook process (never throws).
function logLine(who, text) {
  try {
    fs.mkdirSync(kopaHome(), { recursive: true });
    fs.appendFileSync(path.join(kopaHome(), 'agent.log'), `${new Date().toISOString()} [${who}] ${text}\n`);
  } catch (_) {}
}

// Make sure the machine agent answers on `port`; spawn it detached if not. Resolves true/false.
async function ensureAgent(port, waitMs = 5000) {
  if (await ping(port)) return true;
  if (!spawnAgent(port)) return false;
  const t0 = Date.now();
  while (Date.now() - t0 < waitMs) {
    await new Promise((r) => setTimeout(r, 80));
    if (await ping(port, 400)) return true;
  }
  return false;
}

module.exports = {
  DEFAULT_AGENT_PORT, kopaHome, statePath, readState, writeState, agentPort, findProject, request, ping, pingInfo,
  ensureAgent, spawnAgent, agentScript, isAgentScript, logLine, readLang, writeLang,
};
