'use strict';
process.env.KOPA_LANG = 'lv';
process.env.KOPA_TELEMETRY = '0'; // tests never send usage numbers (test/telemetry.test.js covers it)
// The team lead ("auto" mode): conflicts are settled by the coordinator, by the project goals (NOGIT.md) or
// the newest instruction, and both sessions are told why. A person is asked only for destructive changes.
// Real hub, two real agents, a mock coordinator that answers like the real one would.
// Run: node test/lead.test.js
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const net = require('net');
const WebSocket = require('ws');

let failed = 0; let total = 0;
function ok(cond, name, extra) { total++; if (!cond) failed++; console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${extra ? '  (' + extra + ')' : ''}`); }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, timeout = 4000) { const t0 = Date.now(); while (Date.now() - t0 < timeout) { const v = await fn(); if (v) return v; await sleep(15); } return null; }
function freePort() { return new Promise((res) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)); }); }); }

// The mock coordinator: conflicts when both prompts are about the same part (button / title); decides
//   - by the goals when they mention that part and a colour  -> the side matching the goal
//   - "both" when one prompt is about the text and the other about the colour of the button
//   - "ask" for deleting
//   - otherwise the newest instruction
const seen = [];
function mockAI() {
  const part = (t) => (/virsrak/i.test(t) ? 'title' : /pog/i.test(t) ? 'button' : null);
  const aspect = (t) => (/tekst|uzrakst/i.test(t) ? 'text' : /kr[aā]s|violet|melnu|zaļ|sarkan/i.test(t) ? 'colour' : 'other');
  return new Promise((res) => {
    const srv = http.createServer((req, resp) => {
      let b = ''; req.on('data', (c) => (b += c)); req.on('end', () => {
        const body = JSON.parse(b || '{}');
        const user = String(((body.messages || [])[0] || {}).content || '');
        const system = String(body.system || '');
        seen.push({ system, user });
        const mine = (/NEW PROMPT from [^\n]*\n"""\n([\s\S]*?)\n"""/.exec(user) || [])[1] || '';
        const goals = (/PROJECT GOALS[^\n]*\n"""\n([\s\S]*?)\n"""/.exec(user) || [])[1] || '';
        let conflict = null;
        for (const line of (user.split('ACTIVE SESSIONS:\n')[1] || '').split('\n')) {
          const m = /^- (\S+#\d+) .*last prompt: "([^"]*)"/.exec(line);
          if (!m || !part(mine) || part(mine) !== part(m[2])) continue;
          conflict = { with: m[1], reason: `Abi maina vienu un to pašu (${part(mine)}).`, suggestion: 'Vienojieties.' };
          if (/TEAM LEAD/.test(system)) {
            let r;
            if (/dzēs/i.test(mine)) r = { decision: 'ask', basis: 'human', reason: 'Dzēšana ir neatgriezeniska, jāizlemj cilvēkam.' };
            else if (aspect(mine) !== aspect(m[2])) r = { decision: 'both', basis: 'compatible', reason: 'Viens maina tekstu, otrs krāsu.' };
            else if (/violet/i.test(goals) && part(mine) === 'button') r = /violet/i.test(mine) ? { decision: 'new', basis: 'goal', reason: 'Mērķos: pogas ir zīmola violetā krāsā.' } : { decision: 'old', basis: 'goal', reason: 'Mērķos: pogas ir zīmola violetā krāsā.' };
            else r = { decision: 'new', basis: 'newest', reason: 'Mērķi to neizšķir, paliek jaunākā norāde.' };
            conflict.resolution = r;
          }
          break;
        }
        const out = JSON.stringify({ task: part(mine) ? 'Darbs pie ' + part(mine) : null, conflict });
        setTimeout(() => {
          resp.writeHead(200, { 'content-type': 'application/json' });
          resp.end(JSON.stringify({ id: 'm', type: 'message', role: 'assistant', model: body.model, content: [{ type: 'text', text: out }], stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 } }));
        }, 250);
      });
    });
    srv.listen(0, '127.0.0.1', () => res(srv));
  });
}

async function main() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kopa-lead-'));
  const ai = await mockAI();
  Object.assign(process.env, {
    KOPA_AI: 'api', KOPA_API_KEY: 'test', ANTHROPIC_BASE_URL: `http://127.0.0.1:${ai.address().port}`,
    KOPA_HOME: path.join(tmp, 'home'), KOPA_GATE_MAX_MS: '3000', KOPA_GATE_WAIT_MS: '2500', KOPA_GATE_ACK_MS: '300', KOPA_NO_GIT: '1',
  });
  fs.mkdirSync(process.env.KOPA_HOME, { recursive: true });
  const hub = await require('../src/hub/server.js').start({ port: await freePort(), data: path.join(tmp, 'hub'), token: 't', project: 'lead', print: false });
  const hubUrl = `http://127.0.0.1:${hub.port}`;
  const A = path.join(tmp, 'anna'); const B = path.join(tmp, 'janis');
  fs.mkdirSync(A, { recursive: true }); fs.mkdirSync(B, { recursive: true });
  const PAGE = '<h1>Veikals</h1>\n<style>\n.poga { background: red; }\n</style>\n<button class="poga">\nPirkt\n</button>\n';
  fs.writeFileSync(path.join(A, 'index.html'), PAGE);
  const init = require('../src/agent/init.js');
  const daemon = require('../src/agent/daemon.js');
  const cwd0 = process.cwd();
  process.chdir(A); await init.run({ _: [], hub: hubUrl, token: 't', name: 'anna', 'hook-port': String(await freePort()) });
  process.chdir(B); await init.run({ _: [], hub: hubUrl, token: 't', name: 'janis', 'hook-port': String(await freePort()) });
  process.chdir(cwd0);
  const dA = await daemon.start({ root: A, print: false });
  const dB = await daemon.start({ root: B, print: false });
  await waitFor(() => fs.existsSync(path.join(B, 'index.html')), 5000);
  const events = [];
  const dash = new WebSocket(`ws://127.0.0.1:${hub.port}/ws?token=t&role=dashboard&user=panelis`);
  dash.on('message', (d) => { try { const m = JSON.parse(d.toString()); if (m.t === 'event' && m.event) events.push(m.event); else if (m.t === 'event') events.push(m); } catch (_) {} });
  await new Promise((r) => dash.on('open', r));
  const st = await (await fetch(`${hubUrl}/api/settings?token=t`)).json();
  ok(st.settings && st.settings.conflictMode === 'auto', 'a new project starts with the team lead (auto)', st.settings && st.settings.conflictMode);

  function session(d, root, sid) {
    const hook = async (ev, extra) => (await d.handleHook(ev, { session_id: sid, cwd: root, hook_event_name: ev, ...extra })) || {};
    const S = {};
    S.start = () => hook('SessionStart', { source: 'startup' });
    S.prompt = (text) => hook('UserPromptSubmit', { prompt: text });
    S.stop = () => hook('Stop', {});
    S.menu = async (answer) => {
      const ti = { questions: [{ header: 'kopa', question: 'Konflikts', options: [{ label: 'Turpināt tāpat' }, { label: 'Saskaņot ar' }, { label: 'Darīt ko citu' }, { label: 'Pieņemt kā komandas noteikumu' }] }] };
      await hook('PreToolUse', { tool_name: 'AskUserQuestion', tool_input: ti });
      const r = await hook('PostToolUse', { tool_name: 'AskUserQuestion', tool_input: ti, tool_response: { answers: { Konflikts: answer } } });
      return (r.hookSpecificOutput && r.hookSpecificOutput.additionalContext) || '';
    };
    S.write = async (fn) => {
      const fp = path.join(root, 'index.html');
      const r = await hook('PreToolUse', { tool_name: 'Edit', tool_input: { file_path: fp } });
      const hs = r.hookSpecificOutput || {};
      const res = { denied: hs.permissionDecision === 'deny', reason: hs.permissionDecisionReason || '', context: hs.additionalContext || '' };
      if (res.denied) return res;
      fs.writeFileSync(fp, fn(fs.readFileSync(fp, 'utf8')));
      const p = await hook('PostToolUse', { tool_name: 'Edit', tool_input: { file_path: fp }, tool_response: {} });
      res.after = (p.hookSpecificOutput || {}).additionalContext || '';
      return res;
    };
    return S;
  }
  const anna = session(dA, A, 'sa'); const janis = session(dB, B, 'sb');
  await anna.start(); await janis.start();
  await sleep(150);
  const read = (root) => fs.readFileSync(path.join(root, 'index.html'), 'utf8');
  const same = () => waitFor(() => read(A) === read(B), 3000);
  const leadEv = () => events.filter((e) => e.kind === 'lead');

  console.log('\n# 1. no rule yet: the lead asks with a menu that offers to save a rule, instead of deciding silently');
  await anna.prompt('nomaini pogas krāsu uz melnu');
  await sleep(120);
  await janis.prompt('nomaini pogas krāsu uz zaļu');
  await sleep(80);
  const j1 = await janis.write((t) => t.replace(/background: \w+/, 'background: green'));
  ok(j1.denied && /AskUserQuestion/.test(j1.reason) && /Pieņemt kā komandas noteikumu/.test(j1.reason), 'janis (newer) gets a menu with a "make it a rule" option', j1.reason.slice(0, 140));
  const a1 = await anna.write((t) => t.replace(/background: \w+/, 'background: black'));
  ok(!a1.denied, 'anna (older) is not stopped');
  let L = await waitFor(() => leadEv().find((e) => e.decision === 'ask'));
  ok(!!L, 'the panel shows the lead asked, not a silent winner');
  const after = await janis.menu('Pieņemt kā komandas noteikumu');
  ok(/NOGIT\.md/.test(after), 'picking "make it a rule" tells janis to write NOGIT.md, no command needed', after.slice(0, 120));
  await anna.stop(); await janis.stop();

  console.log('\n# 2. goals decide: NOGIT.md says buttons are brand violet; the older violet stays, the newer black is stopped');
  fs.writeFileSync(path.join(A, 'NOGIT.md'), '# Mērķi\n- Visas pogas ir zīmola violetā krāsā (#635BFF).\n');
  await waitFor(() => fs.existsSync(path.join(B, 'NOGIT.md')), 3000);
  await sleep(200);
  await anna.prompt('pogu krāsu uz violetu');
  await sleep(120);
  await janis.prompt('pogas krāsu uz melnu');
  await sleep(80);
  const [a2, j2] = await Promise.all([anna.write((t) => t.replace(/background: \w+/, 'background: violet')), janis.write((t) => t.replace(/background: \w+/, 'background: black'))]);
  ok(!a2.denied, 'anna (older, matches the goal) writes');
  ok(j2.denied && /team lead/i.test(j2.reason) && /zīmola violetā/.test(j2.reason), 'janis (newer, against the goal) is stopped and told which goal decided', j2.reason.slice(0, 140));
  await same();
  ok(/violet/.test(read(B)) && !/black/.test(read(B)), 'the button is violet everywhere');
  L = await waitFor(() => leadEv().find((e) => e.basis === 'goal'));
  ok(L && L.winnerLabel === 'anna#1' && L.loserLabel === 'janis#1', 'the decision names anna as the winner by goal');
  ok(seen.some((x) => /PROJECT GOALS/.test(x.user) && /zīmola violetā/.test(x.user)), 'the goals file went to the coordinator');
  await anna.stop(); await janis.stop();

  console.log('\n# 3. compatible: text and colour of the same button, nobody is stopped');
  await anna.prompt('pogas tekstu nomaini uz Pasūtīt');
  await sleep(120);
  await janis.prompt('pogu krāsu uz violetu ar ēnu');
  await sleep(80);
  const [a3, j3] = await Promise.all([anna.write((t) => t.replace('\nPirkt\n', '\nPasūtīt\n')), janis.write((t) => t.replace('background: violet;', 'background: violet; box-shadow: 0 0 4px;'))]);
  ok(!a3.denied && !j3.denied, 'both write');
  await same();
  ok(/Pasūtīt/.test(read(A)) && /box-shadow/.test(read(A)), 'both changes are in the file');
  L = await waitFor(() => leadEv().find((e) => e.decision === 'both'));
  ok(!!L && /var strādāt abi/.test(L.text), 'the lead says both can go on', L && L.text);
  await anna.stop(); await janis.stop();

  console.log('\n# 4. destructive: the lead asks a person');
  await anna.prompt('pogas krāsu uz sarkanu');
  await sleep(120);
  await janis.prompt('izdzēs pogu pavisam');
  await sleep(80);
  await anna.write((t) => t.replace(/background: \w+/, 'background: red'));
  const j4 = await janis.write((t) => t.replace(/<button[\s\S]*<\/button>\n/, ''));
  ok(j4.denied && /AskUserQuestion/.test(j4.reason), 'janis gets the question menu');
  L = await waitFor(() => leadEv().find((e) => e.decision === 'ask' && e.basis === 'human'));
  ok(!!L, 'the decision is recorded as "ask a person"');

  console.log('\n# trace');
  const tr = (await (await fetch(`${hubUrl}/api/trace?token=t&n=500`)).json()).trace;
  ok(tr.filter((x) => x.kind === 'lead').length >= 4, 'every decision is in the trace');

  dash.close();
  await dA.close(); await dB.close(); await hub.close(); ai.close();
  console.log(`\n${total - failed}/${total} passed`);
  process.exit(failed ? 1 : 0);
}
main().catch((e) => { console.error(e); process.exit(1); });
