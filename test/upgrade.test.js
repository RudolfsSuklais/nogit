'use strict';
process.env.KOPA_NO_SELF_UPDATE = '1'; // agents here run from a fake plugin cache that holds newer versions: no self-update hand-overs mid-test (test/selfupdate.test.js covers that)
process.env.KOPA_LANG = 'lv';
process.env.KOPA_TELEMETRY = '0'; // tests never send usage numbers (test/telemetry.test.js covers it)
process.env.KOPA_CONFLICTS = process.env.KOPA_CONFLICTS || 'ask'; // these tests were written for the "ask" default; the team lead has its own test
// Agent upgrade: an agent started by an older plugin version is replaced by newer code, the tunnel address
// survives, versions are reported truthfully. Run: node test/upgrade.test.js
// Real detached agent processes, each "computer" with its own KOPA_HOME and random ports.
// Plugin versions are simulated the way Claude Code installs them: <cache>/<version>/dist/kopa.cjs with a
// version.json next to it (the kopa.cjs here is a one-line wrapper around bin/kopa.js).
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { spawn, spawnSync } = require('child_process');
const WebSocket = require('ws');

let failed = 0; let total = 0;
function ok(cond, name, extra) { total++; if (!cond) failed++; console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${extra ? '  ' + extra : ''}`); }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, timeout = 3000, step = 20) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeout) { try { const v = await fn(); if (v) return v; } catch (_) {} await sleep(step); }
  return null;
}
function freePort() { return new Promise((res) => { const s = http.createServer(); s.listen(0, () => { const p = s.address().port; s.close(() => res(p)); }); }); }
function req(port, method, p, body, headers) {
  return new Promise((res) => {
    const data = body == null ? null : Buffer.from(JSON.stringify(body));
    const h = Object.assign({}, headers);
    if (data) { h['content-type'] = 'application/json'; h['content-length'] = data.length; }
    const r = http.request({ host: '127.0.0.1', port, path: p, method, agent: false, headers: h }, (resp) => {
      let b = ''; resp.on('data', (c) => (b += c)); resp.on('end', () => {
        let j = null; try { j = b ? JSON.parse(b) : {}; } catch (_) { j = { _raw: b }; }
        res({ status: resp.statusCode, json: j });
      });
    });
    r.on('error', (e) => res({ status: 0, json: null, error: e.code }));
    r.end(data || undefined);
  });
}
const read = (f) => { try { return fs.readFileSync(f, 'utf8'); } catch (_) { return null; } };
const readJson = (f) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch (_) { return null; } };
const BIN = path.resolve(__dirname, '..', 'bin', 'kopa.js');

// a zombie (killed, not reaped yet) counts as dead
function isAlive(pid) {
  if (!pid) return false;
  try { process.kill(pid, 0); } catch (e) { return !!(e && e.code === 'EPERM'); }
  if (process.platform === 'linux') {
    const st = read(`/proc/${pid}/stat`);
    if (st && /\)\s+Z\s/.test(st)) return false;
  }
  return true;
}

function run(script, argv, env, { stdin, cwd } = {}) {
  return new Promise((resolve) => {
    const t0 = Date.now();
    const ch = spawn(process.execPath, [script, ...argv], { env, cwd: cwd || os.tmpdir() });
    let out = ''; let err = '';
    ch.stdout.on('data', (c) => (out += c)); ch.stderr.on('data', (c) => (err += c));
    ch.on('close', (code) => resolve({ code, out, err, ms: Date.now() - t0 }));
    ch.stdin.end(stdin || '');
  });
}

const homes = [];
const strays = new Set(); // fake cloudflared pids seen during the run
function cleanup() {
  for (const h of homes) {
    try { const pid = Number(fs.readFileSync(path.join(h, 'agent.pid'), 'utf8')); if (pid) process.kill(pid, 'SIGKILL'); } catch (_) {}
    try { const st = JSON.parse(fs.readFileSync(path.join(h, 'agent.json'), 'utf8')); if (st.tunnel && st.tunnel.pid) strays.add(st.tunnel.pid); } catch (_) {}
  }
  for (const pid of strays) { try { process.kill(pid, 'SIGKILL'); } catch (_) {} }
}

// A hub that is not ours: just enough for `kopa join` + `kopa status`, with a version in its welcome frame.
function startFakeHub(version) {
  return new Promise((resolve) => {
    const state = { sessions: [], claims: [], online: [], settings: { conflictMode: 'ask' } };
    const srv = http.createServer((q, s) => {
      const u = new URL(q.url, 'http://x');
      const send = (code, obj) => { s.writeHead(code, { 'content-type': 'application/json' }); s.end(JSON.stringify(obj)); };
      if (u.pathname === '/health') return send(200, { ok: true, project: 'cits-hub' });
      if (u.pathname === '/api/state') return send(200, { project: 'cits-hub', state, events: [], settings: state.settings });
      return send(404, {});
    });
    const wss = new WebSocket.Server({ server: srv, path: '/ws' });
    wss.on('connection', (ws) => {
      const welcome = { t: 'welcome', project: 'cits-hub', you: {}, state, events: [], settings: state.settings, manifest: [], deleted: [] };
      if (version) welcome.version = version;
      ws.send(JSON.stringify(welcome));
      ws.on('message', (d) => { try { if (JSON.parse(d.toString()).t === 'ping') ws.send(JSON.stringify({ t: 'pong' })); } catch (_) {} });
    });
    srv.listen(0, '127.0.0.1', () => resolve({ port: srv.address().port, close: () => { for (const c of wss.clients) c.terminate(); wss.close(); srv.close(); } }));
  });
}

async function main() {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'kopa-upgrade-')));

  // ---------- version order (unit) ----------
  {
    const up = require('../src/agent/upgrade.js');
    const v = (version, built) => ({ version, built: built || null });
    ok(up.cmp(v('0.2.2'), v('0.2.5')) < 0 && up.cmp(v('0.2.10'), v('0.2.9')) > 0 && up.cmp(v('1.0.0'), v('0.9.9')) > 0 && up.cmp(v('0.2.4'), v('0.2.4')) === 0,
      'version order is numeric per part (0.2.10 > 0.2.9)');
    ok(up.cmp(v('0.2.4', '2026-12-04T18:00:00Z'), v('0.2.4', '2026-12-04T19:00:00Z')) < 0 && up.cmp(v('0.2.4'), v('0.2.4', '2026-12-04T19:00:00Z')) === 0 &&
      up.cmp(v('0.2.5', '2026-01-01T00:00:00Z'), v('0.2.4', '2026-12-04T19:00:00Z')) > 0,
      'equal versions: the build time decides, and only when both have one (source vs bundle = same)');
    ok(up.cmp(v('0.2.5'), {}) > 0 && up.cmp(v('0.2.5'), null) > 0 && up.cmp(v('0.2.5'), v('nonsense')) > 0 && up.cmp({}, v('0.0.1')) < 0, 'an agent that reports no (or an unreadable) version counts as older');
    ok(up.notice(v('0.2.2'), v('0.2.5')) === 'kopa atjaunināts 0.2.2 → 0.2.5' &&
      up.notice(v('0.2.5', '2026-12-04T18:20:00Z'), v('0.2.5', '2026-12-04T19:40:00Z')) === 'kopa atjaunināts 0.2.5 (2026-12-04 18:20) → 0.2.5 (2026-12-04 19:40)',
      'the one-line message', up.notice(v('0.2.2'), v('0.2.5')));
  }

  // ---------- fixtures ----------
  // a plugin install of a given version, exactly where Claude Code would put it
  const cache = path.join(tmp, 'claude', 'plugins', 'cache', 'kopa-tools', 'kopa');
  function plugin(version, built) {
    const dist = path.join(cache, version, 'dist');
    fs.mkdirSync(dist, { recursive: true });
    fs.writeFileSync(path.join(dist, 'kopa.cjs'), `require(${JSON.stringify(BIN)});\n`);
    fs.writeFileSync(path.join(dist, 'version.json'), JSON.stringify({ version, built: built || '2026-12-04T19:00:00Z' }));
    return path.join(dist, 'kopa.cjs');
  }
  const V2 = plugin('0.2.2', '2026-12-04T17:00:00Z');
  const V5 = plugin('0.2.5', '2026-12-04T19:40:00Z');
  const V6 = plugin('0.2.6', '2026-12-05T10:00:00Z');

  // fake cloudflared: prints a quick-tunnel address (a new one on every start, like the real thing) and stays alive
  const fakeCf = path.join(tmp, 'cloudflared-fake.js');
  fs.writeFileSync(fakeCf, [
    '#!/usr/bin/env node',
    "if (process.argv[2] === '--version') { console.log('cloudflared version fake'); process.exit(0); }",
    "const id = require('crypto').randomBytes(5).toString('hex');",
    "console.error('2026-12-04T19:00:00Z INF Requesting new quick Tunnel on trycloudflare.com...');",
    "setTimeout(() => console.error('2026-12-04T19:00:01Z INF |  https://fake-' + id + '.trycloudflare.com  |'), 150);",
    'setInterval(() => {}, 1000);',
    '',
  ].join('\n'), { mode: 0o755 });

  const baseEnv = Object.assign({}, process.env, { KOPA_AI: 'off', KOPA_CLOUDFLARED: fakeCf });
  for (const k of ['CLAUDE_PLUGIN_ROOT', 'KOPA_NO_TUNNEL', 'KOPA_HOME', 'KOPA_PORT', 'KOPA_HUB_PORT', 'KOPA_NO_AUTO_UPGRADE', 'KOPA_TUNNEL_PROBE', 'KOPA_UPDATE_URL']) delete baseEnv[k];
  const mk = async (name, extra) => {
    const h = path.join(tmp, 'home-' + name); homes.push(h);
    const port = await freePort();
    return { home: h, port, env: Object.assign({}, baseEnv, { KOPA_HOME: h, KOPA_PORT: String(port) }, extra) };
  };
  const ping = async (m) => (await req(m.port, 'GET', '/kopa-ctl/ping')).json;
  const agentStatus = async (m, script, cwd) => JSON.parse((await run(script, ['agent-status', '--no-spawn', '--cwd', cwd], m.env)).out);
  const hookIn = (sid, dir) => JSON.stringify({ session_id: sid, transcript_path: path.join(tmp, sid + '.jsonl'), cwd: dir, permission_mode: 'default', hook_event_name: 'SessionStart', source: 'startup' });

  // anna hosts (hub + tunnel), janis is a guest on another "computer"
  const hubPort = await freePort();
  // the "does the address still answer" check goes to the hub itself (the fake address resolves nowhere)
  const R = await mk('anna', { KOPA_HUB_PORT: String(hubPort), KOPA_TUNNEL_PROBE: `http://127.0.0.1:${hubPort}` });
  const E = await mk('janis', { KOPA_NO_TUNNEL: '1' });
  const A = path.join(tmp, 'anna-proj'); const B = path.join(tmp, 'janis-proj');
  fs.mkdirSync(A); fs.mkdirSync(B);
  fs.writeFileSync(path.join(A, 'index.html'), '<h1>sveiki</h1>\n');

  // ---------- an agent started by the OLD plugin version ----------
  let r = await run(V2, ['start', '--cwd', A, '--name', 'anna', '--json'], R.env);
  let j = JSON.parse(r.out);
  const link0 = j.link; const url0 = j.hubPublic; const token0 = j.token;
  const old = await ping(R);
  let st = await agentStatus(R, V2, A);
  const cf0 = st.hub.tunnelPid; strays.add(cf0);
  ok(r.code === 0 && old.version === '0.2.2' && /^https:\/\/fake-[0-9a-f]+\.trycloudflare\.com$/.test(url0 || '') && link0 === `${url0}/?token=${token0}` && isAlive(cf0) && !j.upgraded,
    'old plugin 0.2.2 starts the agent, hub and tunnel', `agent pid ${old.pid} · cloudflared pid ${cf0} · ${url0}`);
  ok(st.script === V2 && readJson(path.join(R.home, 'agent.json')).script === V2, 'agent.json points at the 0.2.2 bundle');
  const rec0 = readJson(path.join(R.home, 'agent.json')).tunnel;
  ok(!!rec0 && rec0.pid === cf0 && rec0.url === url0 && rec0.port === hubPort && rec0.startedAt > 0 && fs.existsSync(path.join(R.home, 'tunnel.log')) && read(path.join(R.home, 'tunnel.log')).includes(url0),
    'tunnel {pid, url, port, startedAt} recorded in agent.json; cloudflared writes to ~/.kopa/tunnel.log');
  r = await run(BIN, ['join', `http://127.0.0.1:${hubPort}/?token=${token0}&invite=janis`, '--cwd', B], E.env);
  ok(r.code === 0 && read(path.join(B, 'index.html')) === '<h1>sveiki</h1>\n', 'teammate joined (files arrived)');

  // ---------- same version / older caller: the agent is left alone ----------
  r = await run(V2, ['hook', 'SessionStart', '--ensure'], R.env, { stdin: hookIn('sess-a0', A) });
  let hj = JSON.parse(r.out);
  ok(r.code === 0 && (await ping(R)).pid === old.pid && !/atjaunināts/.test(r.out) && /edit this project live/.test(hj.hookSpecificOutput.additionalContext), 'same version on SessionStart: agent untouched, no message', `${r.ms} ms`);

  // ---------- Claude Code restarts with plugin 0.2.5: SessionStart replaces the 0.2.2 agent ----------
  fs.writeFileSync(path.join(A, 'before.txt'), 'written before the upgrade\n');
  await waitFor(() => read(path.join(B, 'before.txt')) != null, 3000);
  r = await run(V5, ['hook', 'SessionStart', '--ensure'], R.env, { stdin: hookIn('sess-a1', A) });
  hj = null; try { hj = JSON.parse(r.out); } catch (_) {}
  const now5 = await ping(R);
  ok(r.code === 0 && r.err === '' && !!now5 && now5.version === '0.2.5' && now5.pid !== old.pid && !isAlive(old.pid), 'newer caller (SessionStart --ensure): the 0.2.2 agent is replaced by 0.2.5', `${r.ms} ms · pid ${old.pid} → ${now5 && now5.pid}`);
  ok(r.ms < 6500, 'replacement fits well inside the 8 s hook timeout', `${r.ms} ms`);
  ok(!!hj && typeof hj.systemMessage === 'string' && hj.systemMessage.split('\n')[0] === 'kopa atjaunināts 0.2.2 → 0.2.5' && /^kopa[^\n]*: pieslēgts projektam anna-proj/.test(hj.systemMessage.split('\n')[1] || ''),
    'the human sees one line, merged with the agent\'s own systemMessage', hj && JSON.stringify(hj.systemMessage));
  ok(!!hj && !!hj.hookSpecificOutput && /edit this project live/.test(hj.hookSpecificOutput.additionalContext) && !/not connected/.test(hj.hookSpecificOutput.additionalContext), 'the SessionStart briefing is already answered by the new agent');
  st = await agentStatus(R, V5, A);
  const state5 = readJson(path.join(R.home, 'agent.json'));
  ok(st.version === '0.2.5' && st.script === V5 && state5.script === V5 && st.replaced && st.replaced.version === '0.2.2', 'the new agent runs the caller\'s script, not the stale path from agent.json', st.script);
  ok(st.projects.length === 1 && st.projects[0] === A && st.project && st.project.role === 'host' && st.project.connected === true && st.hub && st.hub.port === hubPort && st.hub.token === token0,
    'projects and hub restored (same port and token)');
  ok(st.hub.hubPublic === url0 && st.hub.tunnelPid === cf0 && st.hub.tunnelKept === true && isAlive(cf0) && st.project.link === link0,
    'tunnel reused across the replacement: same address, same cloudflared process', `${st.hub.hubPublic} · pid ${st.hub.tunnelPid}`);
  fs.writeFileSync(path.join(A, 'after.txt'), 'written after the upgrade\n');
  ok(!!(await waitFor(() => read(path.join(B, 'after.txt')) === 'written after the upgrade\n', 8000)), 'the teammate reconnects by himself and keeps syncing');
  ok(!!(await waitFor(() => read(path.join(R.home, 'agent.pid')) === String(now5.pid), 3000)), 'agent.pid names the new agent');
  const log = read(path.join(R.home, 'agent.log')) || '';
  ok(/\[hook\] fona process 0\.2\.2 .* ir vecāks par 0\.2\.5/.test(log) && /nomainu vecāku aģentu 0\.2\.2/.test(log) && /tunelis paliek darboties/.test(log) && /tunelis saglabāts/.test(log), 'agent.log tells the story');

  // ---------- never a downgrade, no ping-pong ----------
  r = await run(V5, ['hook', 'SessionStart', '--ensure'], R.env, { stdin: hookIn('sess-a2', A) });
  ok((await ping(R)).pid === now5.pid && !/atjaunināts/.test(r.out), 'same version again: untouched');
  r = await run(V2, ['hook', 'SessionStart', '--ensure'], R.env, { stdin: hookIn('sess-a3', A) });
  const r2 = await run(V2, ['link', '--cwd', A], R.env);
  ok((await ping(R)).pid === now5.pid && (await ping(R)).version === '0.2.5' && !/atjaunināts/.test(r.out + r2.out + r2.err) && r2.out.trim() === link0, 'an OLDER plugin (another project) talks to the newer agent and leaves it alone');
  r = await req(R.port, 'POST', '/kopa-ctl/stop', { keepTunnel: true, ifOlderThan: { version: '0.2.5', built: '2026-12-04T19:40:00Z' } }, { 'x-kopa-ctl': state5.ctlToken });
  await sleep(150);
  ok(r.json && r.json.stopped === false && (await ping(R)).pid === now5.pid, 'the agent itself refuses a takeover by a version that is not newer');

  // ---------- truthful versions in `kopa status` ----------
  r = await run(V5, ['status'], R.env, { cwd: A });
  ok(r.code === 0 && /^kopa · anna-proj · .*· v0\.2\.5\n/.test(r.out) && !/ ! /.test(r.out), '`kopa status`: versions agree, no warning', r.out.split('\n')[0]);
  r = await run(V2, ['status'], R.env, { cwd: A });
  ok(r.code === 0 && /^kopa · anna-proj · .*· v0\.2\.5\n/.test(r.out) && /\n {2}! Šī Claude sesija lieto vecāku kopa 0\.2\.2, fona process ir 0\.2\.5: ieraksti \/nogit:update un atver Claude no jauna\.\n/.test(r.out),
    '`kopa status` from an older plugin: shows the RUNNING agent\'s version + one warning line', '\n' + r.out);
  r = await run(V2, ['status', '--json'], R.env, { cwd: A });
  j = JSON.parse(r.out);
  ok(j.versions && j.versions.cli.version === '0.2.2' && j.versions.agent.version === '0.2.5' && j.versions.warnings.length === 1 && Array.isArray(j.state.sessions), '`kopa status --json` carries the same under "versions"');

  // ---------- a CLI command of a newer version replaces the agent too, and says so ----------
  r = await run(V6, ['start', '--cwd', A, '--json'], R.env);
  j = JSON.parse(r.out);
  const now6 = await ping(R);
  ok(r.code === 0 && now6.version === '0.2.6' && now6.pid !== now5.pid && j.upgraded && j.upgraded.message === 'kopa atjaunināts 0.2.5 → 0.2.6' && j.link === link0 && j.hubPublic === url0,
    '`kopa start --json` from 0.2.6: agent replaced, "upgraded" in the JSON, same link', `${r.ms} ms`);
  st = await agentStatus(R, V6, A);
  ok(st.hub.tunnelPid === cf0 && isAlive(cf0) && st.script === V6, 'second replacement: still the same tunnel');
  // text output: the line comes first
  await run(V6, ['stop'], R.env);
  ok(!!(await waitFor(() => !isAlive(cf0), 3000)) && !readJson(path.join(R.home, 'agent.json')).tunnel && (await ping(R)) == null, 'explicit `kopa stop` kills cloudflared and forgets the tunnel');
  r = await run(V5, ['start', '--cwd', A, '--json'], R.env);
  j = JSON.parse(r.out);
  const url1 = j.hubPublic;
  st = await agentStatus(R, V5, A);
  const cf1 = st.hub.tunnelPid; strays.add(cf1);
  ok(r.code === 0 && !j.upgraded && /trycloudflare/.test(url1 || '') && url1 !== url0 && cf1 !== cf0 && isAlive(cf1) && st.hub.tunnelKept === false, 'start after a stop: a fresh tunnel (new address), as before');
  r = await run(V6, ['join', `http://127.0.0.1:${hubPort}/?token=${token0}`, '--cwd', path.join(tmp, 'x')], R.env);
  ok(r.code === 1 && /Mape neeksistē/.test(r.err) && (await ping(R)).version === '0.2.6', '`kopa join` goes through the same helper (agent replaced even though the command itself fails)');
  r = await run(V5, ['stop'], R.env);
  r = await run(V5, ['start', '--cwd', A], R.env);
  r = await run(V6, ['start', '--cwd', A], R.env);
  ok(r.code === 0 && r.out.startsWith('kopa atjaunināts 0.2.5 → 0.2.6\nkopa · anna-proj\n') && r.out.trimEnd().endsWith('&invite=partneris'), 'text output: the message is the first line, the invite link stays last', r.out.split('\n')[0]);
  r = await run(V6, ['start', '--cwd', A], R.env);
  ok(r.code === 0 && r.out.startsWith('kopa · anna-proj\n'), 'and only once');

  // ---------- two sessions of the new version start at the same moment ----------
  await run(V6, ['stop'], R.env);
  await run(V2, ['start', '--cwd', A, '--json'], R.env);
  const before = await ping(R);
  st = await agentStatus(R, V2, A);
  const cf2 = st.hub.tunnelPid; const url2 = st.hub.hubPublic; strays.add(cf2);
  const both = await Promise.all([
    run(V5, ['hook', 'SessionStart', '--ensure'], R.env, { stdin: hookIn('sess-p1', A) }),
    run(V5, ['hook', 'SessionStart', '--ensure'], R.env, { stdin: hookIn('sess-p2', A) }),
    run(V5, ['link', '--cwd', A], R.env),
  ]);
  const after = await ping(R);
  st = await agentStatus(R, V5, A);
  ok(before.version === '0.2.2' && after && after.version === '0.2.5' && both.every((x) => x.code === 0) && both.filter((x) => /kopa atjaunināts 0\.2\.2 → 0\.2\.5/.test(x.out + x.err)).length >= 1 &&
    both[2].out.trim() === st.project.link && st.hub.tunnelPid === cf2 && st.hub.hubPublic === url2 && st.project.connected === true,
    'three newer callers at once: one clean replacement, everyone gets an answer, tunnel kept', both.map((x) => x.ms + ' ms').join(' · '));
  await sleep(300);
  const agents = (read(path.join(R.home, 'agent.log')) || '').split('\n').filter((l) => / klausās 127\.0\.0\.1:/.test(l));
  ok((await ping(R)).pid === after.pid && / 0\.2\.5 /.test(agents[agents.length - 1]), 'and it stays that one agent (no restart loop)', `${agents.length} agent starts in the whole run`);

  // ---------- the agent dies without a goodbye: the tunnel is picked up again ----------
  try { process.kill(after.pid, 'SIGKILL'); } catch (_) {}
  await waitFor(async () => !(await ping(R)), 3000);
  ok(isAlive(cf2) && readJson(path.join(R.home, 'agent.json')).tunnel.pid === cf2, 'agent killed hard: cloudflared keeps running (it is detached, its output goes to a file)');
  r = await run(V5, ['link', '--cwd', A], R.env);
  st = await waitFor(async () => { const s = await agentStatus(R, V5, A); return s.hub && s.hub.tunnel ? s : null; }, 5000, 50);
  ok(!!st && st.hub.tunnelPid === cf2 && st.hub.hubPublic === url2 && st.hub.tunnelKept === true, 'next agent start reuses it: same address after a crash', st && st.hub.hubPublic);

  // ---------- the old address no longer answers: fresh tunnel, the old cloudflared is stopped ----------
  try { process.kill((await ping(R)).pid, 'SIGKILL'); } catch (_) {}
  await waitFor(async () => !(await ping(R)), 3000);
  const deadProbe = Object.assign({}, R.env, { KOPA_TUNNEL_PROBE: `http://127.0.0.1:${await freePort()}` });
  r = await run(V5, ['link', '--cwd', A], deadProbe);
  st = await waitFor(async () => { const s = await agentStatus(R, V5, A); return s.hub && s.hub.tunnel ? s : null; }, 8000, 50);
  const cf3 = st && st.hub.tunnelPid; if (cf3) strays.add(cf3);
  ok(!!st && cf3 !== cf2 && st.hub.hubPublic !== url2 && st.hub.tunnelKept === false && !isAlive(cf2) && isAlive(cf3), 'address does not answer: the old cloudflared is stopped and a fresh tunnel started', st && st.hub.hubPublic);

  // ---------- `kopa stop` with no agent running still stops a tunnel that was left behind ----------
  try { process.kill((await ping(R)).pid, 'SIGKILL'); } catch (_) {}
  await waitFor(async () => !(await ping(R)), 3000);
  r = await run(V5, ['stop'], R.env);
  ok(r.code === 0 && /jau nedarbojās/.test(r.out) && /Palikušais tunelis/.test(r.out) && !!(await waitFor(() => !isAlive(cf3), 3000)) && !readJson(path.join(R.home, 'agent.json')).tunnel, '`kopa stop` without an agent stops the leftover tunnel');

  // ---------- `kopa status` when the agent is not running ----------
  r = await run(V5, ['status'], Object.assign({}, R.env, { KOPA_PORT: String(await freePort()) }), { cwd: B });
  ok(/Fona process nedarbojas/.test(r.out) && (await ping(R)) == null, '`kopa status` says when the agent is not running (and does not start it)');

  // ---------- fail open: an old agent that cannot be replaced ----------
  {
    const F = await mk('stuck');
    let hooks = 0; let stops = 0;
    const srv = http.createServer((q, s) => {
      const send = (code, obj) => { s.writeHead(code, { 'content-type': 'application/json' }); s.end(JSON.stringify(obj)); };
      q.resume();
      if (q.url === '/kopa-ctl/ping') return send(200, { ok: true, kopa: true, version: '0.0.1', built: null, pid: process.pid });
      if (q.url.startsWith('/kopa-ctl/stop')) { stops++; return send(401, { ok: false, error: 'nav atļauts' }); }
      if (q.url.startsWith('/kopa-hook/')) { hooks++; return send(200, { systemMessage: 'vecais atbild' }); }
      return send(404, {});
    });
    await new Promise((res) => srv.listen(F.port, '127.0.0.1', res));
    r = await run(V5, ['hook', 'SessionStart', '--ensure'], F.env, { stdin: hookIn('sess-f1', A) });
    ok(r.code === 0 && r.ms < 7000 && r.out === JSON.stringify({ systemMessage: 'vecais atbild' }) && hooks === 1 && stops === 1 && /neizdevās nomainīt/.test(read(path.join(F.home, 'agent.log')) || ''),
      'old agent refuses to go: the hook still answers through it, in time, and agent.log says why', `${r.ms} ms`);
    r = await run(V5, ['hook', 'SessionStart', '--ensure'], Object.assign({}, F.env, { KOPA_NO_AUTO_UPGRADE: '1' }), { stdin: hookIn('sess-f2', A) });
    ok(r.code === 0 && r.ms < 2500 && stops === 1 && hooks === 2, 'KOPA_NO_AUTO_UPGRADE=1 switches the replacement off', `${r.ms} ms`);
    srv.close();
  }

  // ---------- an ancient agent: its ping has no version at all ----------
  {
    const N = await mk('ancient', { KOPA_NO_TUNNEL: '1' });
    let stopBody = null;
    const srv = http.createServer((q, s) => {
      const send = (code, obj) => { s.writeHead(code, { 'content-type': 'application/json', connection: 'close' }); s.end(JSON.stringify(obj)); };
      let b = ''; q.on('data', (c) => (b += c));
      q.on('end', () => {
        if (q.url === '/kopa-ctl/ping') return send(200, { ok: true, kopa: true });
        if (q.url === '/kopa-ctl/stop') { stopBody = b; send(200, { ok: true }); return setTimeout(() => { srv.close(); if (srv.closeAllConnections) srv.closeAllConnections(); }, 20); }
        return send(200, {});
      });
    });
    await new Promise((res) => srv.listen(N.port, '127.0.0.1', res));
    // (in a folder that is not a kopa project: the agent is machine-wide, the message is the whole reply)
    r = await run(V5, ['hook', 'SessionStart', '--ensure'], N.env, { stdin: hookIn('sess-n1', tmp) });
    const is = await ping(N);
    ok(r.code === 0 && !!stopBody && JSON.parse(stopBody).keepTunnel === true && !!is && is.version === '0.2.5' && r.out === JSON.stringify({ systemMessage: 'kopa atjaunināts uz 0.2.5' }),
      'agent whose ping carries no version = older: replaced through plain /kopa-ctl/stop', `${r.ms} ms · ${r.out}`);
    await run(V5, ['stop'], N.env);
  }

  // ---------- the real 0.2.2 agent (source of commit 83ca35f, as on the user's machine): none of the new endpoints ----------
  {
    const src = path.join(tmp, 'kopa-0.2.2');
    fs.mkdirSync(src);
    const repo = path.resolve(__dirname, '..');
    const ar = spawnSync('git', ['-C', repo, 'archive', '--format=tar', '-o', path.join(tmp, 'v022.tar'), '83ca35f', 'bin', 'src', 'package.json'], { stdio: 'ignore' });
    const ex = ar.status === 0 ? spawnSync('tar', ['-xf', path.join(tmp, 'v022.tar'), '-C', src], { stdio: 'ignore' }) : { status: 1 };
    let linked = false;
    if (ex.status === 0) { try { fs.symlinkSync(fs.realpathSync(path.join(repo, 'node_modules')), path.join(src, 'node_modules'), 'junction'); linked = true; } catch (_) {} }
    if (!linked) console.log('SKIP  real 0.2.2 agent (commit 83ca35f, git or tar not available here)');
    else {
      const OLD = path.join(src, 'bin', 'kopa.js');
      const tunnel = process.platform !== 'win32'; // 0.2.2 runs KOPA_CLOUDFLARED directly: the node fake needs a shebang
      const hp = await freePort();
      const O = await mk('v022', Object.assign({ KOPA_HUB_PORT: String(hp), KOPA_TUNNEL_PROBE: `http://127.0.0.1:${hp}` }, tunnel ? {} : { KOPA_NO_TUNNEL: '1' }));
      const C = path.join(tmp, 'v022-proj'); fs.mkdirSync(C); fs.writeFileSync(path.join(C, 'a.txt'), 'a\n');
      r = await run(OLD, ['start', '--cwd', C, '--name', 'anna', '--json'], O.env);
      j = JSON.parse(r.out);
      const was = await ping(O);
      const stWas = readJson(path.join(O.home, 'agent.json'));
      ok(r.code === 0 && was.version === '0.2.2' && was.ready === undefined && stWas.script === OLD && !stWas.tunnel && (!tunnel || /trycloudflare/.test(j.hubPublic || '')),
        'real 0.2.2 agent running (piped tunnel, nothing recorded, no new fields in ping)', `pid ${was.pid} · ${j.hubPublic}`);
      r = await run(V5, ['hook', 'SessionStart', '--ensure'], O.env, { stdin: hookIn('sess-v1', C) });
      hj = null; try { hj = JSON.parse(r.out); } catch (_) {}
      const is = await ping(O);
      ok(r.code === 0 && !!is && is.version === '0.2.5' && is.pid !== was.pid && !isAlive(was.pid) && !!hj && hj.systemMessage.split('\n')[0] === 'kopa atjaunināts 0.2.2 → 0.2.5' &&
        /edit this project live/.test((hj.hookSpecificOutput || {}).additionalContext || ''),
        'SessionStart of 0.2.5 replaces the real 0.2.2 agent and says so', `${r.ms} ms`);
      st = await waitFor(async () => { const s = await agentStatus(O, V5, C); return s.hub && (s.hub.tunnel || !tunnel) ? s : null; }, 8000, 50);
      if (st && st.hub.tunnelPid) strays.add(st.hub.tunnelPid);
      const stIs = readJson(path.join(O.home, 'agent.json'));
      ok(!!st && st.script === V5 && stIs.script === V5 && stIs.ctlToken === stWas.ctlToken && st.hub.token === j.token && st.hub.port === hp && st.projects[0] === C && st.project.connected === true,
        'hub (same port and token) and project restored from the 0.2.2 agent.json; script path is the new one');
      if (tunnel) {
        ok(/trycloudflare/.test(st.hub.hubPublic || '') && st.hub.hubPublic !== j.hubPublic && st.hub.tunnelKept === false && isAlive(st.hub.tunnelPid) && stIs.tunnel && stIs.tunnel.pid === st.hub.tunnelPid,
          'the 0.2.2 tunnel (piped child) cannot be kept: a fresh tunnel starts and is recorded for next time', `${j.hubPublic} → ${st.hub.hubPublic}`);
        const left = spawnSync('ps', ['-eo', 'pid=,args='], { encoding: 'utf8' }).stdout.split('\n').filter((l) => l.includes(fakeCf) && l.includes(`localhost:${hp}`));
        ok(left.length === 1 && Number(left[0].trim().split(/\s+/)[0]) === st.hub.tunnelPid, 'and the old cloudflared is gone (one tunnel process for this hub)', `${left.length} process(es)`);
      }
      await run(V5, ['stop'], O.env);
    }
  }

  // ---------- a real older bundle (the committed plugin/dist) is replaced too ----------
  const realOld = path.join(__dirname, '..', 'plugin', 'dist', 'kopa.cjs');
  if (fs.existsSync(realOld)) {
    const O = await mk('realold', { KOPA_HUB_PORT: String(await freePort()) });
    O.env.KOPA_TUNNEL_PROBE = `http://127.0.0.1:${O.env.KOPA_HUB_PORT}`;
    const distOld = path.join(cache, 'real', 'dist');
    fs.cpSync(path.dirname(realOld), distOld, { recursive: true });
    const stamp = readJson(path.join(distOld, 'version.json')) || {};
    const C = path.join(tmp, 'old-proj'); fs.mkdirSync(C); fs.writeFileSync(path.join(C, 'a.txt'), 'a\n');
    r = await run(path.join(distOld, 'kopa.cjs'), ['start', '--cwd', C, '--name', 'anna', '--json'], O.env);
    j = JSON.parse(r.out);
    const was = await ping(O);
    const V9 = plugin('9.9.9', '2030-01-01T00:00:00Z');
    r = await run(V9, ['hook', 'SessionStart', '--ensure'], O.env, { stdin: hookIn('sess-o1', C) });
    hj = null; try { hj = JSON.parse(r.out); } catch (_) {}
    const is = await ping(O);
    st = await waitFor(async () => { const s = await agentStatus(O, V9, C); return s.hub && s.hub.tunnel ? s : null; }, 8000, 50);
    if (st && st.hub.tunnelPid) strays.add(st.hub.tunnelPid);
    ok(!!was && was.version === stamp.version && !!is && is.version === '9.9.9' && is.pid !== was.pid && !!hj && hj.systemMessage.startsWith(`kopa atjaunināts ${stamp.version} → 9.9.9`) &&
      !!st && st.hub.token === j.token && st.hub.port === j.hubLocal.split(':').pop() * 1 && st.projects[0] === C && st.script === V9 && /trycloudflare/.test(st.hub.hubPublic || ''),
      `agent of the committed bundle (${stamp.version}) is replaced through its plain /kopa-ctl/stop; hub, project and a public address are back`, `${r.ms} ms`);
    await run(V9, ['stop'], O.env);
  }

  // ---------- `kopa update`: new files, then the running agent is replaced by them ----------
  if (process.platform !== 'win32') {
    const tgz = require('../src/shared/tgz.js');
    const U = await mk('update', { KOPA_NO_TUNNEL: '1' });
    const mkPlugin = (dir, version, built) => {
      fs.mkdirSync(path.join(dir, 'dist'), { recursive: true });
      fs.mkdirSync(path.join(dir, '.claude-plugin'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'dist', 'kopa.cjs'), `require(${JSON.stringify(BIN)});\n`);
      fs.writeFileSync(path.join(dir, 'dist', 'version.json'), JSON.stringify({ version, built }));
      fs.writeFileSync(path.join(dir, '.claude-plugin', 'plugin.json'), JSON.stringify({ name: 'kopa', version }));
    };
    const installed = path.join(U.home, 'plugin');
    mkPlugin(installed, '0.0.9', '2026-01-01T00:00:00Z');
    const stage = path.join(tmp, 'gh');
    mkPlugin(path.join(stage, 'kopa-main', 'plugin'), '9.9.9', '2030-01-01T00:00:00Z');
    const archive = path.join(tmp, 'main.tar.gz');
    tgz.packDirToFile(stage, archive, {});
    const srv = http.createServer((q, s) => { s.writeHead(200, { 'content-type': 'application/gzip' }); fs.createReadStream(archive).pipe(s); });
    await new Promise((res) => srv.listen(0, '127.0.0.1', res));
    const envU = Object.assign({}, U.env, { KOPA_UPDATE_URL: `http://127.0.0.1:${srv.address().port}/main.tar.gz` });
    const INST = path.join(installed, 'dist', 'kopa.cjs');
    const D = path.join(tmp, 'upd-proj'); fs.mkdirSync(D); fs.writeFileSync(path.join(D, 'a.txt'), 'a\n');
    // the hub port is only given to the first agent: the one that replaces it must find it in agent.json
    const hubU = await freePort();
    r = await run(INST, ['start', '--cwd', D, '--name', 'anna', '--no-tunnel', '--json'], Object.assign({}, envU, { KOPA_HUB_PORT: String(hubU) }));
    j = JSON.parse(r.out);
    const was = await ping(U);
    r = await run(INST, ['update'], envU);
    const is = await ping(U);
    ok(r.code === 0 && /Atjaunināts: 0\.0\.9 \(2026-01-01 00:00\) → 9\.9\.9 \(2030-01-01 00:00\)/.test(r.out) && /Fona process: kopa atjaunināts 0\.0\.9 → 9\.9\.9/.test(r.out) &&
      /Aizver un atver Claude sesijas/.test(r.out) && /katram jāpalaiž \/nogit:update arī savā datorā/.test(r.out),
      '`kopa update` prints old → new, the agent line and the reminder for the team', '\n' + r.out);
    st = await agentStatus(U, INST, D);
    ok(was.version === '0.0.9' && !!is && is.version === '9.9.9' && is.pid !== was.pid && st.script === INST && st.hub && st.hub.token === j.token && st.hub.port === hubU && st.projects[0] === D && st.project.connected === true,
      'after the update the running agent is the new version, with hub (same port and token, from agent.json) and project restored');
    r = await run(INST, ['update', '--json'], envU);
    j = JSON.parse(r.out);
    ok(j.current === true && !j.agent && (await ping(U)).pid === is.pid, 'second `kopa update`: already current, agent untouched');
    // a plugin installed from a catalogue (no ~/.kopa/plugin): the CLI still replaces an older agent
    const M = await mk('managed', { KOPA_NO_TUNNEL: '1' });
    await run(V2, ['agent-status'], M.env);
    r = await run(V5, ['update'], M.env);
    ok(r.code === 0 && /marketplace update nogit-tools/.test(r.out) && /Fona process: kopa atjaunināts 0\.2\.2 → 0\.2\.5/.test(r.out) && (await ping(M)).version === '0.2.5' && !fs.existsSync(path.join(M.home, 'plugin')),
      'catalogue install: `kopa update` downloads nothing but replaces the old agent');
    srv.close();
  }

  // ---------- hub of another version (its welcome frame says which) ----------
  {
    const G = await mk('guest', { KOPA_NO_TUNNEL: '1' });
    const cases = [['0.1.0', /\n {2}! Projekta hub darbojas ar vecāku kopa 0\.1\.0 \(tev ir 0\.2\.5\): \/nogit:update jāpalaiž tam, kurš hostē projektu\.\n/],
      ['7.0.0', /\n {2}! Projekta hub darbojas ar jaunāku kopa 7\.0\.0 \(tev ir 0\.2\.5\): tev jāpalaiž \/nogit:update\.\n/],
      ['0.2.5', null], [null, null]];
    for (const [hv, want] of cases) {
      const hub = await startFakeHub(hv);
      const dir = path.join(tmp, 'guest-' + (hv || 'none')); fs.mkdirSync(dir);
      r = await run(V5, ['join', `http://127.0.0.1:${hub.port}/?token=tok`, '--cwd', dir, '--name', 'janis'], G.env);
      const joined = r.code === 0;
      r = await run(V5, ['status'], G.env, { cwd: dir });
      ok(joined && r.code === 0 && /· v0\.2\.5\n/.test(r.out) && (want ? want.test(r.out) : !/ ! /.test(r.out)),
        hv ? `hub says version ${hv}: ${want ? 'one warning line naming who has to update' : 'no warning'}` : 'hub without a version in welcome (older hub): no warning', want ? r.out.trim().split('\n').pop().trim() : '');
      await run(V5, ['leave', '--cwd', dir], G.env);
      hub.close();
    }
  }

  await run(V5, ['stop'], R.env);
  console.log(`\n${total - failed}/${total} passed`);
}

main().then(() => { cleanup(); process.exit(failed ? 1 : 0); }, (e) => { console.error(e); cleanup(); process.exit(1); });
