'use strict';
// UI language: with KOPA_LANG=en the human-facing texts (session banner, systemMessage, CLI help) are English;
// with KOPA_LANG=lv they are Latvian. Texts only Claude reads (deny reasons, context) are English in both.
// The language is fixed per process, so each language runs in a child process of this file.
// Run: node test/lang.test.js
const fs = require('fs');
const os = require('os');
const path = require('path');
const net = require('net');
const { spawnSync } = require('child_process');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, timeout = 4000) { const t0 = Date.now(); while (Date.now() - t0 < timeout) { const v = await fn(); if (v) return v; await sleep(15); } return null; }
function freePort() { return new Promise((res) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)); }); }); }

// ---- child: one hub, two agents, one conflict; prints what the people and Claude would see ----
async function child() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kopa-lang-'));
  Object.assign(process.env, {
    KOPA_AI: 'off', KOPA_CONFLICTS: 'ask', KOPA_TELEMETRY: '0', KOPA_NO_GIT: '1',
    KOPA_HOME: path.join(tmp, 'home'), KOPA_GATE_WAIT_MS: '2500', KOPA_GATE_ACK_MS: '300',
  });
  fs.mkdirSync(process.env.KOPA_HOME, { recursive: true });
  const hub = await require('../src/hub/server.js').start({ port: await freePort(), data: path.join(tmp, 'hub'), token: 't', project: 'shop', print: false });
  const hubUrl = `http://127.0.0.1:${hub.port}`;
  const A = path.join(tmp, 'anna'); const B = path.join(tmp, 'janis');
  fs.mkdirSync(A, { recursive: true }); fs.mkdirSync(B, { recursive: true });
  fs.writeFileSync(path.join(A, 'index.html'), '<button class="buy">Buy</button>\n');
  const init = require('../src/agent/init.js');
  const daemon = require('../src/agent/daemon.js');
  const cwd0 = process.cwd();
  process.chdir(A); await init.run({ _: [], hub: hubUrl, token: 't', name: 'anna', 'hook-port': String(await freePort()), quiet: true });
  process.chdir(B); await init.run({ _: [], hub: hubUrl, token: 't', name: 'janis', 'hook-port': String(await freePort()), quiet: true });
  process.chdir(cwd0);
  const dA = await daemon.start({ root: A, print: false });
  const dB = await daemon.start({ root: B, print: false });
  await waitFor(() => fs.existsSync(path.join(B, 'index.html')), 5000);
  const hook = (d, root, sid) => async (ev, extra) => (await d.handleHook(ev, { session_id: sid, cwd: root, hook_event_name: ev, ...extra })) || {};
  const ha = hook(dA, A, 'sa'); const hb = hook(dB, B, 'sb');
  const out = {};
  const start = await ha('SessionStart', { source: 'startup' });
  out.banner = start.systemMessage || '';
  out.briefing = (start.hookSpecificOutput || {}).additionalContext || '';
  await hb('SessionStart', { source: 'startup' });
  await sleep(150);
  // anna works on the buy button, then janis asks for the same thing: the heuristic flags it, janis is stopped
  await ha('UserPromptSubmit', { prompt: 'Make the buy button in index.html red' });
  await ha('PreToolUse', { tool_name: 'Edit', tool_input: { file_path: path.join(A, 'index.html') } });
  await sleep(300);
  await hb('UserPromptSubmit', { prompt: 'Make the buy button in index.html yellow' });
  let deny = null;
  for (let i = 0; i < 20 && !deny; i++) {
    const r = await hb('PreToolUse', { tool_name: 'Edit', tool_input: { file_path: path.join(B, 'index.html') } });
    if (r.hookSpecificOutput && r.hookSpecificOutput.permissionDecision === 'deny') deny = r;
    else await sleep(150);
  }
  out.denyReason = deny ? deny.hookSpecificOutput.permissionDecisionReason : '';
  out.denySystem = deny ? deny.systemMessage || '' : '';
  await dA.close(); await dB.close(); await hub.close();
  process.stdout.write('\n@@RESULT ' + JSON.stringify(out) + '\n');
  process.exit(0);
}

