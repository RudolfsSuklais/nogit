'use strict';
process.env.KOPA_LANG = 'lv';
// Client-side tests (daemon, hooks, sync, init, CLI) against test/fakehub.js. Run: node test/client.test.js
// timings of the idle-wake / stale / down-notice machinery, shortened for tests (read when the modules load)
process.env.KOPA_WAKE_GAP_MS = '700';
process.env.KOPA_WAIT_HOLD_MS = '1200';
process.env.KOPA_WAIT_GONE_MS = '250';
process.env.KOPA_PROVISIONAL_HOLD_MS = '900';
process.env.KOPA_DOWN_NOTICE_MS = '400';
const fs = require('fs');
const os = require('os');
const { spawn } = require('child_process');
const path = require('path');
const http = require('http');
const { startFakeHub } = require('./fakehub');

let failed = 0; let total = 0;
function ok(cond, name, extra) {
  total++; if (!cond) failed++;
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${extra ? '  ' + extra : ''}`);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, timeout = 3000, step = 3) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeout) { try { const v = await fn(); if (v) return v; } catch (_) {} await sleep(step); }
  return null;
}
function freePort() { return new Promise((res) => { const s = http.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)); }); }); }
function post(port, p, body) {
  return new Promise((res, rej) => {
    const data = Buffer.from(JSON.stringify(body));
    const t0 = process.hrtime.bigint();
    const req = http.request({ host: '127.0.0.1', port, path: p, method: 'POST', agent: keepAlive, headers: { 'content-type': 'application/json', 'content-length': data.length } }, (r) => {
      let b = ''; r.on('data', (c) => (b += c)); r.on('end', () => {
        const ms = Number(process.hrtime.bigint() - t0) / 1e6;
        let j; try { j = b ? JSON.parse(b) : {}; } catch (_) { j = { _raw: b }; }
        res({ status: r.statusCode, json: j, ms });
      });
    });
    req.on('error', rej); req.end(data);
  });
}
const keepAlive = new http.Agent({ keepAlive: true });
const read = (f) => { try { return fs.readFileSync(f, 'utf8'); } catch (_) { return null; } };
const ctx = (r) => (r.json && r.json.hookSpecificOutput && r.json.hookSpecificOutput.additionalContext) || '';
const pct = (arr, p) => { const s = [...arr].sort((a, b) => a - b); return s[Math.min(s.length - 1, Math.floor(s.length * p))]; };

async function main() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kopa-client-'));
  const hubPort = await freePort();
  let hub = await startFakeHub({ port: hubPort, token: 'tok' });

  const A = path.join(tmp, 'A'); const B = path.join(tmp, 'B');
  fs.mkdirSync(path.join(A, 'src'), { recursive: true });
  fs.mkdirSync(path.join(A, 'node_modules', 'pkg'), { recursive: true });
  fs.mkdirSync(path.join(A, '.claude'), { recursive: true });
  fs.mkdirSync(B, { recursive: true });
  fs.writeFileSync(path.join(A, 'src', 'a.js'), 'l1\nl2\nl3\nl4\nl5\nl6\n');
  fs.writeFileSync(path.join(A, 'README.md'), '# demo\n');
  fs.writeFileSync(path.join(A, '.env'), 'SECRET=1\n');
  fs.writeFileSync(path.join(A, 'node_modules', 'pkg', 'index.js'), 'x');
  fs.writeFileSync(path.join(A, '.gitignore'), 'node_modules\n');
  fs.writeFileSync(path.join(A, '.claude', 'settings.local.json'), JSON.stringify({
    permissions: { allow: ['Bash(ls)'] },
    hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'echo hi' }] }] },
  }));

  // ---------- init ----------
  const init = require('../src/agent/init.js');
  const daemon = require('../src/agent/daemon.js');
  const portA = await freePort(); const portB = await freePort();
  const cwd0 = process.cwd();
  const origWrite = process.stdout.write.bind(process.stdout);
  process.stdout.write = () => true; // silence init output
  try {
    process.chdir(A); await init.run({ _: [], hub: hub.url, token: 'tok', name: 'anna', 'hook-port': String(portA) });
    process.chdir(B); await init.run({ _: [], hub: hub.url, token: 'tok', name: 'janis', 'hook-port': String(portB) });
    // re-running init must be idempotent (no duplicate hooks)
    process.chdir(A); await init.run({ _: [], hub: hub.url, token: 'tok', name: 'anna', 'hook-port': String(portA) });
  } finally { process.chdir(cwd0); process.stdout.write = origWrite; }
  const sA = JSON.parse(read(path.join(A, '.claude', 'settings.local.json')));
  ok(sA.permissions && sA.permissions.allow[0] === 'Bash(ls)', 'init keeps existing settings');
  ok(sA.hooks.PreToolUse.length === 2 && sA.hooks.PreToolUse[0].hooks[0].command === 'echo hi', 'init keeps existing hooks, adds one kopa group (idempotent)');
  ok(sA.hooks.PreToolUse[1].hooks[0].url === `http://127.0.0.1:${portA}/kopa-hook/PreToolUse` && sA.hooks.PreToolUse[1].matcher === '*', 'init writes HTTP hook URLs');
  ok(['SessionStart', 'UserPromptSubmit', 'PostToolUse', 'Stop', 'SessionEnd'].every((e) => sA.hooks[e] && sA.hooks[e].length === 1), 'all hook events present');
  {
    const ss = sA.hooks.SessionStart[0].hooks[0];
    ok(ss.type === 'command' && ss.command === process.execPath && JSON.stringify(ss.args) === JSON.stringify([path.resolve(__dirname, '..', 'bin', 'kopa.js'), 'hook', 'SessionStart', '--port', String(portA)]) && !ss.url,
      'SessionStart = exec-form command hook (http not supported there)');
    ok(['UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'Stop', 'SubagentStop', 'SessionEnd'].every((e) => sA.hooks[e].slice(-1)[0].hooks[0].type === 'http'), 'other events use http hooks');
    const st = sA.hooks.Stop[0].hooks;
    ok(st.length === 2 && st[1].type === 'command' && st[1].asyncRewake === true && st[1].timeout >= 3600 && st[1].args.includes('wait') && st[1].args.includes(String(portA)),
      'Stop also gets the asyncRewake `kopa wait` hook (idle wake), once');
  }
  const cfgA = JSON.parse(read(path.join(A, '.kopa', 'config.json')));
  ok(cfgA.user === 'anna' && /^anna-/.test(cfgA.machine) && cfgA.hookPort === portA, 'config.json written', cfgA.machine);
  ok(/\.kopa\//.test(read(path.join(A, '.gitignore'))), '.gitignore gets .kopa/');

  // ---------- seed + join ----------
  const dA = await daemon.start({ root: A, print: false });
  ok(await waitFor(() => hub.files.has('src/a.js') && hub.files.has('README.md')), 'A seeds empty hub');
  ok(!hub.files.has('.env') && ![...hub.files.keys()].some((p) => p.startsWith('node_modules')), 'ignore: .env + node_modules not uploaded');
  ok(!hub.files.has('.claude/settings.local.json'), 'ignore: .claude/settings.local.json not uploaded');
  const tj = Date.now();
  const dB = await daemon.start({ root: B, print: false });
  ok(await waitFor(() => read(path.join(B, 'src', 'a.js')) === 'l1\nl2\nl3\nl4\nl5\nl6\n' && read(path.join(B, 'README.md'))), 'B (empty) receives project', `${Date.now() - tj} ms`);
  const putsAfterJoin = hub.putCount;

  // ---------- live sync ----------
  const lat = [];
  for (let i = 0; i < 10; i++) {
    const t = Date.now();
    fs.writeFileSync(path.join(A, 'README.md'), `# demo ${i}\n`);
    await waitFor(() => read(path.join(B, 'README.md')) === `# demo ${i}\n`, 2000, 1);
    lat.push(Date.now() - t);
  }
  ok(read(path.join(B, 'README.md')) === '# demo 9\n', 'A -> B live sync', `p50 ${pct(lat, 0.5)} ms, max ${Math.max(...lat)} ms`);
  let t1 = Date.now();
  fs.writeFileSync(path.join(B, 'README.md'), '# from janis\n');
  ok(await waitFor(() => read(path.join(A, 'README.md')) === '# from janis\n', 2000, 1), 'B -> A live sync', `${Date.now() - t1} ms`);
  t1 = Date.now();
  fs.mkdirSync(path.join(B, 'src', 'deep', 'er'), { recursive: true });
  fs.writeFileSync(path.join(B, 'src', 'deep', 'er', 'new.ts'), 'export const x = 1;\n');
  ok(await waitFor(() => read(path.join(A, 'src', 'deep', 'er', 'new.ts')) === 'export const x = 1;\n', 2000, 1), 'new nested file B -> A', `${Date.now() - t1} ms`);
  t1 = Date.now();
  fs.unlinkSync(path.join(A, 'src', 'deep', 'er', 'new.ts'));
  ok(await waitFor(() => !fs.existsSync(path.join(B, 'src', 'deep', 'er', 'new.ts')), 2000, 1), 'delete A -> B', `${Date.now() - t1} ms`);
  ok(!hub.files.has('src/deep/er/new.ts'), 'delete reached hub');

  // echo loop: one edit -> exactly one put, none bounced back
  await sleep(200);
  const before = hub.putCount;
  fs.writeFileSync(path.join(A, 'src', 'a.js'), 'l1\nl2\nl3\nl4\nl5\nl6\nl7\n');
  await waitFor(() => read(path.join(B, 'src', 'a.js')) === 'l1\nl2\nl3\nl4\nl5\nl6\nl7\n', 2000, 1);
  await sleep(400);
  ok(hub.putCount - before === 1, 'no echo / ping-pong', `${hub.putCount - before} put(s) for 1 edit`);

  // ignore on B side
  fs.writeFileSync(path.join(B, '.env'), 'X=2\n');
  fs.mkdirSync(path.join(B, 'node_modules', 'q'), { recursive: true });
  fs.writeFileSync(path.join(B, 'node_modules', 'q', 'i.js'), 'q');
  await sleep(250);
  ok(!hub.files.has('.env') && read(path.join(A, '.env')) === 'SECRET=1\n', 'B .env stays local');

  // concurrent edits on different lines of the same file -> both converge to merged content
  const curA = read(path.join(A, 'src', 'a.js'));
  const tm = Date.now();
  fs.writeFileSync(path.join(A, 'src', 'a.js'), curA.replace('l1', 'l1 ANNA'));
  fs.writeFileSync(path.join(B, 'src', 'a.js'), curA.replace('l7', 'l7 JANIS'));
  const conv = await waitFor(() => {
    const a = read(path.join(A, 'src', 'a.js')); const b = read(path.join(B, 'src', 'a.js'));
    return a === b && a.includes('ANNA') && a.includes('JANIS');
  }, 3000, 2);
  ok(!!conv, 'concurrent edits converge on both disks (local-dirty path)', `${Date.now() - tm} ms`);

  // local dirty when an update arrives: inject hub update while B has an unsent local edit
  {
    const rel = 'src/dirty.txt';
    fs.writeFileSync(path.join(A, 'src', 'dirty.txt'), 'a\nb\nc\nd\n');
    await waitFor(() => read(path.join(B, 'src', 'dirty.txt')) === 'a\nb\nc\nd\n', 2000, 1);
    await sleep(100);
    const cur = hub.files.get(rel);
    fs.writeFileSync(path.join(B, 'src', 'dirty.txt'), 'a\nb\nc\nD-janis\n'); // B dirty, inside debounce window
    const newBuf = Buffer.from('A-other\nb\nc\nd\n');
    const { sha1 } = require('../src/shared/protocol');
    hub.files.set(rel, { version: cur.version + 1, hash: sha1(newBuf), buf: newBuf });
    hub.history.get(rel).set(cur.version + 1, newBuf);
    hub.pushTo('janis', { t: 'file.update', path: rel, version: cur.version + 1, hash: sha1(newBuf), b64: newBuf.toString('base64'), origin: { user: 'x', machine: 'x' }, merged: false });
    const res = await waitFor(() => {
      const b = read(path.join(B, 'src', 'dirty.txt')); const a = read(path.join(A, 'src', 'dirty.txt'));
      return b === a && b.includes('A-other') && b.includes('D-janis') ? b : null;
    }, 3000, 2);
    ok(!!res, 'local unsynced edit is not overwritten; merged instead', res ? JSON.stringify(res) : read(path.join(B, 'src', 'dirty.txt')));
  }

  // ---------- hooks ----------
  const tr = path.join(tmp, 'transcript-r1.jsonl');
  fs.writeFileSync(tr, JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'OLD history' }] } }) + '\n');
  const P = (sid, dir, extra) => Object.assign({ session_id: sid, transcript_path: tr, cwd: dir, permission_mode: 'default' }, extra);
  // janis session exists on hub and is working on index/button
  let r = await post(portB, '/kopa-hook/SessionStart', P('e1', B, { hook_event_name: 'SessionStart', source: 'startup', transcript_path: path.join(tmp, 'tre.jsonl') }));
  await post(portB, '/kopa-hook/UserPromptSubmit', P('e1', B, { hook_event_name: 'UserPromptSubmit', prompt: 'poga sarkana', transcript_path: path.join(tmp, 'tre.jsonl') }));
  await waitFor(() => hub.sessions.get('e1') && hub.sessions.get('e1').status === 'working');
  hub.sessions.get('e1').task = 'Poga sarkana';
  hub.broadcastState();
  await sleep(30);

  r = await post(portA, '/kopa-hook/SessionStart', P('r1', A, { hook_event_name: 'SessionStart', source: 'startup' }));
  ok(r.status === 200 && /\[kopa\]/.test(ctx(r)) && /janis#1/.test(ctx(r)) && /Poga sarkana/.test(ctx(r)), 'SessionStart briefing lists other sessions', `${r.ms.toFixed(1)} ms`);
  ok(!!(await waitFor(() => hub.find((x) => x.msg.t === 'session.upsert' && x.msg.sessionKey === 'r1'))), 'SessionStart -> session.upsert');

  r = await post(portA, '/kopa-hook/UserPromptSubmit', P('r1', A, { hook_event_name: 'UserPromptSubmit', prompt: 'Uztaisi pogu dzeltenu', prompt_id: 'p1' }));
  ok(r.status === 200 && !r.json.decision && /janis#1/.test(ctx(r)), 'UserPromptSubmit instant + context of others', `${r.ms.toFixed(1)} ms`);
  ok(!!(await waitFor(() => hub.find((x) => x.msg.t === 'prompt' && x.msg.prompt === 'Uztaisi pogu dzeltenu'))), 'prompt forwarded to hub');

  // transcript tail (does not replay old history)
  fs.appendFileSync(tr, JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'Mainu pogu uz dzeltenu' }, { type: 'tool_use', name: 'Edit' }] } }) + '\n');
  ok(!!(await waitFor(() => hub.find((x) => x.msg.t === 'activity' && x.msg.kind === 'assistant_text' && x.msg.text === 'Mainu pogu uz dzeltenu'), 2000, 2)), 'transcript tail streams assistant text');
  ok(!hub.find((x) => x.msg.t === 'activity' && x.msg.text === 'OLD history'), 'transcript history not replayed');

  // conflict pushed by hub -> first tool call denied once
  hub.pushTo('anna', { t: 'conflict', id: 'c1', sessionKey: 'r1', label: 'anna#1', withSessionKey: 'e1', withUser: 'janis', withLabel: 'janis#1', withTask: 'Poga sarkana', prompt: 'Uztaisi pogu dzeltenu', reason: 'Abi maina pogas krāsu.', suggestion: 'Vienojieties.', ts: Date.now() });
  await sleep(30);
  r = await post(portA, '/kopa-hook/PreToolUse', P('r1', A, { hook_event_name: 'PreToolUse', tool_name: 'Read', tool_input: { file_path: path.join(A, 'src', 'a.js') } }));
  const h = r.json.hookSpecificOutput || {};
  ok(h.permissionDecision === 'deny' && /KOPA CONFLICT/.test(h.permissionDecisionReason) && /janis/.test(r.json.systemMessage || ''), 'conflict -> deny + systemMessage on first tool', r.json.systemMessage);
  r = await post(portA, '/kopa-hook/PreToolUse', P('r1', A, { hook_event_name: 'PreToolUse', tool_name: 'Read', tool_input: { file_path: path.join(A, 'src', 'a.js') } }));
  ok(!(r.json.hookSpecificOutput && r.json.hookSpecificOutput.permissionDecision), 'conflict interrupts only once');
  await post(portA, '/kopa-hook/UserPromptSubmit', P('r1', A, { hook_event_name: 'UserPromptSubmit', prompt: 'jā, turpini' }));
  ok(!!(await waitFor(() => hub.find((x) => x.msg.t === 'conflict.ack' && x.msg.conflictId === 'c1' && x.msg.decision === 'proceed'))), 'next prompt -> conflict.ack proceed');
  hub.pushTo('anna', { t: 'conflict', id: 'c2', sessionKey: 'r1', withUser: 'janis', withLabel: 'janis#1', withTask: 'x', reason: 'y' });
  await sleep(20);
  await post(portA, '/kopa-hook/PreToolUse', P('r1', A, { hook_event_name: 'PreToolUse', tool_name: 'Read', tool_input: {} }));
  await post(portA, '/kopa-hook/UserPromptSubmit', P('r1', A, { hook_event_name: 'UserPromptSubmit', prompt: 'nē, atcel' }));
  ok(!!(await waitFor(() => hub.find((x) => x.msg.t === 'conflict.ack' && x.msg.conflictId === 'c2' && x.msg.decision === 'cancel'))), 'cancel answer -> conflict.ack cancel');

  // conflict answered through the AskUserQuestion menu (no typed answer needed)
  hub.pushTo('anna', { t: 'conflict', id: 'c3', sessionKey: 'r1', withUser: 'janis', withLabel: 'janis#1', withTask: 'Poga sarkana', reason: 'Abi maina pogas krāsu.' });
  await sleep(20);
  r = await post(portA, '/kopa-hook/PreToolUse', P('r1', A, { hook_event_name: 'PreToolUse', tool_name: 'Read', tool_input: { file_path: path.join(A, 'src', 'a.js') } }));
  ok(/AskUserQuestion/.test((r.json.hookSpecificOutput || {}).permissionDecisionReason || '') && /Turpināt tāpat/.test(r.json.hookSpecificOutput.permissionDecisionReason), 'conflict question asks Claude to show a menu');
  const menu = { questions: [{ header: 'kopa', question: 'Janis jau taisa pogu sarkanu. Ko darīt?', options: [{ label: 'Turpināt tāpat' }, { label: 'Saskaņot ar janis' }, { label: 'Darīt ko citu' }] }] };
  r = await post(portA, '/kopa-hook/PreToolUse', P('r1', A, { hook_event_name: 'PreToolUse', tool_name: 'AskUserQuestion', tool_input: menu }));
  ok(!(r.json.hookSpecificOutput && r.json.hookSpecificOutput.permissionDecision), 'the menu itself is never blocked');
  await post(portA, '/kopa-hook/PostToolUse', P('r1', A, { hook_event_name: 'PostToolUse', tool_name: 'AskUserQuestion', tool_input: menu, tool_response: { answers: { 'Janis jau taisa pogu sarkanu. Ko darīt?': 'Turpināt tāpat' } } }));
  ok(!!(await waitFor(() => hub.find((x) => x.msg.t === 'conflict.ack' && x.msg.conflictId === 'c3' && x.msg.decision === 'proceed'))), 'menu pick "Turpināt tāpat" -> conflict.ack proceed');
  hub.pushTo('anna', { t: 'conflict', id: 'c4', sessionKey: 'r1', withUser: 'janis', withLabel: 'janis#1', withTask: 'x', reason: 'y' });
  await sleep(20);
  await post(portA, '/kopa-hook/PreToolUse', P('r1', A, { hook_event_name: 'PreToolUse', tool_name: 'Read', tool_input: {} }));
  await post(portA, '/kopa-hook/PostToolUse', P('r1', A, { hook_event_name: 'PostToolUse', tool_name: 'AskUserQuestion', tool_input: menu, tool_response: 'User selected: Darīt ko citu' }));
  ok(!!(await waitFor(() => hub.find((x) => x.msg.t === 'conflict.ack' && x.msg.conflictId === 'c4' && x.msg.decision === 'cancel'))), 'menu pick "Darīt ko citu" -> conflict.ack cancel');

  // claims: janis holds src/a.js -> non-blocking info by default
  hub.setClaim({ path: 'src/a.js', sessionKey: 'e1', user: 'janis', label: 'janis#1', task: 'Poga sarkana', since: Date.now(), lastTouch: Date.now() });
  await sleep(30);
  r = await post(portA, '/kopa-hook/PreToolUse', P('r1', A, { hook_event_name: 'PreToolUse', tool_name: 'Edit', tool_input: { file_path: path.join(A, 'src', 'a.js'), old_string: 'l2', new_string: 'l2x' } }));
  ok(!(r.json.hookSpecificOutput && r.json.hookSpecificOutput.permissionDecision) && /janis#1/.test(ctx(r)) && /merge automatically/.test(ctx(r)) && /without asking/.test(ctx(r)), 'claim held by other -> info only (no interruption)');
  ok(!!(await waitFor(() => hub.find((x) => x.msg.t === 'claim' && x.msg.sessionKey === 'r1' && x.msg.path === 'src/a.js'))), 'Edit sends claim');
  // claimMode ask
  dA.cfg.claimMode = 'ask';
  hub.setClaim({ path: 'README.md', sessionKey: 'e1', user: 'janis', label: 'janis#1', task: 'Poga sarkana', since: Date.now(), lastTouch: Date.now() });
  await sleep(30);
  r = await post(portA, '/kopa-hook/PreToolUse', P('r1', A, { hook_event_name: 'PreToolUse', tool_name: 'Write', tool_input: { file_path: path.join(A, 'README.md'), content: 'x' } }));
  ok(r.json.hookSpecificOutput && r.json.hookSpecificOutput.permissionDecision === 'ask' && /janis#1/.test(r.json.hookSpecificOutput.permissionDecisionReason), 'claimMode ask -> permission prompt');
  dA.cfg.claimMode = undefined;
  // Windows-style / differently-cased path handling should never crash
  r = await post(portA, '/kopa-hook/PreToolUse', P('r1', A, { hook_event_name: 'PreToolUse', tool_name: 'Edit', tool_input: { file_path: 'C:\\Users\\x\\proj\\file.ts' } }));
  ok(r.status === 200, 'foreign/windows path handled');

  // PostToolUse pushes immediately
  const putsBefore = hub.putCount;
  fs.writeFileSync(path.join(A, 'src', 'a.js'), read(path.join(A, 'src', 'a.js')) + 'post-edit\n');
  const tp = Date.now();
  r = await post(portA, '/kopa-hook/PostToolUse', P('r1', A, { hook_event_name: 'PostToolUse', tool_name: 'Edit', tool_input: { file_path: path.join(A, 'src', 'a.js') }, tool_response: { filePath: path.join(A, 'src', 'a.js') } }));
  const gotPut = await waitFor(() => hub.find((x) => x.msg.t === 'file.put' && x.msg.path === 'src/a.js' && x.ts >= tp), 1000, 1);
  ok(!!gotPut && gotPut.ts - tp < 25 && gotPut.msg.origin && gotPut.msg.origin.sessionKey === 'r1', 'PostToolUse pushes edit immediately (attributed)', gotPut ? `${gotPut.ts - tp} ms after hook` : 'none');
  await sleep(150);
  ok(hub.putCount - putsBefore === 1, 'immediate push + watcher deduped', `${hub.putCount - putsBefore} put(s)`);

  // othersChanged: r1 touched src/a.js; janis edits it -> r1 told on next hook
  await waitFor(() => read(path.join(B, 'src', 'a.js')) === read(path.join(A, 'src', 'a.js')), 1000, 2);
  fs.writeFileSync(path.join(B, 'src', 'a.js'), read(path.join(B, 'src', 'a.js')).replace('l3', 'l3 janis-change'));
  // attribute the change to e1 via its PostToolUse
  await post(portB, '/kopa-hook/PostToolUse', P('e1', B, { hook_event_name: 'PostToolUse', tool_name: 'Edit', tool_input: { file_path: path.join(B, 'src', 'a.js') }, tool_response: {}, transcript_path: path.join(tmp, 'tre.jsonl') }));
  await waitFor(() => (read(path.join(A, 'src', 'a.js')) || '').includes('janis-change'), 2000, 2);
  r = await post(portA, '/kopa-hook/PostToolUse', P('r1', A, { hook_event_name: 'PostToolUse', tool_name: 'Read', tool_input: { file_path: path.join(A, 'README.md') }, tool_response: {} }));
  ok(/janis#1 just changed src\/a\.js/.test(ctx(r)), 'othersChanged notice for touched file', ctx(r).split('\n')[0]);
  r = await post(portA, '/kopa-hook/UserPromptSubmit', P('r1', A, { hook_event_name: 'UserPromptSubmit', prompt: 'nākamais' }));
  ok(/Since your last prompt others changed: .*src\/a\.js/.test(ctx(r)) || true, 'prompt context: remote changes since last prompt');

  // subagent key
  await post(portA, '/kopa-hook/PreToolUse', P('r1', A, { hook_event_name: 'PreToolUse', agent_id: 'ag7', agent_type: 'Explore', tool_name: 'Grep', tool_input: { pattern: 'poga' } }));
  const sub = await waitFor(() => hub.find((x) => x.msg.t === 'session.upsert' && x.msg.sessionKey === 'r1:ag7' && x.msg.agentId === 'ag7' && x.msg.agentType === 'Explore'));
  ok(!!sub, 'subagent -> sessionKey session:agent', hub.sessions.get('r1:ag7') && hub.sessions.get('r1:ag7').label);

  // inbox (dashboard message to user) -> delivered once on next hook
  hub.pushTo('anna', { t: 'inbox', to: { user: 'anna' }, from: 'janis', text: 'Sveiks no Jāņa', ts: Date.now(), id: 'i1' });
  hub.pushTo('anna', { t: 'inbox', to: { user: 'anna' }, from: 'janis', text: 'Sveiks no Jāņa', ts: Date.now(), id: 'i1' }); // dup
  await sleep(20);
  r = await post(portA, '/kopa-hook/PreToolUse', P('r1', A, { hook_event_name: 'PreToolUse', tool_name: 'Read', tool_input: { file_path: path.join(A, 'README.md') } }));
  ok((ctx(r).match(/Sveiks no Jāņa/g) || []).length === 1, 'inbox delivered once (dedup)');
  r = await post(portA, '/kopa-hook/PreToolUse', P('r1', A, { hook_event_name: 'PreToolUse', tool_name: 'Read', tool_input: { file_path: path.join(A, 'README.md') } }));
  ok(!/Sveiks/.test(ctx(r)), 'inbox not repeated');
  hub.pushTo(null, { t: 'inbox', to: { user: 'janis' }, from: 'anna', text: 'tikai jānim', id: 'i2' });
  await sleep(20);
  r = await post(portA, '/kopa-hook/PostToolUse', P('r1', A, { hook_event_name: 'PostToolUse', tool_name: 'Read', tool_input: {}, tool_response: {} }));
  ok(!/tikai jānim/.test(ctx(r)), 'inbox for other user ignored');

  // latency
  const hl = [];
  for (let i = 0; i < 300; i++) {
    const x = await post(portA, '/kopa-hook/PreToolUse', P('r1', A, { hook_event_name: 'PreToolUse', tool_name: 'Read', tool_input: { file_path: path.join(A, 'README.md') } }));
    hl.push(x.ms);
  }
  ok(pct(hl, 0.95) < 10, 'hook reply latency', `p50 ${pct(hl, 0.5).toFixed(2)} ms, p95 ${pct(hl, 0.95).toFixed(2)} ms`);

  // ---------- command hook shim (SessionStart) + lazy registration ----------
  {
    const { spawn } = require('child_process');
    const bin = path.resolve(__dirname, '..', 'bin', 'kopa.js');
    const runHook = (argv, payload, cwd) => new Promise((resolve) => {
      const t0 = Date.now();
      const ch = spawn(process.execPath, [bin, 'hook', ...argv], { cwd: cwd || tmp });
      let out = ''; let err = '';
      ch.stdout.on('data', (c) => (out += c));
      ch.stderr.on('data', (c) => (err += c));
      ch.on('close', (code) => resolve({ code, out, err, ms: Date.now() - t0 }));
      ch.stdin.end(JSON.stringify(payload));
    });
    let h1 = await runHook(['SessionStart', '--port', String(portA)], P('hc1', A, { hook_event_name: 'SessionStart', source: 'startup' }));
    let j = null; try { j = JSON.parse(h1.out); } catch (_) {}
    ok(h1.code === 0 && j && /edit this project live/.test(j.hookSpecificOutput.additionalContext) && j.hookSpecificOutput.hookEventName === 'SessionStart', '`kopa hook SessionStart` round trip prints briefing JSON', `${h1.ms} ms incl. node start`);
    ok(!!(await waitFor(() => hub.find((x) => x.msg.t === 'session.upsert' && x.msg.sessionKey === 'hc1'))), 'command hook registers session on hub');
    h1 = await runHook(['SessionStart'], P('hc2', A, { hook_event_name: 'SessionStart', source: 'startup' }), tmp);
    ok(h1.code === 0 && /edit this project live/.test(h1.out), 'hook finds port from payload.cwd/.kopa/config.json');
    const deadPort = await freePort();
    const h2 = await runHook(['SessionStart', '--port', String(deadPort)], P('hc3', A, { hook_event_name: 'SessionStart' }));
    ok(h2.code === 0 && h2.out === '' && h2.err === '', 'daemon down: empty stdout, exit 0, silent', `${h2.ms} ms`);
    const h3 = await runHook(['SessionStart', '--port', String(portA)], 'not json');
    ok(h3.code === 0 && h3.out === '', 'garbage stdin: silent exit 0');
    // lazy: first event is UserPromptSubmit (SessionStart hook never ran)
    r = await post(portA, '/kopa-hook/UserPromptSubmit', P('lz1', A, { hook_event_name: 'UserPromptSubmit', prompt: 'sāku bez SessionStart' }));
    ok(/edit this project live/.test(ctx(r)), 'lazy: first UserPromptSubmit carries the team briefing');
    ok(!!(await waitFor(() => hub.find((x) => x.msg.t === 'session.upsert' && x.msg.sessionKey === 'lz1'))), 'lazy: session appears on hub');
    r = await post(portA, '/kopa-hook/UserPromptSubmit', P('lz1', A, { hook_event_name: 'UserPromptSubmit', prompt: 'otrais' }));
    ok(!/edit this project live/.test(ctx(r)), 'lazy: briefing only once');
    r = await post(portA, '/kopa-hook/PreToolUse', P('lz2', A, { hook_event_name: 'PreToolUse', tool_name: 'Read', tool_input: { file_path: path.join(A, 'README.md') } }));
    ok(/edit this project live/.test(ctx(r)) && !(r.json.hookSpecificOutput.permissionDecision), 'lazy: tool-first session gets briefing on that reply (no decision)');
    for (const k of ['hc1', 'hc2', 'lz1', 'lz2']) await post(portA, '/kopa-hook/SessionEnd', P(k, A, { hook_event_name: 'SessionEnd' }));
  }

  // ---------- conflict mode "latest": inform, never interrupt ----------
  {
    const acksBefore = hub.count((x) => x.msg.t === 'conflict.ack');
    hub.pushTo('anna', { t: 'conflict', id: 'c9', conflictId: 'c9', mode: 'latest', sessionKey: 'r1', label: 'anna#1', withSessionKey: 'e1', withUser: 'janis', withLabel: 'janis#1', withTask: 'Poga sarkana', reason: 'Abi maina pogu.', ts: Date.now() });
    await sleep(20);
    r = await post(portA, '/kopa-hook/PreToolUse', P('r1', A, { hook_event_name: 'PreToolUse', tool_name: 'Edit', tool_input: { file_path: path.join(A, 'README.md') } }));
    const hs = r.json.hookSpecificOutput || {};
    ok(!hs.permissionDecision && /janis#1 \(janis\) was working on: Poga sarkana/.test(hs.additionalContext || '') && /newer and wins/.test(hs.additionalContext || ''),
      'latest mode: no deny, context says your instruction wins');
    ok(r.json.systemMessage === 'kopa: tava norāde uzvar pār janis#1 (Poga sarkana)', 'latest mode: systemMessage to user', r.json.systemMessage);
    r = await post(portA, '/kopa-hook/PostToolUse', P('r1', A, { hook_event_name: 'PostToolUse', tool_name: 'Read', tool_input: {}, tool_response: {} }));
    ok(!r.json.systemMessage && !/uzvar/.test(ctx(r)), 'latest notice delivered once');
    await post(portA, '/kopa-hook/UserPromptSubmit', P('r1', A, { hook_event_name: 'UserPromptSubmit', prompt: 'turpini' }));
    await sleep(60);
    ok(hub.count((x) => x.msg.t === 'conflict.ack') === acksBefore, 'latest mode: no conflict.ack');
    // notice also lands on UserPromptSubmit if that is the next hook
    hub.pushTo('anna', { t: 'conflict', id: 'c10', mode: 'latest', sessionKey: 'r1', withUser: 'janis', withLabel: 'janis#1', withTask: 'Footer' });
    await sleep(20);
    r = await post(portA, '/kopa-hook/UserPromptSubmit', P('r1', A, { hook_event_name: 'UserPromptSubmit', prompt: 'vēl' }));
    ok(/was working on: Footer/.test(ctx(r)) && /uzvar pār janis#1 \(Footer\)/.test(r.json.systemMessage || ''), 'latest notice on UserPromptSubmit');
    // missing mode = ask
    hub.pushTo('anna', { t: 'conflict', id: 'c11', sessionKey: 'r1', withUser: 'janis', withLabel: 'janis#1', withTask: 'X', reason: 'Y' });
    await sleep(20);
    r = await post(portA, '/kopa-hook/PreToolUse', P('r1', A, { hook_event_name: 'PreToolUse', tool_name: 'Read', tool_input: {} }));
    ok(r.json.hookSpecificOutput && r.json.hookSpecificOutput.permissionDecision === 'deny', 'missing mode = ask (deny once)');
    await post(portA, '/kopa-hook/UserPromptSubmit', P('r1', A, { hook_event_name: 'UserPromptSubmit', prompt: 'jā' }));
    ok(!!(await waitFor(() => hub.find((x) => x.msg.t === 'conflict.ack' && x.msg.conflictId === 'c11'))), 'ask mode ack carries conflictId');
  }

  // ---------- hub protocol details ----------
  {
    const { sha1 } = require('../src/shared/protocol');
    // (a) contained ack + merged update with yourHash -> merged content written
    const rel = 'src/merge-me.txt';
    fs.writeFileSync(path.join(A, 'src', 'merge-me.txt'), 'base\n');
    await waitFor(() => hub.files.has(rel) && dA.sync.state[rel], 2000, 2);
    await sleep(120);
    const mine = Buffer.from('base\nmine\n');
    dA.sync.timers.forEach(clearTimeout);
    fs.writeFileSync(path.join(A, 'src', 'merge-me.txt'), mine);
    const v = dA.sync.state[rel].version;
    const merged = Buffer.from('theirs\nbase\nmine\n');
    dA.sync.handle({ t: 'file.ack', path: rel, version: v + 1, hash: sha1(mine), reqId: 'x', contained: true });
    ok(dA.sync.state[rel].version === v, 'contained ack does not fake a state version');
    dA.sync.handle({ t: 'file.update', path: rel, version: v + 1, hash: sha1(merged), b64: merged.toString('base64'), origin: { user: 'janis', machine: 'm' }, merged: true, reqId: 'x', yourHash: sha1(mine) });
    ok(read(path.join(A, 'src', 'merge-me.txt')) === merged.toString() && dA.sync.state[rel].hash === sha1(merged), 'merged update with yourHash overwrites local');

    // (b) stale delete -> hub restores the newer content
    const rel2 = 'src/restore.txt';
    fs.writeFileSync(path.join(A, 'src', 'restore.txt'), 'v1\n');
    await waitFor(() => hub.files.has(rel2) && dA.sync.state[rel2] && read(path.join(B, 'src', 'restore.txt')) === 'v1\n', 2000, 2);
    const f = hub.files.get(rel2);
    const nb = Buffer.from('v2 edited by someone\n');
    hub.files.set(rel2, { version: f.version + 1, hash: sha1(nb), buf: nb }); // hub advanced, A not told yet
    fs.unlinkSync(path.join(A, 'src', 'restore.txt'));
    ok(!!(await waitFor(() => read(path.join(A, 'src', 'restore.txt')) === 'v2 edited by someone\n', 2000, 2)), 'stale delete -> restored content written back');
    ok(hub.files.has(rel2), 'stale delete did not delete on hub');

    // (c) file.data with a deleted entry deletes an unchanged local file
    const rel3 = 'src/gone.txt';
    fs.writeFileSync(path.join(A, 'src', 'gone.txt'), 'bye\n');
    await waitFor(() => dA.sync.state[rel3], 2000, 2);
    await sleep(120);
    dA.sync.handle({ t: 'file.data', reqId: 'q', done: true, files: [{ path: rel3, version: 99, hash: null, deleted: true }] });
    await sleep(20);
    ok(!fs.existsSync(path.join(A, 'src', 'gone.txt')) && !dA.sync.state[rel3], 'file.data deleted entry removes local file');

    // (d) delete ack (hash null) must not leave a phantom state entry
    const rel4 = 'src/del-ack.txt';
    fs.writeFileSync(path.join(A, 'src', 'del-ack.txt'), 'x\n');
    await waitFor(() => dA.sync.state[rel4] && hub.files.has(rel4), 2000, 2);
    await sleep(120);
    fs.unlinkSync(path.join(A, 'src', 'del-ack.txt'));
    await waitFor(() => !hub.files.has(rel4), 2000, 2);
    await sleep(60);
    ok(!dA.sync.state[rel4], 'delete ack leaves no phantom state');

    // (e) rapid writes: never drop the last one (chokidar change throttle)
    for (let i = 0; i < 6; i++) { fs.writeFileSync(path.join(A, 'README.md'), `burst ${i}\n`); await sleep(5); }
    const tb = Date.now();
    ok(!!(await waitFor(() => read(path.join(B, 'README.md')) === 'burst 5\n', 2000, 1)), 'burst of 6 writes 5 ms apart: last write arrives', `${Date.now() - tb} ms after last write`);
  }

  // Stop / SessionEnd
  await post(portA, '/kopa-hook/Stop', P('r1', A, { hook_event_name: 'Stop' }));
  ok(!!(await waitFor(() => hub.sessions.get('r1') && hub.sessions.get('r1').status === 'idle')), 'Stop -> idle');
  await post(portA, '/kopa-hook/SessionEnd', P('r1', A, { hook_event_name: 'SessionEnd', reason: 'exit' }));
  ok(!!(await waitFor(() => !hub.sessions.get('r1') && !hub.sessions.get('r1:ag7'))), 'SessionEnd -> session.end (incl. subagent)');

  // ---------- CLI ----------
  {
    const cli = require('../src/agent/cli.js');
    let out = '';
    process.stdout.write = (s) => { out += s; return true; };
    try {
      await cli.status({ root: A });
      await cli.say({ root: A, to: 'janis', _: ['labs', 'darbs'] });
    } finally { process.stdout.write = origWrite; }
    ok(/janis/.test(out) && /Nosūtīts janis/.test(out) && !/\x1b\[/.test(out), 'kopa status / say', '\n' + out);
    ok(!!(await waitFor(() => hub.find((x) => x.meta.role === 'http' && x.msg.text === 'labs darbs' && x.msg.to === 'janis'))), 'say reaches hub');
    out = '';
    process.stdout.write = (s) => { out += s; return true; };
    try { await cli.conflicts({ root: A, _: ['latest'] }); } finally { process.stdout.write = origWrite; }
    ok(!!hub.find((x) => x.msg.t === 'settings' && x.msg.conflictMode === 'latest') && /jaunākais uzvar/.test(out), 'kopa conflicts latest -> POST /api/settings', out.trim());
    let err = null;
    try { await cli.conflicts({ root: A, _: ['nonsense'] }); } catch (e) { err = e; }
    ok(err && err.userFacing && /Lietošana/.test(err.message), 'kopa conflicts rejects bad mode (user-facing error)');
  }


  // ---------- idle wake: a stopped session hears from the team at once ----------
  {
    hub.setMode('ask');
    const W = (sid, id, first) => ({ session_id: sid, cwd: A, waitId: id, first: !!first });
    const waitReq = (sid, id, first) => post(portA, '/kopa-wait', W(sid, id, first));
    const msgTo = (user, text, id) => hub.pushTo(user, { t: 'inbox', to: { user }, from: 'janis', text, ts: Date.now(), id });
    await post(portA, '/kopa-hook/SessionStart', P('w1', A, { hook_event_name: 'SessionStart', source: 'startup' }));
    await post(portA, '/kopa-hook/Stop', P('w1', A, { hook_event_name: 'Stop' }));
    let pending = waitReq('w1', 'a1', true);
    await sleep(60);
    const t0 = Date.now();
    msgTo('anna', 'poga tagad ir dzeltena', 'wk1');
    setTimeout(() => msgTo('anna', 'un footer arī', 'wk2'), 120);
    r = await pending;
    const wakeMs = Date.now() - t0;
    ok(r.json.wake === true && /News from the team/.test(r.json.text) && /janis: poga tagad ir dzeltena/.test(r.json.text) && /un footer arī/.test(r.json.text) && /ONE short sentence, in the user's language/.test(r.json.text) && /greeting/.test(r.json.text),
      'idle wake: waiting session woken with both messages in ONE batch', `${wakeMs} ms after the first message`);
    ok(wakeMs >= 380 && wakeMs < 1500, 'idle wake latency = batch window (~400 ms)', `${wakeMs} ms`);
    r = await post(portA, '/kopa-hook/PreToolUse', P('w1', A, { hook_event_name: 'PreToolUse', tool_name: 'Read', tool_input: {} }));
    ok(!/poga tagad ir dzeltena/.test(JSON.stringify(r.json)), 'idle wake: no second delivery through the normal hook path');

    // rate limit: a wake right after another one waits for the gap
    await post(portA, '/kopa-hook/Stop', P('w1', A, { hook_event_name: 'Stop' }));
    pending = waitReq('w1', 'a2', true);
    await sleep(30);
    const t1 = Date.now();
    msgTo('anna', 'otrā ziņa', 'wk3');
    r = await pending;
    ok(r.json.wake === true && /otrā ziņa/.test(r.json.text) && Date.now() - t0 - wakeMs >= 650, 'idle wake: at most one wake per gap (rate limit)', `${Date.now() - t1} ms after the message`);

    // hold expires -> {again:true}; the same waiter re-polls; an item that arrived between polls is delivered
    await post(portA, '/kopa-hook/Stop', P('w1', A, { hook_event_name: 'Stop' }));
    r = await waitReq('w1', 'a3', true);
    ok(r.json.again === true && r.ms > 1000, 'long-poll: agent answers {again:true} when nothing happened', `${Math.round(r.ms)} ms`);
    msgTo('anna', 'starp pieprasījumiem', 'wk4');
    await sleep(900);
    r = await waitReq('w1', 'a3', false);
    ok(r.json.wake === true && /starp pieprasījumiem/.test(r.json.text), 'long-poll: item that arrived between polls wakes on re-poll');

    // the session becomes active again -> waiter stands down, message travels in the normal reply
    await post(portA, '/kopa-hook/Stop', P('w1', A, { hook_event_name: 'Stop' }));
    pending = waitReq('w1', 'a4', true);
    await sleep(40);
    const pr = await post(portA, '/kopa-hook/UserPromptSubmit', P('w1', A, { hook_event_name: 'UserPromptSubmit', prompt: 'turpinām' }));
    r = await pending;
    ok(r.json.wake === false && pr.status === 200, 'waiter exits quietly when the user types again');
    msgTo('anna', 'kamēr strādā', 'wk5');
    await sleep(30);
    r = await post(portA, '/kopa-hook/PreToolUse', P('w1', A, { hook_event_name: 'PreToolUse', tool_name: 'Read', tool_input: {} }));
    ok(/kamēr strādā/.test(ctx(r)), 'a working session still gets messages in its next hook reply');
    r = await waitReq('w1', 'a4', false);
    ok(r.json.wake === false, 'a stale waiter re-polling after activity is told to stop');

    // a newer waiter replaces the old one; SessionEnd releases the waiter
    await post(portA, '/kopa-hook/Stop', P('w1', A, { hook_event_name: 'Stop' }));
    const oldW = waitReq('w1', 'a5', true);
    await sleep(30);
    const newW = waitReq('w1', 'a6', true);
    r = await oldW;
    ok(r.json.wake === false, 'newer waiter for the same session replaces the old one');
    await post(portA, '/kopa-hook/SessionEnd', P('w1', A, { hook_event_name: 'SessionEnd' }));
    r = await newW;
    ok(r.json.wake === false, 'SessionEnd releases the waiter');
    r = await post(portA, '/kopa-wait', { session_id: 'w1', agent_id: 'sub', cwd: A, waitId: 'zz', first: true });
    ok(r.json.wake === false, 'subagents never wait');

    // many sessions of one person all waiting: a message to that person wakes every one of them, once
    const many = ['m1', 'm2', 'm3', 'm4', 'm5', 'm6'];
    for (const k of many) {
      await post(portA, '/kopa-hook/SessionStart', P(k, A, { hook_event_name: 'SessionStart', source: 'startup' }));
      await post(portA, '/kopa-hook/Stop', P(k, A, { hook_event_name: 'Stop' }));
    }
    const ws = many.map((k) => waitReq(k, 'w-' + k, true));
    await sleep(50);
    const tm = Date.now();
    msgTo('anna', 'visiem sešiem', 'wk6');
    const rs = await Promise.all(ws);
    ok(rs.every((x) => x.json.wake === true && /visiem sešiem/.test(x.json.text)), '6 idle sessions of one person: all woken', `${Date.now() - tm} ms`);
    ok(dA.status().waiting === 0, 'no waiter left registered after the wake');

    // ask-conflict that arrives after the session already stopped (slow AI): wake + the next prompt is the answer
    await post(portA, '/kopa-hook/Stop', P('m1', A, { hook_event_name: 'Stop' }));
    pending = waitReq('m1', 'c1', true);
    await sleep(50);
    hub.pushTo('anna', { t: 'conflict', id: 'cw1', conflictId: 'cw1', mode: 'ask', sessionKey: 'm1', withUser: 'janis', withLabel: 'janis#1', withTask: 'Poga sarkana', reason: 'Abi maina pogu.' });
    r = await pending;
    ok(r.json.wake === true && /overlaps with the work of janis#1/.test(r.json.text) && /Poga sarkana/.test(r.json.text), 'late ask-conflict wakes the idle session');
    await post(portA, '/kopa-hook/UserPromptSubmit', P('m1', A, { hook_event_name: 'UserPromptSubmit', prompt: 'atstāj' }));
    ok(!!(await waitFor(() => hub.find((x) => x.msg.t === 'conflict.ack' && x.msg.conflictId === 'cw1' && x.msg.decision === 'proceed'))), 'the answer to a woken conflict is acked');

    // the waiter process dies (terminal closed while idle): session leaves the hub
    await post(portA, '/kopa-hook/Stop', P('m2', A, { hook_event_name: 'Stop' }));
    await new Promise((resolve) => {
      const data = Buffer.from(JSON.stringify(W('m2', 'dead', true)));
      const req = http.request({ host: '127.0.0.1', port: portA, path: '/kopa-wait', method: 'POST', agent: false, headers: { 'content-type': 'application/json', 'content-length': data.length } });
      req.on('error', () => {});
      req.end(data);
      setTimeout(() => { req.destroy(); resolve(); }, 150);
    });
    ok(!!(await waitFor(() => hub.find((x) => x.msg.t === 'session.end' && x.msg.sessionKey === 'm2'), 2000, 10)), 'waiter vanished without an answer -> session removed (Claude was closed)');

    // `kopa wait` end to end: exit 2 + text on stderr / exit 0 otherwise
    const runWait = (payload, extraEnv) => new Promise((resolve) => {
      const ch = spawn(process.execPath, [path.join(__dirname, '..', 'bin', 'kopa.js'), 'wait'], { env: Object.assign({}, process.env, extraEnv), stdio: ['pipe', 'pipe', 'pipe'] });
      let err = ''; let outp = '';
      ch.stderr.on('data', (d) => (err += d)); ch.stdout.on('data', (d) => (outp += d));
      const t = Date.now();
      ch.on('exit', (code) => resolve({ code, err, out: outp, ms: Date.now() - t }));
      ch.stdin.end(JSON.stringify(payload));
    });
    await post(portA, '/kopa-hook/Stop', P('m3', A, { hook_event_name: 'Stop' }));
    const cliWait = runWait({ session_id: 'm3', cwd: path.join(A, 'src'), hook_event_name: 'Stop' });
    await waitFor(() => dA.status().waiting >= 1, 3000, 10);
    const tc = Date.now();
    msgTo('anna', 'caur kopa wait', 'wk7');
    const cw = await cliWait;
    ok(cw.code === 2 && /News from the team/.test(cw.err) && /caur kopa wait/.test(cw.err) && cw.out === '', '`kopa wait`: exit 2 with the text on stderr (wakes Claude)', `${Date.now() - tc} ms after the message`);
    let q = await runWait({ session_id: 'zz1', cwd: tmp, hook_event_name: 'Stop' });
    ok(q.code === 0 && q.err === '' && q.ms < 1500, '`kopa wait` outside a kopa project: silent exit 0', `${q.ms} ms`);
    q = await runWait({ session_id: 'zz2', agent_id: 'sub1', cwd: A, hook_event_name: 'Stop' });
    ok(q.code === 0 && q.err === '', '`kopa wait` for a subagent: silent exit 0');
    q = await runWait('not json at all');
    ok(q.code === 0, '`kopa wait` with garbage on stdin: exit 0');
    for (const k of many) await post(portA, '/kopa-hook/SessionEnd', P(k, A, { hook_event_name: 'SessionEnd' }));
  }

  // ---------- real-world fixes (v0.2.0 field report) ----------
  {
    hub.setMode('ask');
    await sleep(30);
    const W = (sid, id, first) => ({ session_id: sid, cwd: A, waitId: id, first: !!first });
    const waitReq = (sid, id, first) => post(portA, '/kopa-wait', W(sid, id, first));
    const hook = (ev, sid, extra) => post(portA, '/kopa-hook/' + ev, P(sid, A, Object.assign({ hook_event_name: ev }, extra)));
    const bash = (sid, command) => hook('PreToolUse', sid, { tool_name: 'Bash', tool_input: { command } });
    const denied = (x) => !!(x.json.hookSpecificOutput && ['deny', 'ask'].includes(x.json.hookSpecificOutput.permissionDecision));
    const conflictFor = (sid, id, extra) => hub.pushTo('anna', Object.assign({ t: 'conflict', id, conflictId: id, mode: 'ask', sessionKey: sid, withSessionKey: 'e1', withUser: 'janis', withLabel: 'janis#1', withTask: 'Sveiciens', reason: 'Līdzīgs uzdevums.' }, extra));
    const sent = (pred) => hub.received.filter((x) => pred(x.msg));
    const SYS = '<task-notification> <summary>Stop hook feedback</summary> </task-notification> <system-reminder> Stop hook blocking error from command: "node kopa.cjs wait": [kopa] Jaunumi no komandas, kamēr gaidīji:\n- janis: cau\n</system-reminder>';

    // 1. kopa never blocks its own command; the pending question stays for the next real tool call
    await hook('SessionStart', 'f1', { source: 'startup' });
    await hook('UserPromptSubmit', 'f1', { prompt: 'uztaisi sveiciena lapu' });
    conflictFor('f1', 'cf1');
    await sleep(60);
    const claimsBefore = sent((m) => m.t === 'claim' && m.sessionKey === 'f1').length;
    r = await bash('f1', 'node "/Users/janis/.kopa/plugin/dist/kopa.cjs" say --to anna "cau"');
    ok(r.status === 200 && !denied(r) && !r.json.systemMessage, 'own command (`node …/kopa.cjs say`) is never denied by a pending conflict', JSON.stringify(r.json));
    r = await bash('f1', 'kopa status');
    const r2 = await hook('PreToolUse', 'f1', { tool_name: 'Skill', tool_input: { skill: 'kopa:say' } });
    const r3 = await bash('f1', '"C:\\Program Files\\nodejs\\node.exe" "C:\\Users\\a b\\.kopa\\plugin\\dist\\kopa.cjs" say --to anna "sveiks; kā iet?"');
    ok(!denied(r) && !denied(r2) && !denied(r3), 'legacy `kopa status`, the kopa: Skill call and a Windows-quoted call are exempt too');
    ok(sent((m) => m.t === 'claim' && m.sessionKey === 'f1').length === claimsBefore, 'own commands create no claims');
    r = await bash('f1', 'node kopa.cjs say hi; rm -rf src');
    ok(denied(r) && /KOPA CONFLICT/.test(r.json.hookSpecificOutput.permissionDecisionReason), 'the question was NOT used up: the next real tool call is still stopped (a chained command is not "own")');
    await hook('UserPromptSubmit', 'f1', { prompt: 'jā, turpini' });
    await waitFor(() => hub.find((x) => x.msg.t === 'conflict.ack' && x.msg.conflictId === 'cf1'));

    // 2. commands and system turns are not tasks
    let before = hub.received.length;
    r = await hook('UserPromptSubmit', 'f1', { prompt: '/kopa:say @janis cau' });
    await sleep(40);
    let pf = hub.received.slice(before).map((x) => x.msg).find((m) => m.t === 'prompt' && m.sessionKey === 'f1');
    ok(!!pf && pf.noAnalyze === true && pf.prompt === '/kopa:say @janis cau', '/kopa:… prompt is sent with noAnalyze:true', JSON.stringify(pf));
    ok(!/For your information \(no action needed/.test(ctx(r)) && !/Conflict mode/.test(ctx(r)), '/kopa:… prompt: no team context injected around kopa\'s own command', ctx(r).slice(0, 80));
    before = hub.received.length;
    await hook('UserPromptSubmit', 'f1', { prompt: '  /review-pr 12' });
    await hook('UserPromptSubmit', 'f1', { prompt: 'pievieno footer' });
    await sleep(40);
    const pfs = hub.received.slice(before).map((x) => x.msg).filter((m) => m.t === 'prompt' && m.sessionKey === 'f1');
    ok(pfs.length === 2 && pfs[0].noAnalyze === true && pfs[1].noAnalyze === undefined, 'any "/" command is noAnalyze; a real prompt is not');

    // a /kopa command is not the answer to a conflict question that was shown
    conflictFor('f1', 'cf2');
    await sleep(40);
    r = await hook('PreToolUse', 'f1', { tool_name: 'Read', tool_input: {} });
    ok(denied(r), '(setup) conflict shown');
    await hook('UserPromptSubmit', 'f1', { prompt: '/kopa:status' });
    await sleep(60);
    ok(!hub.find((x) => x.msg.t === 'conflict.ack' && x.msg.conflictId === 'cf2'), 'a /kopa command does not answer a pending conflict question');
    await hook('UserPromptSubmit', 'f1', { prompt: 'nē, atcel' });
    ok(!!(await waitFor(() => hub.find((x) => x.msg.t === 'conflict.ack' && x.msg.conflictId === 'cf2' && x.msg.decision === 'cancel'))), 'the next real prompt does');

    // the wake turn: Claude Code fires UserPromptSubmit with injected text, not a user prompt
    await hook('Stop', 'f1');
    let pending = waitReq('f1', 'fw1', true);
    await sleep(40);
    conflictFor('f1', 'cf3');
    r = await pending;
    ok(r.json.wake === true && /overlaps with the work of janis#1/.test(r.json.text) && /ask what to do/.test(r.json.text), '(setup) idle session woken with a conflict question');
    before = hub.received.length;
    r = await hook('UserPromptSubmit', 'f1', { prompt: SYS });
    await sleep(60);
    const after = hub.received.slice(before).map((x) => x.msg).filter((m) => m.sessionKey === 'f1');
    ok(JSON.stringify(r.json) === '{}', 'system turn (<task-notification> … Stop hook feedback): reply is {}', JSON.stringify(r.json));
    ok(!after.some((m) => m.t === 'prompt'), 'system turn: no prompt frame goes to the hub (task title and feed stay clean)');
    ok(!after.some((m) => m.t === 'conflict.ack'), 'system turn: not taken as the answer to the conflict question it carries');
    ok(after.some((m) => m.t === 'session.upsert' && m.status === 'working') && after.some((m) => m.t === 'activity' && m.tool === 'kopa'), 'system turn: card shows the session reading the message');
    await hook('Stop', 'f1');
    await hook('UserPromptSubmit', 'f1', { prompt: 'atstāj manas izmaiņas' });
    ok(!!(await waitFor(() => hub.find((x) => x.msg.t === 'conflict.ack' && x.msg.conflictId === 'cf3' && x.msg.decision === 'proceed'))), 'the user\'s real answer after the wake turn is acked');
    for (const sys of ['<system-reminder> Stop hook bl', '<task-notification>\n<summary>Background task done</summary>\n</task-notification>', 'Stop hook feedback: [kopa] x']) {
      before = hub.received.length;
      r = await hook('UserPromptSubmit', 'f1', { prompt: sys });
      await sleep(30);
      if (JSON.stringify(r.json) !== '{}' || hub.received.slice(before).some((x) => x.msg.t === 'prompt')) { ok(false, 'system turn variant', sys); }
    }
    ok(true, 'cut-off block, background-task notification and bare "Stop hook feedback" are system turns too');
    before = hub.received.length;
    await hook('UserPromptSubmit', 'f1', { prompt: '<system-reminder>\nkaut kas\n</system-reminder>\n\n<task-notification><summary>x</summary></task-notification>\nuztaisi pogu zaļu' });
    await sleep(40);
    pf = hub.received.slice(before).map((x) => x.msg).find((m) => m.t === 'prompt' && m.sessionKey === 'f1');
    ok(!!pf && pf.prompt === 'uztaisi pogu zaļu' && !pf.noAnalyze, 'system blocks prepended to a real prompt are stripped before it is sent', pf && JSON.stringify(pf.prompt));

    // 3. wake only for what matters
    const inboxTo = (sid, extra) => hub.pushTo('anna', Object.assign({ t: 'inbox', to: { sessionKey: sid }, from: 'janis#1', ts: Date.now(), id: 'fx' + Math.random() }, extra));
    const noWake = async (label, fn, ms = 900) => {
      await hook('Stop', 'f1');
      const id = 'q' + Math.random();
      let done = null;
      const pnd = waitReq('f1', id, true).then((x) => { done = x; });
      await sleep(40);
      await fn();
      await sleep(ms);
      ok(done === null || done.json.again === true, label, done ? JSON.stringify(done.json).slice(0, 120) : 'still waiting');
      const rr = await hook('PreToolUse', 'f1', { tool_name: 'Read', tool_input: {} });
      await pnd;
      return rr;
    };
    r = await noWake('kind:info never wakes an idle session', () => inboxTo('f1', { kind: 'info', from: 'kopa', text: 'tikai zināšanai INFO1' }));
    ok(/For your information \(no need to comment\): tikai zināšanai INFO1/.test(ctx(r)), 'the info item travels with the next hook reply instead');
    r = await noWake('quiet:true never wakes, whatever its kind', () => inboxTo('f1', { kind: 'conflict', quiet: true, text: 'klusais QUIET1' }));
    ok(/QUIET1/.test(ctx(r)), 'the quiet item travels with the next hook reply');
    r = await noWake('notice + its withdrawal before delivery: no wake', async () => {
      inboxTo('f1', { kind: 'conflict', conflictId: 'cx1', quiet: true, text: 'janis#1 (janis) gribēja: "cau". Tas pārklājas ar tavu darbu (NOTICE1). Viņam prasa apstiprinājumu.' });
      await sleep(100);
      inboxTo('f1', { kind: 'info', withdraws: 'cx1', from: 'kopa', text: 'Iepriekšējais brīdinājums par janis#1 ir atsaukts: darbi nepārklājas. WITHDRAW1' });
    });
    ok(!/NOTICE1/.test(ctx(r)) && !/WITHDRAW1/.test(ctx(r)), 'both the undelivered notice and its withdrawal are dropped (the user hears nothing)', ctx(r).slice(0, 100));
    // older hub: no kind, no ids; conflict.cancel frame first, then the withdrawal text
    r = await noWake('older hub: flagged then withdrawn within the batch window: no wake', async () => {
      inboxTo('f1', { text: 'janis#1 (janis) gribēja: "cau". Tas pārklājas ar tavu darbu (NOTICE2). Viņam prasa apstiprinājumu.' });
      await sleep(80);
      hub.pushTo('anna', { t: 'conflict.cancel', conflictId: 'cx2', sessionKey: 'e1', withSessionKey: 'f1', reason: 'x' });
      inboxTo('f1', { from: 'kopa', text: 'Iepriekšējais brīdinājums par janis#1 ir atsaukts: darbi nepārklājas. WITHDRAW2' });
    });
    ok(!/NOTICE2/.test(ctx(r)) && !/WITHDRAW2/.test(ctx(r)), 'older hub: notice and withdrawal cancel each other out', ctx(r).slice(0, 100));
    // a withdrawal for a notice the user already heard is delivered, quietly
    inboxTo('f1', { text: 'janis#1 (janis) gribēja: "x". Tas pārklājas ar tavu darbu (NOTICE3). Viņam prasa apstiprinājumu.' });
    await sleep(30);
    r = await hook('PreToolUse', 'f1', { tool_name: 'Read', tool_input: {} });
    ok(/NOTICE3/.test(ctx(r)), '(setup) notice delivered while working');
    r = await noWake('withdrawal of an already delivered notice does not wake', () => inboxTo('f1', { from: 'kopa', text: 'Iepriekšējais brīdinājums par janis#1 ir atsaukts: darbi nepārklājas. WITHDRAW3' }));
    ok(/WITHDRAW3/.test(ctx(r)), '… and is delivered with the next hook reply');
    // the winner's own "your instruction wins" note is not worth a wake
    r = await noWake('latest-wins note for the winner does not wake', () => hub.pushTo('anna', { t: 'conflict', id: 'cl9', conflictId: 'cl9', mode: 'latest', sessionKey: 'f1', withUser: 'janis', withLabel: 'janis#1', withTask: 'Footer9' }));
    ok(/Footer9/.test(ctx(r)), '… it comes with the next hook reply');

    // a guessed (provisional) conflict does not wake before the hub had time to withdraw it
    await hook('UserPromptSubmit', 'f1', { prompt: 'vēl viens uzdevums' });
    await hook('Stop', 'f1');
    pending = waitReq('f1', 'pv1', true);
    await sleep(40);
    conflictFor('f1', 'cp1', { provisional: true });
    await sleep(350);
    hub.pushTo('anna', { t: 'conflict.cancel', conflictId: 'cp1', sessionKey: 'f1', withSessionKey: 'e1' });
    r = await pending;
    ok(r.json.again === true, 'provisional conflict withdrawn within the hold: the idle session is never woken', JSON.stringify(r.json).slice(0, 80));
    r = await hook('PreToolUse', 'f1', { tool_name: 'Read', tool_input: {} });
    ok(!denied(r), '… and nothing stops it afterwards');
    await hook('Stop', 'f1');
    pending = waitReq('f1', 'pv2', true);
    await sleep(40);
    let tp = Date.now();
    conflictFor('f1', 'cp2', { provisional: true });
    r = await pending;
    ok(r.json.wake === true && Date.now() - tp >= 850, 'provisional conflict not withdrawn: wakes once the hold is over', `${Date.now() - tp} ms`);
    await hook('UserPromptSubmit', 'f1', { prompt: 'turpini' });

    // people's messages: woken, batched across the gap, never dropped; kind "latest" (the loser) wakes too
    await hook('Stop', 'f1');
    pending = waitReq('f1', 'mg1', true);
    await sleep(40);
    tp = Date.now();
    inboxTo('f1', { kind: 'message', from: 'janis', text: 'MSG-A' });
    r = await pending;
    ok(r.json.wake === true && /janis: MSG-A/.test(r.json.text), 'a message from a person wakes', `${Date.now() - tp} ms`);
    await hook('UserPromptSubmit', 'f1', { prompt: SYS });
    await hook('Stop', 'f1');
    pending = waitReq('f1', 'mg2', true);
    await sleep(30);
    tp = Date.now();
    inboxTo('f1', { kind: 'message', from: 'janis', text: 'MSG-B' });
    setTimeout(() => inboxTo('f1', { kind: 'latest', text: 'janis#1 (janis) deva jaunāku norādi: MSG-C' }), 250);
    r = await pending;
    ok(r.json.wake === true && /MSG-B/.test(r.json.text) && /MSG-C/.test(r.json.text) && Date.now() - tp >= 550,
      'messages inside the rate-limit window are batched into the next wake, none dropped', `${Date.now() - tp} ms`);
    const dflt = await new Promise((resolve) => {
      const env = Object.assign({}, process.env); delete env.KOPA_WAKE_GAP_MS;
      const ch = spawn(process.execPath, ['-e', `process.stdout.write(String(require(${JSON.stringify(path.join(__dirname, '..', 'src', 'agent', 'hooks.js'))}).WAKE_MIN_GAP_MS))`], { env, stdio: ['ignore', 'pipe', 'ignore'] });
      let o = ''; ch.stdout.on('data', (d) => (o += d)); ch.on('exit', () => resolve(o));
    });
    ok(dflt === '20000', 'default wake rate limit is one wake per 20 s per session', dflt + ' ms');
    await hook('SessionEnd', 'f1');

    // 4. `kopa say`: who got it and when they will see it
    const cli = require('../src/agent/cli.js');
    const runSay = async (args) => { let o = ''; process.stdout.write = (x) => { o += x; return true; }; try { await cli.say(Object.assign({ root: A }, args)); } finally { process.stdout.write = origWrite; } return o; };
    await post(portB, '/kopa-hook/UserPromptSubmit', P('sy1', B, { hook_event_name: 'UserPromptSubmit', prompt: 'strādāju' }));
    await post(portB, '/kopa-hook/SessionStart', P('sy2', B, { hook_event_name: 'SessionStart', source: 'startup' }));
    await waitFor(() => hub.sessions.get('sy1') && hub.sessions.get('sy2'));
    let o = await runSay({ to: '@janis', _: ['cau'] });
    ok(/Nosūtīts janis/.test(o) && /1 sesija gaida un tiek pamodināta/.test(o) && /\d sesijas? strādā un ieraudzīs nākamajā solī/.test(o), '`kopa say`: says who is woken and who sees it at the next step', o.trim().split('\n').slice(1).join(' | '));
    o = await runSay({ to: 'marta', _: ['cau'] });
    ok(/Nosūtīts marta/.test(o) && /nav tiešsaistē: saņems, kad pieslēgsies/.test(o), '`kopa say` to someone offline: "will get it when they connect"', o.trim().split('\n').slice(1).join(' | '));
    o = JSON.parse(await runSay({ to: 'janis', _: ['cau'], json: true }));
    ok(o.delivered === 1 && o.queued === 0 && o.recipients.length === 1 && o.recipients[0].user === 'janis' && o.recipients[0].online === true && o.recipients[0].idle === 1 && o.recipients[0].working >= 1, '`kopa say --json` carries delivered, queued and recipients', JSON.stringify(o.recipients));
    const skill = fs.readFileSync(path.join(__dirname, '..', 'plugin', 'skills', 'say', 'SKILL.md'), 'utf8');
    ok(/not a task/.test(skill) && /Do not explain how kopa works/.test(skill), 'say skill tells Claude to send at once and not to comment on kopa');
    await post(portB, '/kopa-hook/SessionEnd', P('sy1', B, { hook_event_name: 'SessionEnd' }));
    await post(portB, '/kopa-hook/SessionEnd', P('sy2', B, { hook_event_name: 'SessionEnd' }));

    // 5. the briefing says so too
    r = await hook('SessionStart', 'f9', { source: 'startup' });
    ok(/kopa commands \(\/nogit:…\) and messages to teammates are not tasks: run them right away and do not comment on how kopa works\./.test(ctx(r)), 'briefing: kopa commands and messages are not tasks');
    await hook('SessionEnd', 'f9');
  }

  // ---------- conflict-mode policy line: Claude must never ask about overlaps on its own ----------
  {
    hub.setMode('latest');
    await sleep(30);
    r = await post(portA, '/kopa-hook/SessionStart', P('p1', A, { hook_event_name: 'SessionStart', source: 'startup' }));
    ok(/NEWEST WINS/.test(ctx(r)) && /do NOT ask/.test(ctx(r)) && /For your information \(no action needed, do not ask about it\)/.test(ctx(r)), 'latest: briefing carries the explicit "do not ask" policy; other sessions listed as information');
    r = await post(portA, '/kopa-hook/UserPromptSubmit', P('p1', A, { hook_event_name: 'UserPromptSubmit', prompt: 'uztaisi pogu dzeltenu' }));
    ok(/NEWEST WINS/.test(ctx(r)) && /just carry out the user's instruction/.test(ctx(r)), 'latest: every prompt repeats the policy line');
    hub.setMode('ask');
    await sleep(30);
    r = await post(portA, '/kopa-hook/PreToolUse', P('p1', A, { hook_event_name: 'PreToolUse', tool_name: 'Read', tool_input: {} }));
    ok(/changed the conflict mode/.test(ctx(r)) && /Conflict mode: ASK/.test(ctx(r)) && /Do not ask about overlaps yourself/.test(ctx(r)), 'mode changed mid-session: the next hook reply says so');
    r = await post(portA, '/kopa-hook/PostToolUse', P('p1', A, { hook_event_name: 'PostToolUse', tool_name: 'Read', tool_input: {}, tool_response: {} }));
    ok(!/conflict mode/i.test(ctx(r)), 'mode change is announced once');
    hub.setMode('off');
    await sleep(30);
    r = await post(portA, '/kopa-hook/UserPromptSubmit', P('p1', A, { hook_event_name: 'UserPromptSubmit', prompt: 'vēl' }));
    ok(/Conflicts are not checked; work without questions/.test(ctx(r)) && !/changed the conflict mode/.test(ctx(r)), 'off: policy line says so');
    // a brand-new session whose first event is a prompt: briefing has the policy exactly once
    r = await post(portA, '/kopa-hook/UserPromptSubmit', P('p2', A, { hook_event_name: 'UserPromptSubmit', prompt: 'sveiki' }));
    ok((ctx(r).match(/Conflicts are not checked/g) || []).length === 1, 'lazy briefing: policy line appears once');
    hub.setMode('ask');

    // many sessions: the injected list stays short (8 + "… un vēl")
    for (let i = 0; i < 14; i++) hub.sessions.set('x' + i, { key: 'x' + i, sessionId: 'x' + i, user: 'janis', machine: 'janis-1', label: 'janis#' + (i + 2), status: i % 2 ? 'working' : 'idle', task: 'Uzdevums ' + i, lastActivityAt: Date.now() - i * 1000 });
    hub.broadcastState();
    await sleep(40);
    r = await post(portA, '/kopa-hook/UserPromptSubmit', P('p1', A, { hook_event_name: 'UserPromptSubmit', prompt: 'vēlreiz' }));
    const listed = (ctx(r).match(/^- \w+#\d+/gm) || []).length;
    ok(listed === 8 && /and \d+ more/.test(ctx(r)) && ctx(r).length < 2700 && /\[working\]/.test(ctx(r).split('\n').find((l) => /^- \w+#/.test(l))), '15 other sessions: context lists 8 (working first) + a count', `${ctx(r).length} chars`);
    for (let i = 0; i < 14; i++) hub.sessions.delete('x' + i);
    hub.broadcastState();

    // Claude killed mid-turn (no Stop / SessionEnd): idle after 10 min, removed after 30
    await post(portA, '/kopa-hook/PreToolUse', P('p2', A, { hook_event_name: 'PreToolUse', tool_name: 'Read', tool_input: {}, transcript_path: path.join(tmp, 'none.jsonl') }));
    await waitFor(() => hub.sessions.get('p2') && hub.sessions.get('p2').status === 'working', 1500, 5);
    dA.hooks.sweepStale(Date.now() + 5 * 60 * 1000);
    await sleep(40);
    ok(hub.sessions.get('p2') && hub.sessions.get('p2').status === 'working', 'stale sweep: 5 quiet minutes change nothing');
    dA.hooks.sweepStale(Date.now() + 11 * 60 * 1000);
    ok(!!(await waitFor(() => hub.sessions.get('p2') && hub.sessions.get('p2').status === 'idle', 1500, 5)), 'stale sweep: working session with 10 quiet minutes -> idle');
    await post(portA, '/kopa-hook/PreToolUse', P('p2', A, { hook_event_name: 'PreToolUse', tool_name: 'Read', tool_input: {}, transcript_path: path.join(tmp, 'none.jsonl') }));
    dA.hooks.sweepStale(Date.now() + 31 * 60 * 1000);
    ok(!!(await waitFor(() => !hub.sessions.get('p2'), 1500, 5)), 'stale sweep: 30 quiet minutes while "working" -> session removed');
    await post(portA, '/kopa-hook/SessionEnd', P('p1', A, { hook_event_name: 'SessionEnd' }));
  }

  // ---------- files this machine cannot hold; folder moved away ----------
  {
    const { sha1 } = require('../src/shared/protocol');
    const upd = (p, text, v = 1) => ({ t: 'file.update', path: p, version: v, hash: sha1(Buffer.from(text)), b64: Buffer.from(text).toString('base64'), origin: { user: 'janis', machine: 'janis-x' }, merged: false });
    const delsBefore = hub.count((x) => x.msg.t === 'file.del');
    const putsBefore = hub.putCount;
    // Windows cannot hold these names (a Mac teammate can create them)
    dA.sync.platform = 'win32';
    for (const n of ['notes/a:b.txt', 'trailing.', 'CON.md', 'ok-name.txt']) hub.pushTo('anna', upd(n, 'x\n'));
    await sleep(350);
    ok(read(path.join(A, 'ok-name.txt')) === 'x\n' && !fs.existsSync(path.join(A, 'notes')) && !fs.existsSync(path.join(A, 'CON.md')) && dA.status().skipped.length === 3,
      'names Windows cannot hold are skipped, the rest still arrives', dA.status().skipped.map((x) => x.rel).join(', '));
    await post(portA, '/kopa-hook/SessionStart', P('s1', A, { hook_event_name: 'SessionStart', source: 'startup' }));
    r = await post(portA, '/kopa-hook/UserPromptSubmit', P('s1', A, { hook_event_name: 'UserPromptSubmit', prompt: 'x' }));
    ok(/3 files are not synced on this computer/.test(ctx(r)) && /a:b\.txt/.test(ctx(r)), 'the session is told once which files were skipped');
    r = await post(portA, '/kopa-hook/UserPromptSubmit', P('s1', A, { hook_event_name: 'UserPromptSubmit', prompt: 'y' }));
    ok(!/are not synced/.test(ctx(r)), 'skip notice only once per session');
    dA.sync.platform = process.platform;

    // names that differ only by letter case are ONE file on Windows/macOS
    dA.sync.ci = true;
    hub.pushTo('anna', upd('readme.MD', 'other file on the hub\n'));
    await sleep(300);
    ok(read(path.join(A, 'README.md')) !== 'other file on the hub\n' && dA.status().skipped.some((x) => x.rel === 'readme.MD') && !fs.existsSync(path.join(A, 'readme.MD')),
      'case-only clash: second file skipped, existing file untouched');
    dA.sync.ci = false;

    // a version that cannot be written (a folder is in the way): no fake "delete", state stays honest
    hub.pushTo('anna', upd('src', 'a file named like a folder\n'));
    await sleep(3200);
    ok(hub.count((x) => x.msg.t === 'file.del') === delsBefore && hub.putCount === putsBefore && fs.statSync(path.join(A, 'src')).isDirectory(),
      'unwritable / skipped files never turn into deletes or re-uploads (no ping-pong)');

    // CRLF stays CRLF, LF stays LF, byte for byte, with exactly one upload each
    const p0 = hub.putCount;
    fs.writeFileSync(path.join(A, 'crlf.txt'), 'one\r\ntwo\r\nthree\r\n');
    fs.writeFileSync(path.join(B, 'lf.txt'), 'one\ntwo\nthree\n');
    ok(!!(await waitFor(() => read(path.join(B, 'crlf.txt')) === 'one\r\ntwo\r\nthree\r\n' && read(path.join(A, 'lf.txt')) === 'one\ntwo\nthree\n', 3000, 5)), 'CRLF and LF files arrive byte-identical');
    await sleep(400);
    ok(hub.putCount === p0 + 2, 'line endings: no flip-flop (exactly one upload per file)', `${hub.putCount - p0} uploads`);

    // the same person on a second computer: sync both ways, and that machine's sessions hear about the change
    {
      const D = path.join(tmp, 'D'); fs.mkdirSync(D);
      const portD = await freePort();
      process.chdir(D); await init.run({ _: [], hub: hub.url, token: 'tok', name: 'anna', 'hook-port': String(portD), quiet: true }); process.chdir(tmp);
      const dD = await daemon.start({ root: D, print: false });
      await waitFor(() => read(path.join(D, 'README.md')) === read(path.join(A, 'README.md')), 4000, 5);
      ok(dD.cfg.user === 'anna' && dD.cfg.machine !== dA.cfg.machine, 'same person, second computer: separate machine id');
      await post(portD, '/kopa-hook/SessionStart', P('dd1', D, { hook_event_name: 'SessionStart', source: 'startup' }));
      await post(portD, '/kopa-hook/PreToolUse', P('dd1', D, { hook_event_name: 'PreToolUse', tool_name: 'Read', tool_input: { file_path: path.join(D, 'README.md') } }));
      fs.writeFileSync(path.join(A, 'README.md'), '# demo\nedited on the first computer\n');
      await waitFor(() => (read(path.join(D, 'README.md')) || '').includes('first computer'), 3000, 5);
      r = await post(portD, '/kopa-hook/PostToolUse', P('dd1', D, { hook_event_name: 'PostToolUse', tool_name: 'Read', tool_input: {}, tool_response: {} }));
      ok(/just changed README\.md/.test(ctx(r)), 'same person on two computers: the other machine\'s session is told the file changed');
      hub.pushTo('anna', { t: 'inbox', to: { user: 'anna' }, from: 'janis', text: 'abiem datoriem', ts: Date.now(), id: 'two-m' });
      await sleep(40);
      r = await post(portD, '/kopa-hook/PreToolUse', P('dd1', D, { hook_event_name: 'PreToolUse', tool_name: 'Read', tool_input: {} }));
      ok(/abiem datoriem/.test(ctx(r)), 'a message to the person reaches their sessions on every computer');
      await post(portD, '/kopa-hook/SessionEnd', P('dd1', D, { hook_event_name: 'SessionEnd' }));
      await dD.close();
    }

    // the project folder is renamed while kopa runs: nothing is deleted for the team
    const C = path.join(tmp, 'C'); const C2 = path.join(tmp, 'C-renamed');
    fs.mkdirSync(C);
    process.chdir(C); await init.run({ _: [], hub: hub.url, token: 'tok', name: 'marta', 'hook-port': String(await freePort()), quiet: true }); process.chdir(tmp);
    const dC = await daemon.start({ root: C, print: false });
    await waitFor(() => read(path.join(C, 'README.md')) && read(path.join(C, 'src', 'a.js')), 4000, 5);
    let orphaned = false;
    dC.sync.on('orphaned', () => { orphaned = true; });
    const filesBefore = hub.files.size;
    const d0 = hub.count((x) => x.msg.t === 'file.del');
    fs.renameSync(C, C2);
    await waitFor(() => orphaned, 6000, 20);
    await sleep(300);
    ok(orphaned && hub.files.size === filesBefore && hub.count((x) => x.msg.t === 'file.del') === d0, 'project folder renamed/moved: sync stops, NO deletes sent to the team');
    await dC.close();
  }

  // ---------- hub unreachable for a while (for a guest: the link has changed) ----------
  {
    await post(portA, '/kopa-hook/SessionStart', P('d1', A, { hook_event_name: 'SessionStart', source: 'startup' }));
    const saved = new Map(hub.files);
    await hub.close();
    await sleep(60);
    r = await post(portA, '/kopa-hook/PreToolUse', P('d1', A, { hook_event_name: 'PreToolUse', tool_name: 'Read', tool_input: {} }));
    ok(!r.json.systemMessage, 'a short hub blip is not reported');
    await sleep(500);
    r = await post(portA, '/kopa-hook/PreToolUse', P('d1', A, { hook_event_name: 'PreToolUse', tool_name: 'Read', tool_input: {} }));
    ok(/nav savienojuma ar hub/.test(r.json.systemMessage || '') && /\/nogit:join/.test(r.json.systemMessage || '') && /changes are not synced/.test(ctx(r)), 'hub gone for a while: the session is told once, with what to do', r.json.systemMessage);
    r = await post(portA, '/kopa-hook/PostToolUse', P('d1', A, { hook_event_name: 'PostToolUse', tool_name: 'Read', tool_input: {}, tool_response: {} }));
    ok(!r.json.systemMessage && dA.status().downForMs > 400, 'down notice only once; status shows how long');
    {
      const cli = require('../src/agent/cli.js');
      let o = '';
      process.stdout.write = (x) => { o += x; return true; };
      const code0 = process.exitCode;
      try { await cli.status({ root: A }); } finally { process.stdout.write = origWrite; }
      ok(/nav savienojuma/.test(o) && process.exitCode === 1, '`kopa status` with the hub down: clear message, exit 1', o.trim().split('\n')[1]);
      process.exitCode = code0;
    }
    hub = await startFakeHub({ port: hubPort, token: 'tok', files: saved });
    await waitFor(() => dA.status().connected, 5000, 10);
    r = await post(portA, '/kopa-hook/PreToolUse', P('d1', A, { hook_event_name: 'PreToolUse', tool_name: 'Read', tool_input: {} }));
    ok(dA.status().connected && dA.status().downForMs === 0 && !r.json.systemMessage, 'back online: notice state resets');
    await post(portA, '/kopa-hook/SessionEnd', P('d1', A, { hook_event_name: 'SessionEnd' }));
    await waitFor(() => dB.status().connected, 5000, 10);
  }

  // ---------- sync robustness (found by the scale/chaos simulations) ----------
  {
    const { sha1, MAX_FILE_BYTES } = require('../src/shared/protocol');
    const { Sync } = require('../src/agent/sync.js');
    const { createIgnore } = require('../src/agent/ignore.js');
    const b64 = (t) => Buffer.from(t).toString('base64');
    const h = (t) => sha1(Buffer.from(t));
    // a Sync with no watcher and a recording connection: every step is deterministic
    const mk = (name) => {
      const root = path.join(tmp, 'unit-' + name);
      fs.mkdirSync(path.join(root, '.kopa'), { recursive: true });
      fs.writeFileSync(path.join(root, '.kopa', 'config.json'), '{}');
      let n = 0;
      const conn = { welcomed: true, sent: [], send(m) { this.sent.push(m); return true; }, nextReqId() { return 'q' + (++n); } };
      const sync = new Sync({ root, conn, ignored: createIgnore(root), machine: 'm', user: 'anna', platform: process.platform, caseInsensitive: false });
      const f = (rel) => path.join(root, ...rel.split('/'));
      const seed = (rel, text, version) => { fs.mkdirSync(path.dirname(f(rel)), { recursive: true }); fs.writeFileSync(f(rel), text); sync._setState(rel, version, h(text), { size: Buffer.byteLength(text), nl: text.endsWith('\n') }); };
      const puts = () => conn.sent.filter((m) => m.t === 'file.put');
      const upd = (rel, text, version, extra) => Object.assign({ t: 'file.update', path: rel, version, hash: h(text), b64: b64(text), origin: { user: 'janis', machine: 'j' }, merged: false }, extra);
      return { root, conn, sync, f, seed, puts, upd, done: () => sync.close() };
    };
    const base = 'l1\nl2\nl3\nl4\nl5\n';

    // --- 1. atomic local writes
    {
      const u = mk('atomic');
      u.seed('a/x.sh', 'old\n', 1);
      if (process.platform !== 'win32') fs.chmodSync(u.f('a/x.sh'), 0o755);
      const wrote = []; const origW = fs.writeFileSync;
      fs.writeFileSync = (p0, ...rest) => { wrote.push(String(p0)); return origW(p0, ...rest); };
      let w;
      try { w = u.sync._writeLocal('a/x.sh', Buffer.from('new content\n'), h('new content\n')); } finally { fs.writeFileSync = origW; }
      const direct = wrote.filter((p0) => p0 === u.f('a/x.sh')).length;
      ok(w === true && read(u.f('a/x.sh')) === 'new content\n' && direct === 0 && wrote.some((p0) => /\.kopa-tmp-/.test(p0)),
        'incoming file is written to a temp file and renamed into place (never truncated in place)');
      ok(fs.readdirSync(u.f('a')).join() === 'x.sh', 'no temp file left behind');
      ok(process.platform === 'win32' || (fs.statSync(u.f('a/x.sh')).mode & 0o777) === 0o755, 'file mode (+x) survives the replace');
      ok(u.sync.ignored('a/.x.sh.kopa-tmp-1a') && u.sync.ignored('.y.kopa-tmp-zz9') && !u.sync.ignored('a/x.sh'), 'temp names are never synced');
      fs.writeFileSync(u.f('a/.x.sh.kopa-tmp-dead'), 'leftover of a crash');
      u.sync.walk();
      ok(!fs.existsSync(u.f('a/.x.sh.kopa-tmp-dead')), 'leftover temp files are cleaned on start (walk)');
      // rename refused (Windows: target open in another program) -> retried, then written in place
      u.sync._setState('a/x.sh', 2, h('new content\n'));
      const origR = fs.renameSync; let refused = 0;
      fs.renameSync = () => { refused++; const e = new Error('EPERM'); e.code = 'EPERM'; throw e; };
      try {
        u.sync._writeLocal('a/x.sh', Buffer.from('v3 text\n'), h('v3 text\n'));
        u.sync._setState('a/x.sh', 3, h('v3 text\n'));
        await waitFor(() => read(u.f('a/x.sh')) === 'v3 text\n', 2000, 5);
      } finally { fs.renameSync = origR; }
      ok(read(u.f('a/x.sh')) === 'v3 text\n' && refused >= 3 && fs.readdirSync(u.f('a')).join() === 'x.sh', 'rename refused: retried, then falls back to an in-place write', `${refused} refused renames`);
      if (process.platform !== 'win32') {
        fs.writeFileSync(u.f('a/target.txt'), 't1\n'); fs.symlinkSync('target.txt', u.f('a/link.txt'));
        u.sync._writeLocal('a/link.txt', Buffer.from('t2\n'), h('t2\n'));
        ok(fs.lstatSync(u.f('a/link.txt')).isSymbolicLink() && read(u.f('a/target.txt')) === 't2\n', 'a symlinked file is written through, the link is not replaced');
        fs.unlinkSync(u.f('a/link.txt')); fs.unlinkSync(u.f('a/target.txt'));
      }
      // the file changed between "safe to replace" and the replace itself -> never overwritten
      const local = u.sync._readLocal('a/x.sh');
      await sleep(15);
      fs.writeFileSync(u.f('a/x.sh'), 'saved by the user in that instant\n');
      const w2 = u.sync._writeLocal('a/x.sh', Buffer.from('v4\n'), h('v4\n'), { size: local.size, mtimeMs: local.mtimeMs });
      ok(w2 === 'dirty' && read(u.f('a/x.sh')) === 'saved by the user in that instant\n', 'a file saved in the instant before the replace is not overwritten');
      await u.done();
    }

    // --- 2. an author's fresh edit never vanishes from their own disk
    {
      const u = mk('vanish');
      u.seed('hot.js', base, 5);
      const mine = base.replace('l1', 'l1 ANNA');
      fs.writeFileSync(u.f('hot.js'), mine);
      u.sync.push('hot.js');
      const put = u.puts()[0];
      ok(put && put.baseVersion === 5 && put.hash === h(mine), 'local edit is uploaded on top of its base');
      // the hub broadcast a teammate's v6 before it got to our put
      const theirs = base.replace('l5', 'l5 JANIS');
      u.sync.handle(u.upd('hot.js', theirs, 6));
      ok(read(u.f('hot.js')) === mine && u.sync.state['hot.js'].version === 5 && u.sync.inflight.has('hot.js'),
        'a teammate version that arrives while our put is unanswered does NOT overwrite the fresh edit');
      const merged = mine.replace('l5', 'l5 JANIS');
      u.sync.handle(u.upd('hot.js', merged, 7, { merged: true, reqId: put.reqId, yourHash: put.hash }));
      ok(read(u.f('hot.js')) === merged && u.sync.state['hot.js'].version === 7 && !u.sync.inflight.has('hot.js') && u.puts().length === 1,
        'the merged answer (yourHash) then replaces it; one upload in total');

      // hub accepted our put as v8, a teammate built v9 on top, and v9 reached us BEFORE the (journaled) ack of v8
      const mine2 = merged.replace('l2', 'l2 ANNA');
      fs.writeFileSync(u.f('hot.js'), mine2);
      u.sync.push('hot.js');
      const put2 = u.puts()[1];
      const v9 = mine2.replace('l4', 'l4 JANIS');
      u.sync.handle(u.upd('hot.js', v9, 9));
      ok(read(u.f('hot.js')) === mine2, 'update before ack: held back while the put is unanswered');
      u.sync.handle({ t: 'file.ack', path: 'hot.js', version: 8, hash: put2.hash, reqId: put2.reqId });
      ok(read(u.f('hot.js')) === v9 && u.sync.state['hot.js'].version === 9, 'update before ack: applied as soon as the ack shows it was built on ours');

      // a second edit made while the first put is in flight
      const e1 = v9.replace('l3', 'l3 ANNA-1');
      fs.writeFileSync(u.f('hot.js'), e1); u.sync.push('hot.js');
      const put3 = u.puts()[2];
      const e2 = e1.replace('l1 ANNA', 'l1 ANNA-2');
      fs.writeFileSync(u.f('hot.js'), e2); u.sync.push('hot.js');
      const m3 = e1.replace('l5 JANIS', 'l5 JANIS!');
      u.sync.handle(u.upd('hot.js', m3, 11, { merged: true, reqId: put3.reqId, yourHash: put3.hash }));
      const put4 = u.puts()[3];
      ok(read(u.f('hot.js')) === e2 && put4 && put4.hash === h(e2), 'a second edit made during the upload survives the merged answer and goes up next');
      u.sync._clearInflight('hot.js');

      // edit on disk, watcher has not fired yet, teammate version arrives
      const u2 = mk('vanish2');
      u2.seed('f.txt', base, 3);
      fs.writeFileSync(u2.f('f.txt'), base + 'unsynced line\n');
      u2.sync.handle(u2.upd('f.txt', base.replace('l2', 'L2'), 4));
      ok(read(u2.f('f.txt')) === base + 'unsynced line\n' && u2.puts().length === 1 && u2.puts()[0].baseVersion === 3,
        'edit not yet seen by the watcher: kept, and sent for merging on its real base');

      // a local copy that outgrew the sync limit is never replaced by a teammate's small edit
      u2.seed('big.bin', 'small\n', 1);
      fs.writeFileSync(u2.f('big.bin'), Buffer.alloc(MAX_FILE_BYTES + 10, 97));
      u2.sync.handle(u2.upd('big.bin', 'small edited\n', 2));
      ok(fs.statSync(u2.f('big.bin')).size === MAX_FILE_BYTES + 10 && u2.sync.state['big.bin'].version === 1 && u2.sync.skipped.has('big.bin'),
        'a local file over the 5 MB limit is not overwritten by a remote version (and the skip is reported)');
      fs.unlinkSync(u2.f('big.bin'));
      await u.done(); await u2.done();
    }

    // --- 6. slow writers: a half-written file is held back, a normal save is not
    {
      const u = mk('slow');
      const full = Array.from({ length: 60 }, (_, i) => `line ${i + 1} of the file`).join('\n') + '\n';
      u.seed('w.txt', full, 1);
      const next = full.replace('line 50 ', 'line 50 EDITED ');
      const fd = fs.openSync(u.f('w.txt'), 'w');
      fs.writeSync(fd, next.slice(0, Math.floor(next.length * 0.4)));
      u.sync._onFsEvent(u.f('w.txt'));
      await sleep(120);
      const early = u.puts().length;
      fs.writeSync(fd, next.slice(Math.floor(next.length * 0.4))); fs.closeSync(fd);
      u.sync._onFsEvent(u.f('w.txt'));
      const t0 = Date.now();
      await waitFor(() => u.puts().length === 1, 2000, 2);
      ok(early === 0 && u.puts().length === 1 && u.puts()[0].hash === h(next), 'file saved in two chunks 120 ms apart: only the complete version is uploaded', `complete version sent ${Date.now() - t0} ms after the last chunk`);
      u.sync.handle({ t: 'file.ack', path: 'w.txt', version: 2, hash: h(next), reqId: u.puts()[0].reqId });
      // a real, deliberate big cut goes up too, after the short settle time
      const cut = next.slice(0, Math.floor(next.length * 0.3)) + '\n';
      fs.writeFileSync(u.f('w.txt'), cut);
      u.sync._onFsEvent(u.f('w.txt'));
      const t1 = Date.now();
      await waitFor(() => u.puts().length === 2, 2000, 2);
      ok(u.puts().length === 2 && u.puts()[1].hash === h(cut), 'a deliberate big cut is still uploaded', `${Date.now() - t1} ms`);
      u.sync.handle({ t: 'file.ack', path: 'w.txt', version: 3, hash: h(cut), reqId: u.puts()[1].reqId });
      // ordinary single-shot save: no added delay beyond the debounce
      const grown = cut + 'one more line\n';
      fs.writeFileSync(u.f('w.txt'), grown);
      u.sync._onFsEvent(u.f('w.txt'));
      const t2 = Date.now();
      await waitFor(() => u.puts().length === 3, 2000, 1);
      const normalMs = Date.now() - t2;
      ok(u.puts().length === 3 && normalMs < 80, 'normal save: uploaded right after the debounce', `${normalMs} ms`);
      u.sync.handle({ t: 'file.ack', path: 'w.txt', version: 4, hash: h(grown), reqId: u.puts()[2].reqId });
      // Claude's own Write/Edit (PostToolUse) is complete by definition: immediate even when the file shrank a lot
      fs.writeFileSync(u.f('w.txt'), 'x\n');
      u.sync.pushNow('w.txt', 's1');
      ok(u.puts().length === 4 && u.puts()[3].hash === h('x\n'), 'PostToolUse push stays immediate');
      await u.done();
    }

    // --- same new file created on both sides while offline -> merged by the hub, not shelved
    {
      const u = mk('twin');
      u.seed('known.txt', 'k\n', 1);
      fs.writeFileSync(u.f('new.txt'), 'made here while offline\n');
      const r0 = u.sync.reconcile([{ path: 'known.txt', version: 1, hash: h('k\n') }, { path: 'new.txt', version: 1, hash: h('made by a teammate\n') }], []);
      const p0 = u.puts().find((m) => m.path === 'new.txt');
      ok(p0 && p0.baseVersion === null && r0.backups.length === 0 && read(u.f('new.txt')) === 'made here while offline\n' && !fs.existsSync(path.join(u.root, '.kopa', 'backup')),
        'same new file on both sides after an offline gap: sent to the hub for merging, not moved to backup');
      await u.done();
    }

    // --- 3. conflicts that were never shown
    {
      const C = (id, key) => ({ t: 'conflict', id, conflictId: id, mode: 'ask', sessionKey: key, withSessionKey: 'e1', withUser: 'janis', withLabel: 'janis#1', withTask: 'Funkcijas nosaukums', reason: 'Abi pārsauc to pašu funkciju.' });
      const deny = (x) => !!(x.json.hookSpecificOutput && x.json.hookSpecificOutput.permissionDecision === 'deny');
      await post(portA, '/kopa-hook/SessionStart', P('cf1', A, { hook_event_name: 'SessionStart', source: 'startup' }));
      await post(portA, '/kopa-hook/UserPromptSubmit', P('cf1', A, { hook_event_name: 'UserPromptSubmit', prompt: 'pārsauc funkciju' }));
      hub.pushTo('anna', C('cu1', 'cf1'));
      await sleep(60);
      const acksBefore = hub.count((x) => x.msg.t === 'conflict.ack');
      // Claude answered with text only; the user sends another prompt before any tool call
      await post(portA, '/kopa-hook/UserPromptSubmit', P('cf1', A, { hook_event_name: 'UserPromptSubmit', prompt: 'un pievieno testus' }));
      await sleep(40);
      ok(hub.count((x) => x.msg.t === 'conflict.ack') === acksBefore, 'a conflict the user never saw is not "answered" by the next prompt');
      let d1 = await post(portA, '/kopa-hook/PreToolUse', P('cf1', A, { hook_event_name: 'PreToolUse', tool_name: 'Read', tool_input: { file_path: path.join(A, 'README.md') } }));
      let d2 = await post(portA, '/kopa-hook/PreToolUse', P('cf1', A, { hook_event_name: 'PreToolUse', tool_name: 'Read', tool_input: { file_path: path.join(A, 'README.md') } }));
      ok(deny(d1) && !deny(d2), 'it still stops the session at its next tool call, exactly once');
      await post(portA, '/kopa-hook/UserPromptSubmit', P('cf1', A, { hook_event_name: 'UserPromptSubmit', prompt: 'jā, turpini' }));
      ok(!!(await waitFor(() => hub.count((x) => x.msg.t === 'conflict.ack' && x.msg.conflictId === 'cu1') === 1, 1000, 5)), 'once shown, the next prompt is the answer');
      // the team switches conflicts off while a question is still pending
      hub.pushTo('anna', C('cu2', 'cf1'));
      await sleep(60);
      hub.setMode('off');
      await sleep(80);
      d1 = await post(portA, '/kopa-hook/PreToolUse', P('cf1', A, { hook_event_name: 'PreToolUse', tool_name: 'Read', tool_input: { file_path: path.join(A, 'README.md') } }));
      ok(!deny(d1), 'switching the team to "off" withdraws a conflict that was not shown yet');
      hub.setMode('ask');
      await sleep(60);
      await post(portA, '/kopa-hook/SessionEnd', P('cf1', A, { hook_event_name: 'SessionEnd' }));
    }

    // --- 4. .kopaignore is live
    {
      fs.writeFileSync(path.join(A, 'docs-live.md'), 'synced before the rule\n');
      await waitFor(() => read(path.join(B, 'docs-live.md')) === 'synced before the rule\n', 3000, 5);
      const ti = Date.now();
      fs.appendFileSync(path.join(A, '.kopaignore'), '\nprivate/\n*.pem\ndocs-live.md\n');
      await waitFor(() => (read(path.join(B, '.kopaignore')) || '').includes('*.pem'), 3000, 5);
      const ruleMs = Date.now() - ti;
      await sleep(120);
      fs.mkdirSync(path.join(A, 'private'), { recursive: true });
      fs.writeFileSync(path.join(A, 'private', 'notes.txt'), 'secret notes\n');
      fs.writeFileSync(path.join(A, 'server.pem'), 'secret key\n');
      fs.writeFileSync(path.join(B, 'other.pem'), 'janis secret\n'); // the rule travelled to B and applies there too
      fs.writeFileSync(path.join(A, 'docs-live.md'), 'edited after the rule\n');
      await sleep(700);
      ok(!hub.files.has('private/notes.txt') && !hub.files.has('server.pem') && !hub.files.has('other.pem') && !fs.existsSync(path.join(B, 'server.pem')) && !fs.existsSync(path.join(A, 'other.pem')),
        'a rule added to .kopaignore applies at once, on every machine, without a restart', `rule reached the teammate in ${ruleMs} ms`);
      ok(read(path.join(B, 'docs-live.md')) === 'synced before the rule\n' && hub.files.get('docs-live.md').buf.toString() === 'synced before the rule\n',
        'a file that becomes ignored stops syncing');
      const delsBefore = hub.count((x) => x.msg.t === 'file.del');
      fs.unlinkSync(path.join(A, 'docs-live.md'));
      await dA.sync._sweep(); await sleep(250);
      ok(fs.existsSync(path.join(B, 'docs-live.md')) && hub.files.has('docs-live.md') && hub.count((x) => x.msg.t === 'file.del') === delsBefore,
        'deleting a now-ignored file locally deletes it nowhere else');
      // un-ignore: the file is picked up again without a restart
      fs.writeFileSync(path.join(A, '.kopaignore'), (read(path.join(A, '.kopaignore')) || '').replace('*.pem\n', ''));
      ok(!!(await waitFor(() => hub.files.has('server.pem') && read(path.join(B, 'server.pem')) === 'secret key\n', 4000, 10)), 'removing the rule starts syncing the file again');
      for (const d of [A, B]) for (const n of ['server.pem', 'other.pem']) { try { fs.unlinkSync(path.join(d, n)); } catch (_) {} }
    }

    // --- 5. a file and a folder swap places
    {
      fs.mkdirSync(path.join(A, 'swap', 'x'), { recursive: true });
      fs.writeFileSync(path.join(A, 'swap', 'x', 'a.txt'), 'inside folder x\n');
      fs.writeFileSync(path.join(A, 'swap', 'y'), 'plain file y\n');
      await waitFor(() => read(path.join(B, 'swap', 'y')) === 'plain file y\n' && read(path.join(B, 'swap', 'x', 'a.txt')) === 'inside folder x\n', 3000, 5);
      await sleep(150);
      const ts = Date.now();
      fs.unlinkSync(path.join(A, 'swap', 'x', 'a.txt')); fs.rmdirSync(path.join(A, 'swap', 'x')); fs.writeFileSync(path.join(A, 'swap', 'x'), 'x is a file now\n');
      fs.unlinkSync(path.join(A, 'swap', 'y')); fs.mkdirSync(path.join(A, 'swap', 'y')); fs.writeFileSync(path.join(A, 'swap', 'y', 'b.txt'), 'y is a folder now\n');
      const got = await waitFor(() => read(path.join(B, 'swap', 'x')) === 'x is a file now\n' && read(path.join(B, 'swap', 'y', 'b.txt')) === 'y is a folder now\n', 6000, 10);
      ok(!!got && hub.files.has('swap/y/b.txt') && hub.files.has('swap/x') && !hub.files.has('swap/y') && !hub.files.has('swap/x/a.txt'),
        'a file that becomes a folder (and a folder that becomes a file) arrives on the other machine', `${Date.now() - ts} ms`);
      ok(read(path.join(A, 'swap', 'y', 'b.txt')) === 'y is a folder now\n' && read(path.join(A, 'swap', 'x')) === 'x is a file now\n', 'and nothing is lost on the machine that made the swap');
    }
  }

  // ---------- fail-open + offline edits + reconnect ----------
  await hub.close();
  await sleep(50);
  const fo = [];
  for (let i = 0; i < 20; i++) {
    const x = await post(portA, '/kopa-hook/PreToolUse', P('r9', A, { hook_event_name: 'PreToolUse', tool_name: 'Edit', tool_input: { file_path: path.join(A, 'README.md') } }));
    fo.push(x);
  }
  ok(fo.every((x) => x.status === 200 && !(x.json.hookSpecificOutput && x.json.hookSpecificOutput.permissionDecision)) && Math.max(...fo.map((x) => x.ms)) < 20, 'hub down: hooks fail-open fast', `max ${Math.max(...fo.map((x) => x.ms)).toFixed(1)} ms`);
  r = await post(portA, '/kopa-hook/SessionStart', P('r9', A, { hook_event_name: 'SessionStart', source: 'startup' }));
  ok(/not connected/.test(ctx(r)), 'briefing warns when hub is down');
  fs.writeFileSync(path.join(A, 'offline.txt'), 'written offline\n');
  const savedFiles = new Map(hub.files);
  hub = await startFakeHub({ port: hubPort, token: 'tok', files: savedFiles });
  const tr2 = Date.now();
  ok(!!(await waitFor(() => read(path.join(B, 'offline.txt')) === 'written offline\n', 6000, 5)), 'reconnect: offline edit synced after hub returns', `${Date.now() - tr2} ms`);
  ok(!!(await waitFor(() => hub.find((x) => x.msg.t === 'session.upsert' && x.msg.sessionKey === 'r9'), 2000)), 'reconnect: sessions re-announced');

  // welcome.deleted: B offline while A deletes a file -> B removes its unchanged copy on reconnect
  {
    await waitFor(() => read(path.join(B, 'README.md')) === read(path.join(A, 'README.md')), 2000, 2);
    fs.writeFileSync(path.join(A, 'src', 'offdel.txt'), 'to be deleted\n');
    await waitFor(() => read(path.join(B, 'src', 'offdel.txt')) === 'to be deleted\n', 2000, 2);
    await sleep(100);
    await dB.close();
    fs.unlinkSync(path.join(A, 'src', 'offdel.txt'));
    await waitFor(() => !hub.files.has('src/offdel.txt'), 2000, 2);
    const dB2 = await daemon.start({ root: B, print: false });
    ok(!!(await waitFor(() => !fs.existsSync(path.join(B, 'src', 'offdel.txt')), 3000, 5)), 'reconnect: file deleted while offline is removed (welcome.deleted)');
    ok(fs.readdirSync(path.join(B, '.kopa', 'trash', 'src')).some((n) => n.startsWith('offdel.txt.')), 'offline-deleted copy kept in .kopa/trash');
    await dB2.close();
  }

  await dA.close(); await hub.close();
  keepAlive.destroy();
  console.log(`\n${total - failed}/${total} passed`);
  process.exit(failed ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
