'use strict';
// kopa hook <Event> [--port N] — command-hook shim (used for SessionStart, which doesn't support http hooks).
// Reads the hook JSON from stdin, POSTs it to the local daemon, prints the reply. Always exits 0, never prints errors.
// Keep it light: only core modules (home.js uses core modules only).
const http = require('http');
const fs = require('fs');
const home = require('./home');
const upgrade = require('./upgrade');

const TIMEOUT_MS = 1500;
// The SessionStart command hook is killed after 8 s (plugin/hooks/hooks.json). Everything here, including a
// replacement of an older agent, has to be over well before that.
const HOOK_DEADLINE_MS = 6300;

// {port, plugin, found}: legacy projects (kopa init) carry their own hookPort; plugin-mode projects and
// everything else use the machine agent's fixed port.
function locate(startDir) {
  const found = home.findProject(startDir);
  if (found && found.cfg.mode !== 'plugin' && found.cfg.hookPort) return { port: Number(found.cfg.hookPort), plugin: false, found: true };
  return { port: home.agentPort(), plugin: true, found: !!(found && found.cfg.mode === 'plugin') };
}

function postHook(port, event, body) {
  return new Promise((resolve) => {
    const req = http.request({
      host: '127.0.0.1', port, path: `/kopa-hook/${event}`, method: 'POST',
      headers: { 'content-type': 'application/json', 'content-length': body.length },
    }, (res) => {
      let b = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { b += c; });
      res.on('end', () => resolve({ up: true, body: res.statusCode === 200 ? b : '' }));
      res.on('error', () => resolve({ up: true, body: '' }));
    });
    req.setTimeout(TIMEOUT_MS, () => { req.destroy(); resolve({ up: true, body: '' }); });
    req.on('error', (e) => resolve({ up: !(e && (e.code === 'ECONNREFUSED' || e.code === 'ECONNRESET')), body: '' }));
    req.end(body);
  });
}

function readStdin(ms) {
  return new Promise((resolve) => {
    let data = '';
    let done = false;
    const end = () => { if (!done) { done = true; resolve(data); } };
    try {
      process.stdin.setEncoding('utf8');
      process.stdin.on('data', (c) => { data += c; });
      process.stdin.on('end', end);
      process.stdin.on('error', end);
    } catch (_) { end(); }
    setTimeout(end, ms).unref();
  });
}

async function run(args = {}) {
  const finish = (out) => {
    if (out) process.stdout.write(out);
    process.exitCode = 0;
  };
  try {
    const event = String((args._ || [])[0] || (typeof args.ensure === 'string' ? args.ensure : '') || 'SessionStart').replace(/[^A-Za-z]/g, '');
    const raw = await readStdin(1000);
    let payload = null;
    try { payload = raw ? JSON.parse(raw) : {}; } catch (_) { payload = null; }
    const cwd = payload && typeof payload.cwd === 'string' ? payload.cwd : process.cwd();
    const loc = locate(cwd);
    const port = Number(args.port) || loc.port;
    if (!port || !payload) return finish('');
    const body = Buffer.from(JSON.stringify(payload));
    // --ensure: an agent started by an OLDER plugin version is still running -> replace it with this version
    // first, so the hook below is already answered by the new code. Fail open: on any trouble the old agent
    // answers as before.
    let upgraded = null;
    if (args.ensure && loc.plugin) {
      try {
        const budget = Math.min(4500, HOOK_DEADLINE_MS - TIMEOUT_MS - process.uptime() * 1000);
        if (budget >= 300) {
          const up = await upgrade.ensureCurrent(port, { budgetMs: budget, spawnIfDown: false, who: 'hook' });
          upgraded = up.replaced;
        }
      } catch (_) { upgraded = null; }
    }
    let r = await postHook(port, event, body);
    // --ensure: the machine agent is not running -> start it (only for folders that are kopa projects), retry
    if (!r.up && args.ensure && loc.plugin && loc.found) {
      const wait = Math.min(2500, HOOK_DEADLINE_MS - TIMEOUT_MS - process.uptime() * 1000);
      if (wait >= 300 && (await home.ensureAgent(port, wait))) r = await postHook(port, event, body);
    }
    const out = r.body;
    let json = null;
    try { json = out ? JSON.parse(out) : null; } catch (_) { json = null; }
    if (upgraded) {
      // the human sees one line about it, in front of whatever the agent itself wants to say
      if (!json || typeof json !== 'object' || Array.isArray(json)) json = {};
      const line = upgrade.notice(upgraded.from, upgraded.to);
      json.systemMessage = json.systemMessage ? `${line}\n${json.systemMessage}` : line;
    }
    return finish(json && typeof json === 'object' && !Array.isArray(json) && Object.keys(json).length ? JSON.stringify(json) : '');
  } catch (_) {
    return finish('');
  }
}

module.exports = { run };
