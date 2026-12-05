'use strict';
process.env.KOPA_LANG = 'lv';
// "Latest wins" must mean the later PROMPT, even when the analysis of the earlier prompt finishes last.
// Real-world bug: anna asked for violet, janis asked for black a moment later; the slow analysis of anna's
// prompt then told janis (the newer one) that he had lost.  Run: node test/order.test.js
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const WebSocket = require('ws');

let failed = 0; let total = 0;
function ok(cond, name, extra) { total++; if (!cond) failed++; console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${extra ? '  ' + extra : ''}`); }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, timeout = 4000) { const t0 = Date.now(); while (Date.now() - t0 < timeout) { const v = fn(); if (v) return v; await sleep(10); } return null; }

function mockAI() {
  // analysis latencies per call: setup prompt 50 ms, janis' prompt 400 ms, anna's later prompt 600 ms.
  // Every answer says "conflict with the first other session listed", if one is listed.
  const DELAYS = [50, 400, 600];
  let n = 0;
  return new Promise((res) => {
    const srv = http.createServer((req, resp) => {
      let b = ''; req.on('data', (c) => (b += c)); req.on('end', () => {
        const body = JSON.parse(b || '{}');
        const delay = DELAYS[n++] || 50;
        const user = String(((body.messages || [])[0] || {}).content || '');
        const m = /ACTIVE SESSIONS:\n- ([a-z]+#\d+)/.exec(user); // the first other session the hub lists, if any
        const out = m
          ? JSON.stringify({ task: 'Pogas krāsa', conflict: { with: m[1], reason: 'Abi maina tās pašas pogas krāsu.', suggestion: 'Vienojieties.' } })
          : JSON.stringify({ task: 'Pogas krāsa', conflict: null });
        setTimeout(() => {
          resp.writeHead(200, { 'content-type': 'application/json' });
          resp.end(JSON.stringify({ id: 'm', type: 'message', role: 'assistant', model: body.model, content: [{ type: 'text', text: out }], stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 } }));
        }, delay);
      });
    });
    srv.listen(0, '127.0.0.1', () => res(srv));
  });
}

function agent(port, user) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?token=t&role=agent&user=${user}&machine=${user}-m`);
  const got = [];
  ws.on('message', (d) => { try { got.push(JSON.parse(d)); } catch (_) {} });
  return new Promise((res) => ws.on('open', () => res({ ws, got, send: (m) => ws.send(JSON.stringify(m)) })));
}

async function main() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kopa-order-'));
  const ai = await mockAI();
  process.env.KOPA_AI = 'api';
  process.env.KOPA_API_KEY = 'test';
  process.env.ANTHROPIC_BASE_URL = `http://127.0.0.1:${ai.address().port}`;
  process.env.KOPA_HOME = path.join(tmp, 'home');
  const hub = await require('../src/hub/server.js').start({ port: 0, data: path.join(tmp, 'd'), token: 't', project: 'order', print: false, conflictMode: 'latest' });
  const A = await agent(hub.port, 'anna');
  const J = await agent(hub.port, 'janis');
  await sleep(100);
  A.send({ t: 'session.upsert', sessionKey: 's-anna', sessionId: 's-anna', cwd: '/x', status: 'idle' });
  J.send({ t: 'session.upsert', sessionKey: 's-janis', sessionId: 's-janis', cwd: '/x', status: 'idle' });
  await sleep(50);

  // anna already has an older task about the same button
  A.send({ t: 'prompt', sessionKey: 's-anna', prompt: 'Uztaisi index pogu sarkanu ar ēnu' });
  await sleep(300);
  // janis asks for violet (analysis takes 400 ms); 150 ms later anna asks for black (analysis takes 600 ms).
  // anna's prompt is the LATER one, so anna must win, although janis' analysis finishes first.
  J.send({ t: 'prompt', sessionKey: 's-janis', prompt: 'Nomaini index pogas krāsu uz violetu gradientu' });
  await sleep(150);
  A.send({ t: 'prompt', sessionKey: 's-anna', prompt: 'Nomaini index pogas krāsu uz melnu gradientu' });

  const aWin = await waitFor(() => A.got.find((m) => m.t === 'conflict' && m.mode === 'latest' && m.sessionKey === 's-anna'));
  ok(!!aWin, 'the later prompt (anna) is told that it wins');
  const jLose = await waitFor(() => J.got.find((m) => m.t === 'inbox' && m.kind === 'latest' && /anna/.test(m.text || '')));
  ok(!!jLose, 'the earlier prompt (janis) is told that a newer instruction replaced his');
  await sleep(500);
  ok(!J.got.find((m) => m.t === 'conflict' && m.sessionKey === 's-janis'), 'the earlier prompt is never declared the winner by its faster analysis');
  ok(!A.got.find((m) => m.t === 'inbox' && m.kind === 'latest'), 'the later prompt never gets a "you lost" notice');

  A.ws.close(); J.ws.close(); await hub.close(); ai.close();
  console.log(`\n${total - failed}/${total} passed`);
  process.exit(failed ? 1 : 0);
}
main().catch((e) => { console.error(e); process.exit(1); });
