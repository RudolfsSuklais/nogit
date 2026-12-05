'use strict';
process.env.KOPA_LANG = 'lv';
process.env.KOPA_TELEMETRY = '0'; // tests never send usage numbers (test/telemetry.test.js covers it)
// The agent updates itself: a fake `claude plugin update` drops a newer kopa into the plugin cache, and the
// running agent hands over to it on its own (no Claude restart, no command typed), keeping its projects.
// Run: node test/selfupdate.test.js
const fs = require('fs');
const os = require('os');
const path = require('path');
const net = require('net');
const http = require('http');
const { spawn } = require('child_process');

let failed = 0; let total = 0;
function ok(cond, name, extra) { total++; if (!cond) failed++; console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${extra ? '  (' + extra + ')' : ''}`); }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, timeout = 8000) { const t0 = Date.now(); while (Date.now() - t0 < timeout) { let v; try { v = await fn(); } catch (_) { v = null; } if (v) return v; await sleep(80); } return null; }
function freePort() { return new Promise((res) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)); }); }); }
const BIN = path.resolve(__dirname, '..', 'bin', 'kopa.js');
function ping(port) {
  return new Promise((res) => {
    const r = http.get({ host: '127.0.0.1', port, path: '/kopa-ctl/ping', timeout: 600 }, (s) => { let b = ''; s.on('data', (c) => (b += c)); s.on('end', () => { try { res(JSON.parse(b)); } catch (_) { res(null); } }); });
    r.on('error', () => res(null)); r.on('timeout', () => { r.destroy(); res(null); });
  });
}

async function main() {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'kopa-self-')));
  const kopaHome = path.join(tmp, 'kopahome');
  fs.mkdirSync(kopaHome, { recursive: true });
  const cache = path.join(tmp, 'claude', 'plugins', 'cache', 'kopa-tools', 'kopa');
  const plugin = (version, built) => {
    const dist = path.join(cache, version, 'dist');
    fs.mkdirSync(dist, { recursive: true });
    fs.writeFileSync(path.join(dist, 'kopa.cjs'), `require(${JSON.stringify(BIN)});\n`);
    fs.writeFileSync(path.join(dist, 'version.json'), JSON.stringify({ version, built }));
    return path.join(dist, 'kopa.cjs');
  };
  const OLD = plugin('0.3.1', '2026-12-05T00:00:00Z');
  // fake `claude`: records its calls; `plugin update` installs 0.3.2 into the cache
  const calls = path.join(tmp, 'calls.txt');
  const fakeClaude = path.join(tmp, 'claude-fake.js');
  fs.writeFileSync(fakeClaude, `
const fs = require('fs'); const path = require('path');
fs.appendFileSync(${JSON.stringify(calls)}, process.argv.slice(2).join(' ') + ' @ ' + process.cwd() + '\\n');
if (process.argv[2] === 'plugin' && process.argv[3] === 'update' && process.env.FAKE_NEW) {
  const dist = path.join(${JSON.stringify(cache)}, '0.3.2', 'dist');
  fs.mkdirSync(dist, { recursive: true });
  fs.writeFileSync(path.join(dist, 'kopa.cjs'), 'require(' + JSON.stringify(${JSON.stringify(BIN)}) + ');\\n');
  fs.writeFileSync(path.join(dist, 'version.json'), JSON.stringify({ version: '0.3.2', built: '2026-12-05T01:00:00Z' }));
}`);
  const port = await freePort();
  const project = path.join(tmp, 'proj');
  fs.mkdirSync(project, { recursive: true });
  fs.writeFileSync(path.join(project, 'a.txt'), 'sveiki\n');
  const env = {
    ...process.env, KOPA_HOME: kopaHome, KOPA_PORT: String(port), KOPA_AI: 'off', KOPA_NO_TUNNEL: '1', KOPA_NO_TRACE: '1',
    KOPA_CLAUDE_BIN: fakeClaude, KOPA_SELF_UPDATE_FIRST_MS: '400', KOPA_SELF_UPDATE_MS: '1500',
  };
  delete env.KOPA_NO_SELF_UPDATE;
  const run = (script, argv, e = env) => new Promise((res) => { const ch = spawn(process.execPath, [script, ...argv], { env: e, cwd: project }); let o = ''; ch.stdout.on('data', (c) => (o += c)); ch.stderr.on('data', (c) => (o += c)); ch.on('close', (code) => res({ code, out: o })); });

  // the old plugin starts the project (agent + hub, no tunnel)
  const st = await run(OLD, ['start', '--name', 'anna', '--no-tunnel', '--json']);
  ok(st.code === 0, 'kopa start with 0.3.1', st.out.trim().split('\n').pop());
  let info = await waitFor(() => ping(port));
  ok(info && info.version === '0.3.1', 'the agent runs 0.3.1', info && info.version);
  const pid0 = info && info.pid;

  // nothing new yet: the agent asks Claude Code to update, finds nothing newer, stays
  await waitFor(() => fs.existsSync(calls) && /plugin update kopa@kopa-tools --scope local/.test(fs.readFileSync(calls, 'utf8')), 6000);
  const c = fs.existsSync(calls) ? fs.readFileSync(calls, 'utf8') : '';
  ok(/plugin marketplace update kopa-tools/.test(c) && /plugin update kopa@kopa-tools --scope local @ /.test(c) && c.includes(project), 'the agent runs the two update commands itself, in the project folder');
  info = await ping(port);
  ok(info && info.pid === pid0 && info.version === '0.3.1', 'with nothing newer the agent stays');

  // a release appears: the next check installs it and the agent hands over by itself
  // (FAKE_NEW is read by the fake claude, which inherits the agent's environment: set it via a file flag instead)
  fs.writeFileSync(fakeClaude, fs.readFileSync(fakeClaude, 'utf8').replace('process.env.FAKE_NEW', 'true'));
  info = await waitFor(async () => { const i = await ping(port); return i && i.version === '0.3.2' ? i : null; }, 10000);
  ok(!!info && info.pid !== pid0, 'the agent replaced itself with 0.3.2 without anyone typing anything', info && `pid ${pid0} → ${info.pid}`);
  const log = fs.readFileSync(path.join(kopaHome, 'agent.log'), 'utf8');
  ok(/pašatjaunināšana: 0\.3\.1 .* → 0\.3\.2/.test(log), 'agent.log says what happened');
  const s2 = await run(BIN, ['status', '--json'], { ...env, KOPA_NO_AUTO_UPGRADE: '1' });
  let j = null; try { j = JSON.parse(s2.out.slice(s2.out.indexOf('{'))); } catch (_) {}
  ok(!!j && JSON.stringify(j).includes('anna'), 'the project is still connected after the hand-over');
  const agentJson = JSON.parse(fs.readFileSync(path.join(kopaHome, 'agent.json'), 'utf8'));
  ok(/0\.3\.2/.test(agentJson.script || ''), 'agent.json points at the new bundle', agentJson.script);

  // a dev checkout (not in a plugin cache) never self-updates
  const au = require('../src/agent/autoupdate.js');
  ok(au.cacheDirOf(BIN) === null && au.cacheDirOf(OLD) === cache, 'only an agent running from the plugin cache updates itself');

  try { process.kill(Number(fs.readFileSync(path.join(kopaHome, 'agent.pid'), 'utf8')), 'SIGTERM'); } catch (_) {}
  await sleep(300);
  console.log(`\n${total - failed}/${total} passed`);
  process.exit(failed ? 1 : 0);
}
main().catch((e) => { console.error(e); process.exit(1); });
