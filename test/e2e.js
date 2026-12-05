'use strict';
process.env.KOPA_LANG = 'lv';
process.env.KOPA_TELEMETRY = '0'; // tests never send usage numbers (test/telemetry.test.js covers it)
process.env.KOPA_CONFLICTS = process.env.KOPA_CONFLICTS || 'ask'; // these tests were written for the "ask" default; the team lead has its own test
// End-to-end: real hub + two real daemons (anna, janis) + simulated Claude Code hook calls
// + mock Anthropic API. Run: node test/e2e.js
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const WebSocket = require('ws');

const results = [];
let failed = 0;
function ok(cond, name, extra) {
  results.push(`${cond ? 'PASS' : 'FAIL'}  ${name}${extra ? '  ' + extra : ''}`);
  if (!cond) failed++;
  console.log(results[results.length - 1]);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, timeout = 3000, step = 5) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeout) {
    try { const v = await fn(); if (v) return v; } catch (_) {}
    await sleep(step);
  }
  return null;
}
function freePort() {
  return new Promise((res) => { const s = http.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)); }); });
}
function post(port, p, body) {
  return new Promise((res, rej) => {
    const data = Buffer.from(JSON.stringify(body));
    const t0 = process.hrtime.bigint();
    const req = http.request({ host: '127.0.0.1', port, path: p, method: 'POST', headers: { 'content-type': 'application/json', 'content-length': data.length } }, (r) => {
      let b = ''; r.on('data', (c) => (b += c)); r.on('end', () => {
        const ms = Number(process.hrtime.bigint() - t0) / 1e6;
        let j = null; try { j = b ? JSON.parse(b) : {}; } catch (_) { j = { _raw: b }; }
        res({ status: r.statusCode, json: j, ms });
      });
    });
    req.on('error', rej); req.end(data);
  });
}

// ---------- mock Anthropic API ----------
const aiCalls = [];
function startMockAI() {
  return new Promise((res) => {
    const srv = http.createServer((req, resp) => {
      let b = ''; req.on('data', (c) => (b += c)); req.on('end', () => {
        let body = {}; try { body = JSON.parse(b); } catch (_) {}
        const text = JSON.stringify(body);
        aiCalls.push({ model: body.model, len: text.length });
        let out;
        if (body.model === 'mock-merge') {
          out = 'MERGED BY AI\nconst color = "orange";\n';
        } else {
          // analyzePrompt
          const lower = text.toLowerCase();
          if (lower.includes('dzelten') && lower.includes('sarkan')) {
            out = JSON.stringify({ task: 'Poga dzeltena', conflict: { withKey: 'sess-r1', reason: 'Abi maina tās pašas pogas krāsu (sarkana pret dzeltenu).', suggestion: 'Vienojieties par vienu krāsu.' } });
          } else if (lower.includes('sarkan')) {
            out = JSON.stringify({ task: 'Poga sarkana', conflict: null });
          } else {
            out = JSON.stringify({ task: 'Cits darbs', conflict: null });
          }
        }
        setTimeout(() => {
          resp.writeHead(200, { 'content-type': 'application/json' });
          resp.end(JSON.stringify({ id: 'msg_mock', type: 'message', role: 'assistant', model: body.model, content: [{ type: 'text', text: out }], stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 } }));
        }, 150); // realistic-ish fast model latency
      });
    });
    srv.listen(0, '127.0.0.1', () => res(srv));
  });
}

