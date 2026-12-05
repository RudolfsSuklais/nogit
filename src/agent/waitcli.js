'use strict';
// kopa wait — runs as an `asyncRewake` Stop hook: sits in the background while a Claude session is idle and
// long-polls the local kopa agent. When something arrives for that session (a message, a conflict notice) it
// prints the text to stderr and exits 2, which makes Claude Code wake the idle session with that text.
// In every other case (session active again, ended, agent gone, not a kopa project) it exits 0 silently.
// Core modules only: this starts after every turn of every session.
const http = require('http');
const crypto = require('crypto');
const home = require('./home');

const MAX_MS = Number(process.env.KOPA_WAIT_MAX_MS) || 11.5 * 3600 * 1000; // below the hook's own timeout
const POLL_TIMEOUT_MS = 70000; // the agent answers {again:true} after ~25 s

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

function poll(port, body) {
  return new Promise((resolve) => {
    const data = Buffer.from(JSON.stringify(body));
    const req = http.request({
      host: '127.0.0.1', port, path: '/kopa-wait', method: 'POST', agent: false,
      headers: { 'content-type': 'application/json', 'content-length': data.length },
    }, (res) => {
      let b = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { b += c; });
      res.on('end', () => {
        let j = null;
        try { j = b ? JSON.parse(b) : null; } catch (_) { j = null; }
        resolve(res.statusCode === 200 && j && typeof j === 'object' ? j : { wake: false, why: 'bad-reply' });
      });
      res.on('error', () => resolve({ retry: true }));
    });
    req.setTimeout(POLL_TIMEOUT_MS, () => { req.destroy(); resolve({ again: true }); });
    req.on('error', (e) => resolve(e && e.code === 'ECONNREFUSED' ? { down: true } : { retry: true }));
    req.end(data);
  });
}

// Resolves the process exit code: 2 = wake Claude (text already on stderr), 0 = nothing.
async function run(args = {}) {
  try {
    const raw = await readStdin(1000);
    let p = null;
    try { p = raw ? JSON.parse(raw) : null; } catch (_) { p = null; }
    if (!p || typeof p !== 'object' || !p.session_id || p.agent_id) return 0;
    const cwd = typeof p.cwd === 'string' ? p.cwd : process.cwd();
    const found = home.findProject(cwd);
    if (!found) return 0;
    const legacy = found.cfg.mode !== 'plugin' && found.cfg.hookPort;
    const port = Number(args.port) || (legacy ? Number(found.cfg.hookPort) : home.agentPort());
    const body = { session_id: p.session_id, cwd, transcript_path: p.transcript_path, waitId: crypto.randomBytes(6).toString('hex'), first: true };
    const t0 = Date.now();
    let errors = 0;
    let contact = false;
    let revived = false;
    while (Date.now() - t0 < MAX_MS) {
      const r = await poll(port, body);
      if (r.down) {
        // never reached it: kopa is simply not running. Lost it mid-wait: it crashed, bring it back once.
        if (contact && !legacy && !revived) { revived = true; if (await home.ensureAgent(port, 3000)) continue; }
        return 0;
      }
      if (!r.retry) { contact = true; body.first = false; }
      if (r.wake && typeof r.text === 'string' && r.text) {
        await new Promise((res) => process.stderr.write(r.text + '\n', res));
        return 2;
      }
      if (r.again) { errors = 0; continue; }
      if (r.retry) {
        // the agent restarted or the socket dropped: try a few times, then give up quietly
        if (++errors > 5) return 0;
        await new Promise((res) => setTimeout(res, 400 * errors));
        continue;
      }
      return 0;
    }
    return 0;
  } catch (_) {
    return 0;
  }
}

module.exports = { run };