// ---- parent ----
let failed = 0; let total = 0;
function ok(cond, name, extra) { total++; if (!cond) failed++; console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${extra ? '  (' + extra + ')' : ''}`); }
const lat = /[āēīūčšžķļņģ]/i;

function runChild(lang) {
  const env = { ...process.env, KOPA_LANG: lang, NOGIT_LANG: '', KOPA_LANG_TEST_CHILD: '1', KOPA_TELEMETRY: '0' };
  const r = spawnSync(process.execPath, [__filename], { env, encoding: 'utf8', timeout: 60000 });
  const line = String(r.stdout || '').split('\n').find((l) => l.startsWith('@@RESULT '));
  if (!line) { console.log(r.stdout, r.stderr); return null; }
  return JSON.parse(line.slice(9));
}

function parent() {
  const en = runChild('en');
  ok(!!en, 'en: the flow ran');
  if (en) {
    ok(/^nogit [\d.]+: connected to project shop · online: /.test(en.banner) && !lat.test(en.banner), 'en: session banner is English', en.banner);
    ok(/edit this project live/.test(en.briefing) && /in the user's own language/.test(en.briefing) && !/Latvian|latviski/i.test(en.briefing), 'en: briefing for Claude is English and says to answer in the user\'s language');
    ok(/^KOPA CONFLICT: /.test(en.denyReason) && /in the user's language/.test(en.denyReason) && /"Go ahead anyway"/.test(en.denyReason) && !lat.test(en.denyReason.replace(/"[^"]*"/g, '')), 'en: deny reason is English with English menu labels', en.denyReason.slice(0, 90));
    ok(/^⚠ nogit: anna \(anna#1\) is already doing: /.test(en.denySystem), 'en: conflict systemMessage is English', en.denySystem);
  }
  const lv = runChild('lv');
  ok(!!lv, 'lv: the flow ran');
  if (lv) {
    ok(/^kopa [\d.]+: pieslēgts projektam shop · tiešsaistē: /.test(lv.banner), 'lv: session banner is Latvian', lv.banner);
    ok(/edit this project live/.test(lv.briefing), 'lv: briefing for Claude stays English');
    ok(/^KOPA CONFLICT: /.test(lv.denyReason) && /"Turpināt tāpat"/.test(lv.denyReason), 'lv: deny reason is English, menu labels Latvian', lv.denyReason.slice(0, 90));
    ok(/^⚠ kopa: anna \(anna#1\) jau dara: /.test(lv.denySystem), 'lv: conflict systemMessage is Latvian', lv.denySystem);
  }
  const bin = path.join(__dirname, '..', 'bin', 'kopa.js');
  const help = (lang) => spawnSync(process.execPath, [bin, 'help'], { env: { ...process.env, KOPA_LANG: lang, NOGIT_LANG: '' }, encoding: 'utf8' }).stdout || '';
  const hEn = help('en');
  ok(/^nogit: live collaboration/.test(hEn) && /nogit undo \[number\]/.test(hEn) && !lat.test(hEn), '`kopa help` is English with KOPA_LANG=en', hEn.split('\n')[0]);
  const hLv = help('lv');
  ok(/kopdarbs/.test(hLv) && /nogit undo \[numurs\]/.test(hLv), '`kopa help` is Latvian with KOPA_LANG=lv', hLv.split('\n')[0]);
  const bad = spawnSync(process.execPath, [bin, 'nope'], { env: { ...process.env, KOPA_LANG: 'en', NOGIT_LANG: '' }, encoding: 'utf8' });
  ok(bad.status === 1 && /^Unknown command: nope/.test(bad.stderr), 'unknown command error is English', bad.stderr.split('\n')[0]);
  // the helper itself
  const L = require('../src/shared/lang');
  const keep = [process.env.KOPA_LANG, process.env.NOGIT_LANG];
  process.env.NOGIT_LANG = ''; process.env.KOPA_LANG = 'en'; L._reset();
  ok(L.t('lv', 'en') === 'en' && L.t({ lv: 'a', en: 'b' }) === 'b', 'lang: KOPA_LANG=en picks English');
  process.env.KOPA_LANG = 'lv'; L._reset();
  ok(L.t('lv', 'en') === 'lv', 'lang: KOPA_LANG=lv picks Latvian');
  process.env.NOGIT_LANG = 'en'; L._reset();
  ok(L.t('lv', 'en') === 'en', 'lang: NOGIT_LANG wins over KOPA_LANG');
  [process.env.KOPA_LANG, process.env.NOGIT_LANG] = keep; L._reset();
  console.log(`\n${total - failed}/${total} passed`);
  process.exit(failed ? 1 : 0);
}

if (process.env.KOPA_LANG_TEST_CHILD) child().catch((e) => { console.error(e); process.exit(1); });
else parent();