async function main() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kopa-e2e-'));
  const mock = await startMockAI();
  process.env.KOPA_AI = 'api';
  process.env.ANTHROPIC_API_KEY = 'test-key';
  process.env.ANTHROPIC_BASE_URL = `http://127.0.0.1:${mock.address().port}`;
  process.env.KOPA_AI_FAST_MODEL = 'mock-fast';
  process.env.KOPA_AI_MERGE_MODEL = 'mock-merge';

  const hubMod = require('../src/hub/server.js');
  const hubPort = await freePort();
  const hub = await hubMod.start({ port: hubPort, data: path.join(tmp, 'hubdata'), token: 'tok123', project: 'e2e', print: false });
  const hubUrl = `http://127.0.0.1:${hub.port}`;

  // Anna has the project, Janis starts empty
  const A = path.join(tmp, 'anna-proj');
  const B = path.join(tmp, 'janis-proj');
  fs.mkdirSync(path.join(A, 'src'), { recursive: true });
  fs.mkdirSync(B, { recursive: true });
  fs.writeFileSync(path.join(A, 'index.html'), '<button class="cta">Pirkt</button>\n');
  fs.writeFileSync(path.join(A, 'src', 'app.js'), 'line1\nline2\nline3\nline4\nline5\nline6\nline7\nline8\n');
  fs.writeFileSync(path.join(A, 'src', 'color.js'), 'const color = "blue";\n');
  fs.writeFileSync(path.join(A, '.env'), 'SECRET=1\n');
  fs.mkdirSync(path.join(A, 'node_modules', 'x'), { recursive: true });
  fs.writeFileSync(path.join(A, 'node_modules', 'x', 'i.js'), 'x');

  const init = require('../src/agent/init.js');
  const daemon = require('../src/agent/daemon.js');
  const portA = await freePort();
  const portB = await freePort();
  const cwd0 = process.cwd();
  process.chdir(A); await init.run({ _: [], hub: hubUrl, token: 'tok123', name: 'anna', 'hook-port': String(portA) });
  process.chdir(B); await init.run({ _: [], hub: hubUrl, token: 'tok123', name: 'janis', 'hook-port': String(portB) });
  process.chdir(cwd0);

  const settingsA = JSON.parse(fs.readFileSync(path.join(A, '.claude', 'settings.local.json'), 'utf8'));
  ok(settingsA.hooks && settingsA.hooks.PreToolUse && JSON.stringify(settingsA).includes(`127.0.0.1:${portA}/kopa-hook/PreToolUse`), 'init writes Claude Code HTTP hooks');

  const dA = await daemon.start({ root: A, print: false });
  const t0 = Date.now();
  const dB = await daemon.start({ root: B, print: false });
  const seeded = await waitFor(() => fs.existsSync(path.join(B, 'src', 'app.js')) && fs.existsSync(path.join(B, 'index.html')), 5000);
  ok(!!seeded, 'Janis empty folder receives project from hub', `${Date.now() - t0} ms`);
  ok(!fs.existsSync(path.join(B, '.env')), '.env not synced by default');
  ok(!fs.existsSync(path.join(B, 'node_modules')), 'node_modules not synced');

  // dashboard observer
  const dashEvents = []; let dashState = null;
  const dash = new WebSocket(`ws://127.0.0.1:${hub.port}/ws?token=tok123&role=dashboard&user=panelis`);
  dash.on('message', (m) => { const j = JSON.parse(m); if (j.t === 'state' ) dashState = j; if (j.t === 'welcome') dashState = j.state; if (j.t === 'event') dashEvents.push(j); });
  await waitFor(() => dashState, 2000);

  // ---------- Anna session 1 ----------
  const base = (sid, dir, extra) => Object.assign({ session_id: sid, transcript_path: path.join(dir, `.t-${sid}.jsonl`), cwd: dir, permission_mode: 'default' }, extra);
  fs.writeFileSync(path.join(A, '.t-sess-r1.jsonl'), '');
  let r = await post(portA, '/kopa-hook/SessionStart', base('sess-r1', A, { hook_event_name: 'SessionStart', source: 'startup' }));
  ok(r.status === 200 && r.json.hookSpecificOutput && /kopa/i.test(r.json.hookSpecificOutput.additionalContext || ''), 'SessionStart gives team briefing', `${r.ms.toFixed(1)} ms`);
  r = await post(portA, '/kopa-hook/UserPromptSubmit', base('sess-r1', A, { hook_event_name: 'UserPromptSubmit', prompt: 'Uztaisi pogu index.html sarkanu' }));
  ok(r.status === 200 && !r.json.decision, 'Anna prompt passes instantly', `${r.ms.toFixed(1)} ms`);
  await post(portA, '/kopa-hook/PreToolUse', base('sess-r1', A, { hook_event_name: 'PreToolUse', tool_name: 'Read', tool_input: { file_path: path.join(A, 'index.html') } }));
  r = await post(portA, '/kopa-hook/PreToolUse', base('sess-r1', A, { hook_event_name: 'PreToolUse', tool_name: 'Edit', tool_input: { file_path: path.join(A, 'index.html'), old_string: 'cta', new_string: 'cta red' } }));
  ok(r.status === 200 && !(r.json.hookSpecificOutput && r.json.hookSpecificOutput.permissionDecision), 'Anna Edit allowed without interruption', `${r.ms.toFixed(1)} ms`);
  fs.writeFileSync(path.join(A, 'index.html'), '<button class="cta red">Pirkt</button>\n');
  const tEdit = Date.now();
  await post(portA, '/kopa-hook/PostToolUse', base('sess-r1', A, { hook_event_name: 'PostToolUse', tool_name: 'Edit', tool_input: { file_path: path.join(A, 'index.html') }, tool_response: { filePath: path.join(A, 'index.html') } }));
  const synced = await waitFor(() => fs.readFileSync(path.join(B, 'index.html'), 'utf8').includes('red'), 3000, 2);
  ok(!!synced, 'Anna edit appears on Janis disk', `${Date.now() - tEdit} ms`);
  fs.appendFileSync(path.join(A, '.t-sess-r1.jsonl'), JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'Mainu pogas krāsu uz sarkanu.' }] } }) + '\n');

  const taskSet = await waitFor(() => dashState && dashState.sessions && dashState.sessions.find((s) => s.sessionId === 'sess-r1' && s.task), 3000);
  ok(!!taskSet, 'hub AI set task title for anna#1', taskSet ? `"${taskSet.task}" label=${taskSet.label}` : '');
  const streamed = await waitFor(() => dashEvents.find((e) => e.kind === 'assistant_text' && /sarkanu/.test(e.text || '')), 2000);
  ok(!!streamed, 'Claude text streamed live to dashboard');

  // ---------- Janis session 1: conflicting intent ----------
  fs.writeFileSync(path.join(B, '.t-sess-e1.jsonl'), '');
  await post(portB, '/kopa-hook/SessionStart', base('sess-e1', B, { hook_event_name: 'SessionStart', source: 'startup' }));
  r = await post(portB, '/kopa-hook/UserPromptSubmit', base('sess-e1', B, { hook_event_name: 'UserPromptSubmit', prompt: 'Pogai index.html jābūt dzeltenai' }));
  ok(r.status === 200 && !r.json.decision, 'Janis prompt not delayed', `${r.ms.toFixed(1)} ms`);
  // Claude "thinks" for a moment, then makes its first tool call
  await waitFor(() => dashEvents.find((e) => e.kind === 'conflict'), 3000);
  r = await post(portB, '/kopa-hook/PreToolUse', base('sess-e1', B, { hook_event_name: 'PreToolUse', tool_name: 'Read', tool_input: { file_path: path.join(B, 'index.html') } }));
  const hso = r.json.hookSpecificOutput || {};
  ok(hso.permissionDecision === 'deny' && /KOPA CONFLICT/.test(hso.permissionDecisionReason || '') && /anna/i.test(r.json.systemMessage || ''), 'Janis first tool call stopped with conflict question', `${r.ms.toFixed(1)} ms | ${r.json.systemMessage}`);
  r = await post(portB, '/kopa-hook/PreToolUse', base('sess-e1', B, { hook_event_name: 'PreToolUse', tool_name: 'Read', tool_input: { file_path: path.join(B, 'index.html') } }));
  ok(!(r.json.hookSpecificOutput && r.json.hookSpecificOutput.permissionDecision === 'deny'), 'conflict only interrupts once');
  // Anna' session hears about it on its next hook
  r = await post(portA, '/kopa-hook/PostToolUse', base('sess-r1', A, { hook_event_name: 'PostToolUse', tool_name: 'Read', tool_input: { file_path: path.join(A, 'index.html') }, tool_response: {} }));
  const ctxR = (r.json.hookSpecificOutput && r.json.hookSpecificOutput.additionalContext) || '';
  ok(/janis/i.test(ctxR) && /dzelten/i.test(ctxR), 'Anna session is told what Janis wanted', ctxR.slice(0, 90).replace(/\n/g, ' '));
  r = await post(portB, '/kopa-hook/UserPromptSubmit', base('sess-e1', B, { hook_event_name: 'UserPromptSubmit', prompt: 'jā, tomēr turpini' }));
  const acked = await waitFor(() => dashEvents.find((e) => e.kind === 'conflict_ack'), 2000);
  ok(!!acked, 'user answer recorded as conflict_ack');

  // ---------- concurrent edits in different parts of one file: auto merge ----------
  await post(portB, '/kopa-hook/SessionStart', base('sess-e2', B, { hook_event_name: 'SessionStart', source: 'startup' }));
  await post(portB, '/kopa-hook/UserPromptSubmit', base('sess-e2', B, { hook_event_name: 'UserPromptSubmit', prompt: 'Pievieno footer' }));
  await post(portA, '/kopa-hook/PreToolUse', base('sess-r1', A, { hook_event_name: 'PreToolUse', tool_name: 'Edit', tool_input: { file_path: path.join(A, 'src', 'app.js') } }));
  r = await post(portB, '/kopa-hook/PreToolUse', base('sess-e2', B, { hook_event_name: 'PreToolUse', tool_name: 'Edit', tool_input: { file_path: path.join(B, 'src', 'app.js') } }));
  await sleep(30);
  r = await post(portB, '/kopa-hook/PreToolUse', base('sess-e2', B, { hook_event_name: 'PreToolUse', tool_name: 'Edit', tool_input: { file_path: path.join(B, 'src', 'app.js') } }));
  ok(!(r.json.hookSpecificOutput && ['ask', 'deny'].includes(r.json.hookSpecificOutput.permissionDecision)), 'same-file edit by other person does not interrupt (default)');
  const appA = fs.readFileSync(path.join(A, 'src', 'app.js'), 'utf8').replace('line1', 'line1 ANNA');
  const appB = fs.readFileSync(path.join(B, 'src', 'app.js'), 'utf8').replace('line8', 'line8 JANIS');
  const tm = Date.now();
  fs.writeFileSync(path.join(A, 'src', 'app.js'), appA);
  fs.writeFileSync(path.join(B, 'src', 'app.js'), appB);
  const merged = await waitFor(() => {
    const a = fs.readFileSync(path.join(A, 'src', 'app.js'), 'utf8');
    const b = fs.readFileSync(path.join(B, 'src', 'app.js'), 'utf8');
    return a === b && a.includes('ANNA') && a.includes('JANIS');
  }, 4000, 5);
  ok(!!merged, 'simultaneous edits in one file auto-merged on both disks', `${Date.now() - tm} ms`);

  // ---------- true textual conflict: same line -> AI merge ----------
  const tc = Date.now();
  fs.writeFileSync(path.join(A, 'src', 'color.js'), 'const color = "red";\n');
  fs.writeFileSync(path.join(B, 'src', 'color.js'), 'const color = "yellow";\n');
  const aiMerged = await waitFor(() => {
    const a = fs.readFileSync(path.join(A, 'src', 'color.js'), 'utf8');
    const b = fs.readFileSync(path.join(B, 'src', 'color.js'), 'utf8');
    return a === b && a.includes('MERGED BY AI');
  }, 6000, 10);
  ok(!!aiMerged, 'same-line conflict resolved by AI on both disks', `${Date.now() - tc} ms`);

  // ---------- subagent ----------
  await post(portB, '/kopa-hook/PreToolUse', base('sess-e1', B, { hook_event_name: 'PreToolUse', agent_id: 'ag1', agent_type: 'Explore', tool_name: 'Grep', tool_input: { pattern: 'x' } }));
  const sub = await waitFor(() => dashState.sessions.find((s) => s.agentId === 'ag1'), 2000);
  ok(!!sub && /\//.test(sub.label), 'subagent shows up under its session', sub ? sub.label : '');

  // ---------- new file + delete ----------
  fs.writeFileSync(path.join(B, 'src', 'new.js'), 'hello');
  ok(!!(await waitFor(() => fs.existsSync(path.join(A, 'src', 'new.js')), 3000)), 'new file propagates');
  fs.unlinkSync(path.join(B, 'src', 'new.js'));
  ok(!!(await waitFor(() => !fs.existsSync(path.join(A, 'src', 'new.js')), 3000)), 'delete propagates');

  // ---------- message ----------
  dash.send(JSON.stringify({ t: 'message', to: { user: 'anna' }, text: 'Sveiks no paneļa' }));
  await sleep(150);
  r = await post(portA, '/kopa-hook/PreToolUse', base('sess-r1', A, { hook_event_name: 'PreToolUse', tool_name: 'Read', tool_input: { file_path: path.join(A, 'index.html') } }));
  ok(JSON.stringify(r.json).includes('Sveiks no paneļa'), 'dashboard message delivered into Anna session');

  // ---------- hook latency ----------
  const lat = [];
  for (let i = 0; i < 200; i++) {
    const x = await post(portA, '/kopa-hook/PreToolUse', base('sess-r1', A, { hook_event_name: 'PreToolUse', tool_name: 'Read', tool_input: { file_path: path.join(A, 'index.html') } }));
    lat.push(x.ms);
  }
  lat.sort((a, b) => a - b);
  const p50 = lat[100], p95 = lat[190];
  ok(p95 < 15, 'hook latency (localhost round trip)', `p50 ${p50.toFixed(2)} ms, p95 ${p95.toFixed(2)} ms`);

  // ---------- sync latency, 20 edits ----------
  const sl = [];
  for (let i = 0; i < 20; i++) {
    const t = Date.now();
    fs.writeFileSync(path.join(A, 'index.html'), `<button class="cta red">Pirkt ${i}</button>\n`);
    await waitFor(() => fs.readFileSync(path.join(B, 'index.html'), 'utf8').includes(`Pirkt ${i}<`), 3000, 1);
    sl.push(Date.now() - t);
  }
  sl.sort((a, b) => a - b);
  ok(sl[19] < 400, 'save -> other disk latency (localhost hub)', `p50 ${sl[10]} ms, max ${sl[19]} ms`);

  // ---------- Stop / SessionEnd ----------
  await post(portB, '/kopa-hook/Stop', base('sess-e2', B, { hook_event_name: 'Stop' }));
  await post(portB, '/kopa-hook/SessionEnd', base('sess-e2', B, { hook_event_name: 'SessionEnd', reason: 'exit' }));
  ok(!!(await waitFor(() => !dashState.sessions.find((s) => s.sessionId === 'sess-e2'), 2000)), 'SessionEnd removes session');

  // ---------- fail-open ----------
  await hub.close();
  r = await post(portA, '/kopa-hook/PreToolUse', base('sess-r1', A, { hook_event_name: 'PreToolUse', tool_name: 'Edit', tool_input: { file_path: path.join(A, 'index.html') } }));
  ok(r.status === 200 && r.ms < 50 && !(r.json.hookSpecificOutput && r.json.hookSpecificOutput.permissionDecision === 'deny'), 'hub down: hooks still answer instantly (fail-open)', `${r.ms.toFixed(1)} ms`);

  ok(aiCalls.length > 0, 'AI coordinator was used', `${aiCalls.length} calls`);
  dash.close();
  await dA.close(); await dB.close(); mock.close();
  console.log(`\n${results.length - failed}/${results.length} passed`);
  process.exit(failed ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
