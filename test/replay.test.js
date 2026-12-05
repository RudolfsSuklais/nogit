'use strict';
process.env.KOPA_LANG = 'lv';
process.env.KOPA_TELEMETRY = '0'; // tests never send usage numbers (test/telemetry.test.js covers it)
// Replays the prompt/tool timings of a real two-person session (taken from the hub's event log on
// 2026-12-04, names changed) against a real hub and two real agents, with a slow coordinator.
// Real time is scaled 1:10 (the coordinator answered in 6-8 s there, 600-800 ms here).
//
// What went wrong in that session, and what this file pins down:
//   1. the verdict arrived after both sessions had edited the file          -> the first WRITE waits for it
//   2. after one conflict the pair stayed silent for 10 minutes             -> a new instruction is a new clash
//   3. a new prompt was taken as the answer "continue anyway"               -> it dismisses the question instead
//   4. the session that merely got an FYI was woken for it                  -> the FYI is quiet
// Run: node test/replay.test.js
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const net = require('net');
const WebSocket = require('ws');

let failed = 0; let total = 0;
function ok(cond, name, extra) { total++; if (!cond) failed++; console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${extra ? '  (' + extra + ')' : ''}`); }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, timeout = 4000) { const t0 = Date.now(); while (Date.now() - t0 < timeout) { const v = fn(); if (v) return v; await sleep(10); } return null; }
function freePort() { return new Promise((res) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)); }); }); }

// A coordinator that takes `latency` ms and says "conflict" when the new prompt and another session's last
// prompt are both about the button colour.
const AI = { latency: 700, calls: 0 };
function mockAI() {
  const about = (t) => /pog|kr[aā]s/i.test(t);
  return new Promise((res) => {
    const srv = http.createServer((req, resp) => {
      let b = ''; req.on('data', (c) => (b += c)); req.on('end', () => {
        AI.calls++;
        const body = JSON.parse(b || '{}');
        const user = String(((body.messages || [])[0] || {}).content || '');
        const mine = (/"""\n([\s\S]*?)\n"""/.exec(user) || [])[1] || '';
        let hit = null;
        for (const line of (user.split('ACTIVE SESSIONS:\n')[1] || '').split('\n')) {
          const m = /^- (\S+#\d+) .*last prompt: "([^"]*)"/.exec(line);
          if (m && about(mine) && about(m[2])) { hit = m[1]; break; }
        }
        const asks = /\?\s*$/.test(mine.trim()); // a real coordinator answers "not a task" for a question
        if (asks) hit = null;
        const out = JSON.stringify({ task: asks ? null : about(mine) ? 'Pogas krāsa' : 'Cits darbs', conflict: hit ? { with: hit, reason: 'Abi maina tās pašas pogas krāsu.', suggestion: 'Vienojieties.' } : null });
        setTimeout(() => {
          resp.writeHead(200, { 'content-type': 'application/json' });
          resp.end(JSON.stringify({ id: 'm', type: 'message', role: 'assistant', model: body.model, content: [{ type: 'text', text: out }], stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 } }));
        }, AI.latency);
      });
    });
    srv.listen(0, '127.0.0.1', () => res(srv));
  });
}

async function main() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kopa-replay-'));
  const ai = await mockAI();
  Object.assign(process.env, {
    KOPA_AI: 'api', KOPA_API_KEY: 'test', ANTHROPIC_BASE_URL: `http://127.0.0.1:${ai.address().port}`,
    KOPA_HOME: path.join(tmp, 'home'), KOPA_GATE_MAX_MS: '3000', KOPA_GATE_WAIT_MS: '2500', KOPA_GATE_ACK_MS: '300',
  });
  fs.mkdirSync(process.env.KOPA_HOME, { recursive: true });
  const hub = await require('../src/hub/server.js').start({ port: await freePort(), data: path.join(tmp, 'hub'), token: 't', project: 'replay', print: false });
  const hubUrl = `http://127.0.0.1:${hub.port}`;
  const A = path.join(tmp, 'anna'); const B = path.join(tmp, 'janis');
  fs.mkdirSync(A, { recursive: true }); fs.mkdirSync(B, { recursive: true });
  const PAGE = (c) => `<style>.pirkt { background: ${c}; }</style>\n<button class="pirkt">Pirkt</button>\n`;
  fs.writeFileSync(path.join(A, 'index.html'), PAGE('red'));
  const init = require('../src/agent/init.js');
  const daemon = require('../src/agent/daemon.js');
  const cwd0 = process.cwd();
  process.chdir(A); await init.run({ _: [], hub: hubUrl, token: 't', name: 'anna', 'hook-port': String(await freePort()) });
  process.chdir(B); await init.run({ _: [], hub: hubUrl, token: 't', name: 'janis', 'hook-port': String(await freePort()) });
  process.chdir(cwd0);
  const dA = await daemon.start({ root: A, print: false });
  const dB = await daemon.start({ root: B, print: false });
  await waitFor(() => fs.existsSync(path.join(B, 'index.html')), 5000);
  const dash = new WebSocket(`ws://127.0.0.1:${hub.port}/ws?token=t&role=dashboard&user=panelis`);
  await new Promise((r) => dash.on('open', r));
  const setMode = async (m) => { dash.send(JSON.stringify({ t: 'settings', conflictMode: m })); await sleep(120); };
  const trace = async () => (await (await fetch(`${hubUrl}/api/trace?token=t&n=2000`)).json()).trace;

  // one simulated Claude Code session
  function session(d, root, sid) {
    const base = (ev) => ({ session_id: sid, cwd: root, hook_event_name: ev });
    const S = { log: [], sid };
    const hook = async (ev, extra) => (await d.handleHook(ev, { ...base(ev), ...extra })) || {};
    S.start = () => hook('SessionStart', { source: 'startup' });
    S.prompt = async (text) => { S.t0 = Date.now(); S.log.length = 0; return hook('UserPromptSubmit', { prompt: text }); };
    S.read = () => hook('PreToolUse', { tool_name: 'Read', tool_input: { file_path: path.join(root, 'index.html') } });
    // an edit the way the real sessions did it (sed -i through Bash); returns what happened
    S.write = async (color) => {
      const cmd = `cd "${root}" && sed -i 's/background: [a-z]*/background: ${color}/' index.html`;
      const t = Date.now();
      const r = await hook('PreToolUse', { tool_name: 'Bash', tool_input: { command: cmd } });
      const waited = Date.now() - t;
      const hs = r.hookSpecificOutput || {};
      const res = { waited, at: Date.now() - S.t0, denied: hs.permissionDecision === 'deny', reason: hs.permissionDecisionReason || '', context: hs.additionalContext || '' };
      S.log.push(res);
      if (res.denied) return res;
      fs.writeFileSync(path.join(root, 'index.html'), PAGE(color));
      await hook('PostToolUse', { tool_name: 'Bash', tool_input: { command: cmd }, tool_response: { stdout: '' } });
      return res;
    };
    S.menu = async (answer) => {
      const ti = { questions: [{ header: 'kopa', question: 'Konflikts', options: [{ label: 'Turpināt tāpat' }, { label: 'Saskaņot ar anna' }, { label: 'Darīt ko citu' }] }] };
      await hook('PreToolUse', { tool_name: 'AskUserQuestion', tool_input: ti });
      await hook('PostToolUse', { tool_name: 'AskUserQuestion', tool_input: ti, tool_response: { answers: { Konflikts: answer } } });
    };
    S.stop = () => hook('Stop', {});
    S.state = () => d.hooks.sessions.get(sid);
    return S;
  }
  const anna = session(dA, A, 'sa');
  const janis = session(dB, B, 'sb');
  await anna.start(); await janis.start();
  await sleep(150);
  const colour = (root) => (/background: ([a-z]+)/.exec(fs.readFileSync(path.join(root, 'index.html'), 'utf8')) || [])[1];
  const settled = async (c) => !!(await waitFor(() => colour(A) === c && colour(B) === c, 3000));

  // ===== 1. "latest wins", both prompt within 1.3 s (real: 21:36:36 and 21:36:37) =====
  console.log('\n# 1. latest wins: anna asks for black, janis 1.3 s later for violet');
  await setMode('latest');
  let t0 = Date.now();
  await anna.prompt('izmaini index pogas krasu gradien melnu');
  await sleep(130);
  await janis.prompt('izmaini index pogas krasu violetu');
  // real timings: janis wrote 5.3 s after his prompt, anna 7.0 s after hers; the verdict took 8 s
  const [jw, aw] = await Promise.all([
    (async () => { await sleep(100); await janis.read(); await sleep(430); return janis.write('violet'); })(),
    (async () => { await sleep(170); await anna.read(); await sleep(530); return anna.write('black'); })(),
  ]);
  ok(aw.denied && /janis/.test(aw.reason) && /newer instruction/.test(aw.reason), 'the older prompt (anna) is stopped BEFORE her first write', `waited ${aw.waited} ms`);
  ok(!jw.denied && jw.waited >= 150, 'the newer prompt (janis) waits for the verdict, then writes', `waited ${jw.waited} ms`);
  const aw1x = await anna.write('black');
  ok(aw1x.denied, 'a second edit of the same batch by the loser is stopped too');
  ok(/newer and wins/.test(jw.context), 'janis is told that his instruction wins');
  ok(await settled('violet'), 'the file is violet on both machines, nothing of black in it', `anna ${colour(A)}, janis ${colour(B)}`);
  ok(Date.now() - t0 < 2500, 'the whole exchange took no longer than the coordinator needed', `${Date.now() - t0} ms`);
  await anna.stop(); await janis.stop();
  await sleep(100);
  ok(!anna.state().inbox.some((x) => x.kind === 'latest'), 'anna is not told a second time (no wake-up for the same notice)');

  // ===== 2. "ask", right after a settled "latest wins" pair (real: 21:51:16 / 21:51:17, nobody was asked) =====
  console.log('\n# 2. ask mode after the pair was settled once: a new instruction is a new clash');
  await setMode('ask');
  await anna.prompt('nomaini pogas krasu zalu');
  await sleep(100);
  await janis.prompt('pogas krasu uzliec sarkanu');
  // real: anna wrote 5.9 s after her prompt; janis only read the file (it was already red) and stopped
  const aw2p = (async () => { await sleep(190); await anna.read(); await sleep(400); return anna.write('green'); })();
  await sleep(100); await janis.read(); await sleep(520); await janis.stop();
  const aw2 = await aw2p;
  ok(!aw2.denied, 'the older prompt (anna) is not stopped in ask mode', `waited ${aw2.waited} ms`);
  const jc = await waitFor(() => { const s = janis.state(); return s.pendingConflict && !s.conflictDelivered ? s.pendingConflict : null; }, 2000);
  ok(!!jc && jc.mode === 'ask', 'the newer prompt (janis) gets the question, although the pair was settled a moment ago');
  await anna.stop();
  await sleep(150);
  let tr = await trace();
  const fyi = tr.filter((x) => x.kind === 'notify' && x.as === 'conflict').pop();
  ok(!!fyi && fyi.quiet === true && /^anna/.test(fyi.to), 'anna only gets a quiet FYI: her idle session is not woken for it');
  ok(!anna.state().inbox.some((x) => x.kind === 'conflict' && !x.quiet), 'nothing in anna\'s inbox can wake her');

  // ===== 3. janis ignores the question and types a new instruction (real: 21:52:35, counted as "continue") =====
  console.log('\n# 3. a new prompt is not the answer "continue anyway"');
  await janis.prompt('piogas krasu zilu');
  await sleep(100); await janis.read();
  const jw3 = await janis.write('blue');
  ok(jw3.denied && /AskUserQuestion/.test(jw3.reason) && /Turpināt tāpat/.test(jw3.reason), 'the new instruction is analysed again and janis is asked with the menu before he writes', `waited ${jw3.waited} ms`);
  // real 22:41:20: Claude sent two Edits in one batch; the first was stopped, the second went into the file
  const jw3x = await janis.write('blue');
  ok(jw3x.denied && colour(B) !== 'blue', 'a second edit of the same batch is stopped too while the question is unanswered', `file ${colour(B)}`);
  tr = await trace();
  ok(tr.some((x) => x.kind === 'ack' && x.decision === 'dismiss'), 'the ignored question is recorded as dismissed, not as "proceed"');
  await janis.menu('Turpināt tāpat');
  const jw3b = await janis.write('blue');
  ok(!jw3b.denied && (await settled('blue')), 'after "Turpināt tāpat" the write goes through', `file ${colour(A)}`);
  await janis.stop();
  await sleep(100);

  // ===== 4. both prompt again 0.7 s apart (real: 21:52:56 / 21:52:57, nobody was asked, one edit was lost) =====
  console.log('\n# 4. both prompt again 0.7 s apart');
  await anna.prompt('nomaini krasu melnu');
  await sleep(70);
  await janis.prompt('pogas krasu brunu');
  const [aw4, jw4] = await Promise.all([
    (async () => { await sleep(190); await anna.read(); await sleep(270); return anna.write('black'); })(),
    (async () => { await sleep(110); await janis.read(); await sleep(230); return janis.write('brown'); })(),
  ]);
  ok(!aw4.denied, 'anna (older) is not asked back: she writes', `waited ${aw4.waited} ms`);
  ok(jw4.denied && /AskUserQuestion/.test(jw4.reason), 'janis (newer) is asked before he overwrites her', `waited ${jw4.waited} ms`);
  ok(await settled('black'), 'until he answers, the file holds anna\'s black on both machines', `anna ${colour(A)}, janis ${colour(B)}`);
  await janis.menu('Darīt ko citu');
  await anna.stop(); await janis.stop();
  await sleep(100);

  // ===== 4b. a question is not an instruction (real 00:02:15: it made the other person get asked again) =====
  console.log('\n# 4b. a question from anna, an instruction from janis');
  await anna.prompt('kāda pogas krāsa tagad?');
  await sleep(15);
  await janis.prompt('nomaini pogas krasu uz peleku');
  await sleep(100); await janis.read();
  const jw4b = await janis.write('grey');
  ok(!jw4b.denied, 'janis is not asked again: anna only asked a question, her last instruction is the one he already answered about', `waited ${jw4b.waited} ms`);
  tr = await trace();
  ok(tr.some((x) => x.kind === 'prompt' && x.question && /^anna/.test(x.session)), 'the trace marks the prompt as a question');
  await anna.stop(); await janis.stop();
  await sleep(100);

  // ===== 5. unrelated work is never held =====
  console.log('\n# 5. unrelated prompts do not wait');
  await anna.prompt('pievieno kājenē saiti uz kontaktu lapu');
  await sleep(50);
  await janis.prompt('salabo login formas validāciju');
  await sleep(60);
  const [aw5, jw5] = await Promise.all([anna.write('black'), janis.write('black')]);
  ok(!aw5.denied && !jw5.denied && aw5.waited < 150 && jw5.waited < 150, 'no wait and no question for unrelated prompts', `anna ${aw5.waited} ms, janis ${jw5.waited} ms`);
  await anna.stop(); await janis.stop();

  // ===== the decision trace explains all of it =====
  console.log('\n# trace');
  await sleep(900);
  tr = await trace();
  const kinds = new Set(tr.map((x) => x.kind));
  ok(['prompt', 'analysis', 'verdict', 'raise', 'skip', 'gate', 'notify', 'ack'].every((k) => kinds.has(k)), 'the hub trace has every decision kind', [...kinds].join(' '));
  ok(fs.existsSync(path.join(tmp, 'hub', 'trace.log')) && fs.readFileSync(path.join(tmp, 'hub', 'trace.log'), 'utf8').split('\n').length > 20, 'the hub trace is written to trace.log');
  const local = fs.existsSync(path.join(process.env.KOPA_HOME, 'trace.log')) ? fs.readFileSync(path.join(process.env.KOPA_HOME, 'trace.log'), 'utf8') : '';
  ok(/"gate-wait"/.test(local) && /"deny"/.test(local) && /"answer"/.test(local), 'the agents\' trace has gate waits, stops and answers');

  // `kopa trace` prints it as one readable timeline
  const chunks = []; const w0 = process.stdout.write.bind(process.stdout);
  process.stdout.write = (c) => { chunks.push(String(c)); return true; };
  try { await require('../src/agent/tracecli.js').run({ cwd: A, n: 400 }); } finally { process.stdout.write = w0; }
  const printed = chunks.join('');
  ok(/JAUTĀJUMS sesijai janis#1/.test(printed) && /JAUNĀKAIS UZVAR: uzvar janis#1/.test(printed) && /gaidīja \d+ ms/.test(printed) && /APTURĒTS: jaunāka norāde/.test(printed) && /konflikts NAV pacelts/.test(printed),
    'kopa trace prints questions, winners, waits, stops and the reason for every skipped conflict');
  if (process.env.SHOW_TRACE) console.log(printed);

  dash.close();
  await dA.close(); await dB.close(); await hub.close(); ai.close();
  console.log(`\n${total - failed}/${total} passed`);
  process.exit(failed ? 1 : 0);
}
main().catch((e) => { console.error(e); process.exit(1); });
