'use strict';
process.env.KOPA_LANG = 'en';
process.env.KOPA_TELEMETRY = '0';
process.env.KOPA_AI = 'off';
process.env.KOPA_NO_GIT = '1';
process.env.KOPA_NO_CHECK = '1';
// Agent view for teams — F1: per-user keys (hosted hub auth) and background sessions.
// A real hub and real daemons. Run: node test/teams.test.js
const fs = require('fs');
const os = require('os');
const path = require('path');
const net = require('net');

let failed = 0; let total = 0;
function ok(cond, name, extra) { total++; if (!cond) failed++; console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${extra ? '  (' + extra + ')' : ''}`); }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, timeout = 5000) { const t0 = Date.now(); while (Date.now() - t0 < timeout) { let v; try { v = await fn(); } catch (_) { v = null; } if (v) return v; await sleep(20); } return null; }
function freePort() { return new Promise((res) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)); }); }); }

async function main() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kopa-teams-'));
  process.env.KOPA_HOME = path.join(tmp, 'home');
  fs.mkdirSync(process.env.KOPA_HOME, { recursive: true });

  // a hosted-style hub with per-user keys: anna and janis each get their own key
  const hub = await require('../src/hub/server.js').start({
    port: await freePort(), data: path.join(tmp, 'hub'), token: 'MASTER', project: 'teamapp', print: false,
    userKeys: { anna: 'k_anna', janis: 'k_janis' },
  });
  const hubUrl = `http://127.0.0.1:${hub.port}`;
  const api = async (p, tok = 'MASTER') => (await fetch(hubUrl + p, { headers: { 'x-kopa-token': tok } })).json().catch(() => ({}));
  const apiStatus = async (p, tok) => (await fetch(hubUrl + p, { headers: { 'x-kopa-token': tok } })).status;

  console.log('\n# F1: per-user keys (hosted hub auth)');
  ok((await apiStatus('/api/state', 'MASTER')) === 200, 'the master project token is accepted');
  ok((await apiStatus('/api/state', 'k_anna')) === 200, 'a per-user key is accepted');
  ok((await apiStatus('/api/state', 'nope')) === 401, 'a wrong key is refused');

  const init = require('../src/agent/init.js');
  const daemon = require('../src/agent/daemon.js');
  const A = path.join(tmp, 'anna'); const B = path.join(tmp, 'janis');
  fs.mkdirSync(A, { recursive: true }); fs.mkdirSync(B, { recursive: true });
  fs.writeFileSync(path.join(A, 'index.html'), '<button>Buy</button>\n');
  const cwd0 = process.cwd();
  // each teammate joins with their OWN key in place of the token, and deliberately claims a different --name
  process.chdir(A); await init.run({ _: [], hub: hubUrl, token: 'k_anna', name: 'whoever', 'hook-port': String(await freePort()), quiet: true });
  process.chdir(B); await init.run({ _: [], hub: hubUrl, token: 'k_janis', name: 'someone', 'hook-port': String(await freePort()), quiet: true });
  process.chdir(cwd0);
  const dA = await daemon.start({ root: A, print: false });
  const dB = await daemon.start({ root: B, print: false });
  await waitFor(() => fs.existsSync(path.join(B, 'index.html')), 6000);

  const hook = (d, root, sid, extra0 = {}) => async (ev, extra) => (await d.handleHook(ev, { session_id: sid, cwd: root, hook_event_name: ev, ...extra0, ...extra })) || {};
  const ha = hook(dA, A, 'sa'); const hb = hook(dB, B, 'sb');
  await ha('SessionStart', { source: 'startup' });
  await hb('SessionStart', { source: 'startup' });
  const st1 = await waitFor(async () => { const s = (await api('/api/state')).state; return s && s.sessions && s.sessions.length >= 2 ? s : null; });
  const users = new Set((st1.sessions || []).map((s) => s.user));
  ok(users.has('anna') && users.has('janis'), 'the key pins the user name: sessions are anna and janis, not the names they passed', [...users].join(','));

  console.log('\n# F1: background sessions show up and are coordinated');
  // a background session (claude --bg / agent view) fires the same hooks; source is "resume"/"startup"
  // and there is no TTY. Start one as a second session of anna and drive a prompt + edit.
  const hbg = hook(dA, A, 'sa-bg', { source: 'resume' });
  await hbg('SessionStart', { source: 'resume' });
  const st2 = await waitFor(async () => { const s = (await api('/api/state')).state; return s && s.sessions && s.sessions.some((x) => x.sessionId === 'sa-bg') ? s : null; });
  ok(!!st2, 'a background session (source: resume) shows up like a foreground one');

  // it is coordinated: anna's background session works on the buy button, janis is then stopped on a clash
  process.env.KOPA_CONFLICTS = 'ask';
  await hbg('UserPromptSubmit', { prompt: 'make the buy button red in index.html' });
  await hbg('PreToolUse', { tool_name: 'Edit', tool_input: { file_path: path.join(A, 'index.html') } });
  await sleep(300);
  await hb('UserPromptSubmit', { prompt: 'make the buy button green in index.html' });
  let deny = null;
  for (let i = 0; i < 20 && !deny; i++) {
    const r = await hb('PreToolUse', { tool_name: 'Edit', tool_input: { file_path: path.join(B, 'index.html') } });
    if (r.hookSpecificOutput && r.hookSpecificOutput.permissionDecision === 'deny') deny = r;
    else await sleep(120);
  }
  ok(!!deny && /already working/i.test(deny.hookSpecificOutput.permissionDecisionReason || ''), 'a clash with the background session coordinates the other person exactly like a foreground one');

  console.log('\n# F3: shared decisions (a renamed export reaches only the sessions that touched the file)');
  // anna creates a library file with an exported function; it syncs to janis
  fs.writeFileSync(path.join(A, 'lib.js'), 'export function getUser(id) { return db.get(id); }\n');
  fs.writeFileSync(path.join(A, 'other.js'), 'export function ping() { return 1; }\n');
  await waitFor(() => fs.existsSync(path.join(B, 'lib.js')) && fs.existsSync(path.join(B, 'other.js')), 6000);
  // janis session B reads lib.js; janis session C reads only other.js
  const hbRead = hook(dB, B, 'sb');
  const hc = hook(dB, B, 'sc');
  await hbRead('SessionStart', { source: 'startup' });
  await hc('SessionStart', { source: 'startup' });
  await hbRead('UserPromptSubmit', { prompt: 'look at the user lib' });
  await hbRead('PreToolUse', { tool_name: 'Read', tool_input: { file_path: path.join(B, 'lib.js') } });
  await hc('UserPromptSubmit', { prompt: 'look at the other file' });
  await hc('PreToolUse', { tool_name: 'Read', tool_input: { file_path: path.join(B, 'other.js') } });
  await sleep(300);
  // anna renames the export getUser -> getSession, in one prompt
  await ha('UserPromptSubmit', { prompt: 'rename getUser to getSession in lib.js' });
  await ha('PreToolUse', { tool_name: 'Edit', tool_input: { file_path: path.join(A, 'lib.js') } });
  fs.writeFileSync(path.join(A, 'lib.js'), 'export function getSession(id) { return db.get(id); }\n');
  await ha('PostToolUse', { tool_name: 'Edit', tool_input: { file_path: path.join(A, 'lib.js') }, tool_response: {} });
  await sleep(350); await ha('Stop', {});
  // the change set closes a moment after Stop; the decision is detected and injected then
  const dec = await waitFor(async () => { const d = await api('/api/decisions'); return d.decisions && d.decisions.length ? d.decisions : null; }, 6000);
  ok(!!dec, '/api/decisions records the contract change');
  ok(dec && dec[0].changes.some((c) => c.kind === 'export-removed' && c.name === 'getUser'), 'the removed export getUser is detected', dec && JSON.stringify(dec[0].changes));

  // B (read lib.js) gets the decision in its next hook reply; C (unrelated) does not
  const ctxB = ((await hbRead('UserPromptSubmit', { prompt: 'now add a profile page' })).hookSpecificOutput || {}).additionalContext || '';
  ok(/Team decision from/.test(ctxB) && /getUser/.test(ctxB), 'session B, which read lib.js, gets the shared decision', ctxB.replace(/\s+/g, ' ').slice(0, 140));
  const ctxC = ((await hc('UserPromptSubmit', { prompt: 'keep working on other.js' })).hookSpecificOutput || {}).additionalContext || '';
  ok(!/Team decision from/.test(ctxC), 'session C, which never touched lib.js, does not get the decision', ctxC.replace(/\s+/g, ' ').slice(0, 100));

  await dA.close(); await dB.close(); await hub.close();

  console.log('\n# F2: notifications (fake notifier: mode + coalescing)');
  const notify = require('../src/agent/notify');
  const sent = [];
  let clock = 1000;
  const mk = (mode) => notify.createNotifier({ settings: () => ({ mode, webhook: '' }), desktop: (title, body) => sent.push({ title, body }), now: () => clock });
  ok(notify.passes('errors', 'error') && notify.passes('errors', 'blocked') && !notify.passes('errors', 'info'), "default 'errors' lets errors and blocked through, not info");
  ok(notify.passes('on', 'info') && !notify.passes('off', 'error'), "'on' lets everything, 'off' nothing");
  sent.length = 0;
  let n = mk('errors');
  ok(n.fire({ key: 'a', kind: 'info', title: 'x', body: 'y' }) === null && sent.length === 0, "an info ping is suppressed on 'errors'");
  ok(n.fire({ key: 'a', kind: 'error', title: 'broke', body: 'checkout' }) && sent.length === 1, 'an error ping goes through');
  ok(n.fire({ key: 'a', kind: 'error', title: 'broke', body: 'again' }) === null && sent.length === 1, 'the same key within 20 s is coalesced (no spam)');
  clock += 21000;
  ok(n.fire({ key: 'a', kind: 'error', title: 'broke', body: 'later' }) && sent.length === 2, 'after 20 s the same key fires again');
  sent.length = 0;
  n = mk('off');
  ok(n.fire({ key: 'b', kind: 'error', title: 'x', body: 'y' }) === null && sent.length === 0, "'off' sends nothing");

  console.log(`\n${total - failed}/${total} passed`);
  process.exit(failed ? 1 : 0);
}
main().catch((e) => { console.error(e); process.exit(1); });
