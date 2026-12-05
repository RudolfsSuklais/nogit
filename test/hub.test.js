'use strict';
process.env.KOPA_LANG = 'lv';
process.env.KOPA_CONFLICTS = process.env.KOPA_CONFLICTS || 'ask'; // these tests were written for the "ask" default; the team lead has its own test
// Hub tests with raw ws clients as fake agents / dashboard. Run: node test/hub.test.js
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const WebSocket = require('ws');
const P = require('../src/shared/protocol');

let failed = 0; let passed = 0;
function ok(cond, name, info) {
  if (cond) passed++; else failed++;
  console.log(`${cond ? '  ✓' : '  ✗'} ${name}${info ? `  (${info})` : ''}`);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const b64 = (s) => Buffer.from(s).toString('base64');
const unb64 = (s) => Buffer.from(s, 'base64').toString('utf8');
const hashOf = (s) => P.sha1(Buffer.from(s));

function freshHub() {
  delete require.cache[require.resolve('../src/hub/server.js')];
  delete require.cache[require.resolve('../src/hub/ai.js')];
  return require('../src/hub/server.js');
}

function client(port, params) {
  const qs = new URLSearchParams(params).toString();
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?${qs}`);
  const msgs = []; const waiters = [];
  const c = { ws, msgs, closeCode: null, opened: false };
  ws.on('open', () => { c.opened = true; });
  ws.on('message', (d) => {
    const m = JSON.parse(d.toString());
    m._at = process.hrtime.bigint();
    msgs.push(m);
    for (const w of [...waiters]) w();
  });
  ws.on('close', (code) => { c.closeCode = code; for (const w of [...waiters]) w(); });
  c.send = (o) => ws.send(JSON.stringify(o));
  // resolves with first unconsumed message matching pred
  c.next = (pred, timeout = 2000) => new Promise((resolve) => {
    const check = () => {
      const m = msgs.find((x) => !x._used && pred(x));
      if (m) { m._used = true; cleanup(); resolve(m); return true; }
      return false;
    };
    const w = () => check();
    const t = setTimeout(() => { cleanup(); resolve(null); }, timeout);
    function cleanup() { clearTimeout(t); const i = waiters.indexOf(w); if (i >= 0) waiters.splice(i, 1); }
    if (!check()) waiters.push(w);
  });
  c.has = (pred) => msgs.some(pred);
  c.lastState = () => [...msgs].reverse().find((m) => m.t === 'state' || m.t === 'welcome');
  c.state = () => { const s = c.lastState(); return s ? (s.t === 'welcome' ? s.state : s) : null; };
  c.close = () => new Promise((r) => { if (ws.readyState === WebSocket.CLOSED) return r(); ws.once('close', r); ws.close(); });
  return c;
}
async function waitUntil(fn, timeout = 2000, every = 10) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeout) { const v = fn(); if (v) return v; await sleep(every); }
  return null;
}
function httpReq(port, method, p, body, headers = {}) {
  return new Promise((resolve, reject) => {
    const data = body ? JSON.stringify(body) : null;
    const req = http.request({ host: '127.0.0.1', port, method, path: p, headers: { 'content-type': 'application/json', ...headers } }, (res) => {
      let s = ''; res.on('data', (c) => (s += c)); res.on('end', () => { let j = null; try { j = JSON.parse(s); } catch (_) {} resolve({ status: res.statusCode, json: j, text: s }); });
    });
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}

// ---------- mock Anthropic API ----------
function startMock(handler) {
  const calls = [];
  const srv = http.createServer((req, res) => {
    let s = ''; req.on('data', (c) => (s += c)); req.on('end', () => {
      let body = {}; try { body = JSON.parse(s); } catch (_) {}
      calls.push({ model: body.model, body, headers: req.headers });
      const text = handler(body);
      setTimeout(() => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ id: 'msg', type: 'message', role: 'assistant', content: [{ type: 'text', text }], stop_reason: 'end_turn' }));
      }, 40);
    });
  });
  return new Promise((r) => srv.listen(0, '127.0.0.1', () => r({ srv, calls, port: srv.address().port })));
}

async function suiteHeuristic(tmp) {
  console.log('\n# hub (AI off / heuristika)');
  process.env.KOPA_AI = 'off';
  process.env.KOPA_CLAIM_LEASE_MS = '300';
  process.env.KOPA_AGENT_GONE_MS = '300';
  const dataDir = path.join(tmp, 'data1');
  const hubMod = freshHub();
  const hub = await hubMod.start({ port: 0, data: dataDir, token: 'T1', project: 'tests', print: false });
  const port = hub.port;

  // auth
  const bad = client(port, { token: 'nope', role: 'agent', user: 'x', machine: 'mx' });
  await waitUntil(() => bad.closeCode != null, 2000);
  ok(bad.closeCode === 4001, 'WS ar nepareizu tokenu aizvērts ar 4001', `code ${bad.closeCode}`);
  const r401 = await httpReq(port, 'GET', '/api/state');
  ok(r401.status === 401, '/api/state bez tokena -> 401');
  const health = await httpReq(port, 'GET', '/health');
  ok(health.status === 200 && health.json.ok, '/health');
  const idx = await httpReq(port, 'GET', '/');
  ok(idx.status === 200 && /html/i.test(idx.text), 'GET / atgriež HTML');

  // connect
  const A = client(port, { token: 'T1', role: 'agent', user: 'anna', machine: 'mA' });
  const B = client(port, { token: 'T1', role: 'agent', user: 'janis', machine: 'mB' });
  const D = client(port, { token: 'T1', role: 'dashboard', user: 'panelis' });
  const wA = await A.next((m) => m.t === 'welcome');
  const wB = await B.next((m) => m.t === 'welcome');
  const wD = await D.next((m) => m.t === 'welcome');
  ok(wA && Array.isArray(wA.manifest) && wA.manifest.length === 0 && wA.state && wA.ai && wA.ai.mode === 'off', 'agent welcome ar manifest + state + ai.mode');
  ok(wD && !wD.manifest && wD.project === 'tests', 'dashboard welcome bez manifest');
  ok(wA.settings && wA.settings.conflictMode === 'ask' && wD.state.settings.conflictMode === 'ask', 'noklusētais konfliktu režīms ask (welcome + state)');
  ok(!!(await D.next((m) => m.t === 'state' && m.online.length >= 3)), 'state.online rāda 3 savienojumus');

  // sessions + labels
  A.send({ t: 'session.upsert', sessionKey: 'r1', sessionId: 'r1', status: 'idle', cwd: '/p' });
  A.send({ t: 'session.upsert', sessionKey: 'r2', sessionId: 'r2', status: 'idle' });
  B.send({ t: 'session.upsert', sessionKey: 'e1', sessionId: 'e1', status: 'idle' });
  A.send({ t: 'activity', sessionKey: 'r1:ag1', sessionId: 'r1', agentId: 'ag1', agentType: 'Explore', kind: 'tool', tool: 'Grep', text: 'foo' });
  A.send({ t: 'activity', sessionKey: 'r1:ag2', sessionId: 'r1', agentId: 'ag2', agentType: 'Explore', kind: 'tool', tool: 'Read', file: 'src/x.js' });
  const st = await waitUntil(() => { const s = D.state(); return s && s.sessions.length === 5 && s; }, 2000);
  const lab = (k) => st && (st.sessions.find((s) => s.key === k) || {}).label;
  ok(lab('r1') === 'anna#1' && lab('r2') === 'anna#2' && lab('e1') === 'janis#1', 'etiķetes anna#1/#2, janis#1', `${lab('r1')},${lab('r2')},${lab('e1')}`);
  ok(lab('r1:ag1') === 'anna#1/Explore' && lab('r1:ag2') === 'anna#1/Explore-2', 'apakšaģentu etiķetes', `${lab('r1:ag1')}, ${lab('r1:ag2')}`);
  const sub = st && st.sessions.find((s) => s.key === 'r1:ag1');
  ok(sub && sub.parentKey === 'r1' && sub.agentId === 'ag1' && sub.sessionId === 'r1' && sub.status === 'working', 'apakšaģentam parentKey/agentId/sessionId');
  ok(!!(await D.next((m) => m.t === 'event' && m.kind === 'tool' && m.label === 'anna#1/Explore')), 'tool notikums aiziet uz paneli');
  A.send({ t: 'activity', sessionKey: 'r1', kind: 'assistant_text', text: 'Mainu pogas krāsu' });
  ok(!!(await D.next((m) => m.t === 'event' && m.kind === 'assistant_text' && /pogas/.test(m.text))), 'assistant_text notikums');
  ok(!!(await waitUntil(() => { const s = D.state(); const x = s && s.sessions.find((y) => y.key === 'r1'); return x && x.lastText === 'Mainu pogas krāsu'; })), 'session.lastText atjaunots');

  // file put -> ack + update
  A.send({ t: 'file.put', path: 'src/a.js', b64: b64('v1\n'), hash: hashOf('v1\n'), baseVersion: null, reqId: 'q1', origin: { sessionKey: 'r1' } });
  const ack1 = await A.next((m) => m.t === 'file.ack' && m.reqId === 'q1');
  const up1 = await B.next((m) => m.t === 'file.update' && m.path === 'src/a.js');
  ok(ack1 && ack1.version === 1 && ack1.hash === hashOf('v1\n'), 'file.put -> file.ack v1 sūtītājam');
  ok(up1 && up1.version === 1 && unb64(up1.b64) === 'v1\n' && up1.origin.label === 'anna#1' && up1.origin.user === 'anna' && up1.merged === false, 'file.update otram aģentam ar origin');
  await sleep(30);
  ok(!A.has((m) => m.t === 'file.update' && m.path === 'src/a.js'), 'sūtītājs nesaņem savu file.update');
  ok(!D.has((m) => m.t === 'file.update'), 'panelis nesaņem failus');
  // same content -> ack only
  A.send({ t: 'file.put', path: 'src/a.js', b64: b64('v1\n'), hash: hashOf('v1\n'), baseVersion: null, reqId: 'q2' });
  const ack2 = await A.next((m) => m.t === 'file.ack' && m.reqId === 'q2');
  ok(ack2 && ack2.version === 1, 'tas pats saturs -> ack bez jaunas versijas');

  // latency put -> update
  const lat = [];
  let ver = 1;
  for (let i = 0; i < 50; i++) {
    const content = `v${i + 2}\n`;
    const t0 = process.hrtime.bigint();
    A.send({ t: 'file.put', path: 'src/a.js', b64: b64(content), hash: hashOf(content), baseVersion: ver, reqId: `L${i}` });
    const u = await B.next((m) => m.t === 'file.update' && m.path === 'src/a.js' && unb64(m.b64) === content);
    const a = await A.next((m) => m.t === 'file.ack' && m.reqId === `L${i}`);
    ver = a.version;
    lat.push(Number(u._at - t0) / 1e6);
  }
  lat.sort((x, y) => x - y);
  ok(lat[49] < 50, 'file.put -> file.update latentums (localhost)', `p50 ${lat[25].toFixed(2)} ms, p95 ${lat[47].toFixed(2)} ms, max ${lat[49].toFixed(2)} ms`);

  // stale-base clean diff3 merge
  const base8 = 'l1\nl2\nl3\nl4\nl5\nl6\nl7\nl8\n';
  A.send({ t: 'file.put', path: 'm.txt', b64: b64(base8), hash: hashOf(base8), baseVersion: null, reqId: 'm0', origin: { sessionKey: 'r1' } });
  const m0 = await A.next((m) => m.t === 'file.ack' && m.reqId === 'm0');
  await B.next((m) => m.t === 'file.update' && m.path === 'm.txt');
  const oursA = base8.replace('l1', 'l1 ANNA');
  const oursB = base8.replace('l8', 'l8 JANIS');
  A.send({ t: 'file.put', path: 'm.txt', b64: b64(oursA), hash: hashOf(oursA), baseVersion: m0.version, reqId: 'mA', origin: { sessionKey: 'r1' } });
  B.send({ t: 'file.put', path: 'm.txt', b64: b64(oursB), hash: hashOf(oursB), baseVersion: m0.version, reqId: 'mB', origin: { sessionKey: 'e1' } });
  const want = 'l1 ANNA\nl2\nl3\nl4\nl5\nl6\nl7\nl8 JANIS\n';
  const mergedA = await A.next((m) => m.t === 'file.update' && m.path === 'm.txt' && m.merged);
  const mergedB = await B.next((m) => m.t === 'file.update' && m.path === 'm.txt' && m.merged);
  ok(mergedA && mergedB && unb64(mergedA.b64) === want && unb64(mergedB.b64) === want, 'diff3: abi aģenti saņem apvienoto saturu');
  const orig = [mergedA, mergedB].find((m) => m.yourHash);
  ok(orig && (orig.yourHash === hashOf(oursA) || orig.yourHash === hashOf(oursB)) && orig.reqId, 'apvienošanas iniciatoram yourHash + reqId');
  ok(!!(await D.next((m) => m.t === 'event' && m.kind === 'merge' && m.path === 'm.txt')), 'merge notikums panelī');

  // merge_lost (AI off)
  A.send({ t: 'file.put', path: 'c.txt', b64: b64('x\n'), hash: hashOf('x\n'), baseVersion: null, reqId: 'c0', origin: { sessionKey: 'r1' } });
  const c0 = await A.next((m) => m.t === 'file.ack' && m.reqId === 'c0');
  await B.next((m) => m.t === 'file.update' && m.path === 'c.txt');
  A.send({ t: 'file.put', path: 'c.txt', b64: b64('red\n'), hash: hashOf('red\n'), baseVersion: c0.version, reqId: 'cA', origin: { sessionKey: 'r1' } });
  await A.next((m) => m.t === 'file.ack' && m.reqId === 'cA');
  B.send({ t: 'file.put', path: 'c.txt', b64: b64('yellow\n'), hash: hashOf('yellow\n'), baseVersion: c0.version, reqId: 'cB', origin: { sessionKey: 'e1' } });
  const lost = await D.next((m) => m.t === 'event' && m.kind === 'merge_lost' && m.path === 'c.txt');
  ok(lost && lost.level === 'warn', 'konflikts bez AI -> merge_lost (warn)', lost && lost.text);
  const ackB = await B.next((m) => m.t === 'file.ack' && m.reqId === 'cB');
  const upA = await A.next((m) => m.t === 'file.update' && m.path === 'c.txt');
  ok(ackB && upA && unb64(upA.b64) === 'yellow\n', 'pēdējais rakstītājs uzvar, otram atjaunojas');
  ok(!!(await A.next((m) => m.t === 'inbox' && m.to.sessionKey === 'r1' && /could not be merged/.test(m.text))) && !!(await B.next((m) => m.t === 'inbox' && m.to.sessionKey === 'e1')), 'abām sesijām inbox par zaudēto apvienošanu');
  await sleep(700);
  const conflictsDir = path.join(dataDir, 'conflicts');
  const saved = fs.existsSync(conflictsDir) && fs.readdirSync(conflictsDir).filter((f) => f.startsWith('c.txt.'));
  ok(saved && saved.length === 1 && fs.readFileSync(path.join(conflictsDir, saved[0]), 'utf8') === 'red\n', 'zaudētā versija saglabāta hub conflicts/');

  // heuristic conflict: file mention
  A.send({ t: 'prompt', sessionKey: 'r2', prompt: 'Uztaisi pogu index.html sarkanu' });
  A.send({ t: 'activity', sessionKey: 'r2', kind: 'tool', tool: 'Edit', file: 'index.html' });
  ok(!!(await waitUntil(() => { const s = D.state(); const x = s && s.sessions.find((y) => y.key === 'r2'); return x && x.task && x.status === 'working'; })), 'prompt -> session working + task');
  B.send({ t: 'prompt', sessionKey: 'e1', prompt: 'Pogai index.html jābūt dzeltenai' });
  const cfB = await B.next((m) => m.t === 'conflict');
  ok(cfB && cfB.mode === 'ask' && cfB.sessionKey === 'e1' && cfB.withSessionKey === 'r2' && cfB.withLabel === 'anna#2' && cfB.withUser === 'anna' && cfB.id, 'heuristika: konflikts aiziet Jāņa aģentam', cfB && cfB.reason);
  const inbA = await A.next((m) => m.t === 'inbox' && m.to.sessionKey === 'r2');
  ok(inbA && /wanted/.test(inbA.text) && /dzeltenai/.test(inbA.text), 'Annas sesijai inbox ar Jāņa nodomu');
  ok(!!(await D.next((m) => m.t === 'event' && m.kind === 'conflict' && m.level === 'warn')), 'konflikta notikums panelī');
  await sleep(30);
  ok(!A.has((m) => m.t === 'conflict'), 'Anna nesaņem conflict ziņu');
  // answer prompt must not re-trigger or overwrite lastPrompt
  B.send({ t: 'prompt', sessionKey: 'e1', prompt: 'jā, tomēr turpini' });
  B.send({ t: 'conflict.ack', sessionKey: 'e1', conflictId: cfB.id, decision: 'proceed' });
  const ackEv = await D.next((m) => m.t === 'event' && m.kind === 'conflict_ack');
  ok(ackEv && ackEv.decision === 'proceed', 'conflict.ack -> conflict_ack notikums');
  ok(!!(await A.next((m) => m.t === 'inbox' && m.to.sessionKey === 'r2' && /goes ahead anyway/.test(m.text))), 'Anna uzzina, ka Janis turpina');
  await sleep(50);
  const e1 = D.state().sessions.find((s) => s.key === 'e1');
  ok(e1.lastPrompt === 'Pogai index.html jābūt dzeltenai', 'atbildes prompts nepārraksta uzdevumu');
  // jaccard similarity conflict
  A.send({ t: 'prompt', sessionKey: 'r1', prompt: 'Pievieno lietotāju reģistrācijas formu ar e-pasta validāciju' });
  await sleep(20);
  B.send({ t: 'session.upsert', sessionKey: 'e2', sessionId: 'e2', status: 'idle' });
  B.send({ t: 'prompt', sessionKey: 'e2', prompt: 'Lietotāju reģistrācijas forma ar e-pasta validāciju' });
  const cf2 = await B.next((m) => m.t === 'conflict' && m.sessionKey === 'e2');
  ok(cf2 && cf2.withSessionKey === 'r1', 'heuristika: līdzīgs uzdevums (Jaccard) -> konflikts');
  // unrelated prompt: no conflict
  B.send({ t: 'prompt', sessionKey: 'e2', prompt: 'Salabo footer saites krāsu tumšajā tēmā' });
  await sleep(150);
  ok(!B.has((m) => m.t === 'conflict' && !m._used), 'nesaistīts uzdevums -> nav konflikta');

  // messages
  D.send({ t: 'message', to: { user: 'anna' }, text: 'Sveiks no paneļa', reqId: 'msg1' });
  const im = await A.next((m) => m.t === 'inbox' && m.text === 'Sveiks no paneļa');
  ok(im && im.to.user === 'anna' && /panelis/.test(im.from), 'panelis -> anna inbox');
  ok(!!(await D.next((m) => m.t === 'message.ok' && m.reqId === 'msg1' && m.delivered === 1)), 'message.ok ar delivered');
  await sleep(30);
  ok(!B.has((m) => m.t === 'inbox' && m.text === 'Sveiks no paneļa'), 'janis to nesaņem');
  const hm = await httpReq(port, 'POST', '/api/message?token=T1', { to: 'janis', text: 'no cli', from: 'anna' });
  ok(hm.status === 200 && hm.json.ok && !!(await B.next((m) => m.t === 'inbox' && m.text === 'no cli' && m.from === 'anna')), 'HTTP /api/message -> janis');
  await httpReq(port, 'POST', '/api/message', { to: 'anna#2', text: 'tieši sesijai', from: 'janis' }, { 'x-kopa-token': 'T1' });
  const toSess = await A.next((m) => m.t === 'inbox' && m.text === 'tieši sesijai');
  ok(toSess && toSess.to.sessionKey === 'r2', 'ziņa uz etiķeti anna#2 -> sessionKey');
  A.send({ t: 'message', to: { all: true }, text: 'visiem', fromSessionKey: 'r1' });
  ok(!!(await B.next((m) => m.t === 'inbox' && m.text === 'visiem' && m.from === 'anna#1')) && !!(await A.next((m) => m.t === 'inbox' && m.text === 'visiem')), 'ziņa visiem no sesijas');
  ok(!!(await D.next((m) => m.t === 'event' && m.kind === 'message')), 'message notikums panelī');

  // claims + lease
  A.send({ t: 'claim', sessionKey: 'r2', path: 'src/a.js' });
  const withClaim = await waitUntil(() => { const s = D.state(); return s && s.claims.find((c) => c.path === 'src/a.js' && c.label === 'anna#2'); });
  ok(!!withClaim && withClaim.user === 'anna' && withClaim.lastTouch, 'claim redzams state.claims');
  B.send({ t: 'claim', sessionKey: 'e1', path: 'src/a.js' });
  const over = await D.next((m) => m.t === 'event' && m.kind === 'claim_overtake');
  const cl2 = await waitUntil(() => { const s = D.state(); return s && s.claims.find((c) => c.path === 'src/a.js' && c.sessionKey === 'e1'); });
  ok(over && cl2 && cl2.prev && cl2.prev.label === 'anna#2', 'jaunākais rediģētājs pārņem claim, prev saglabāts');
  const gone = await waitUntil(() => { const s = D.state(); return s && !s.claims.some((c) => c.path === 'src/a.js') && s; }, 2000);
  ok(!!gone, 'claim beidzas pēc lease (300 ms)');
  A.send({ t: 'claim', sessionKey: 'r2', path: 'x.js' });
  A.send({ t: 'release', sessionKey: 'r2' });
  await sleep(80);
  ok(!D.state().claims.some((c) => c.path === 'x.js'), 'release atbrīvo');

  // file.get, delete, restore-on-stale-delete
  A.send({ t: 'file.get', paths: '*', reqId: 'g1' });
  const fd = await A.next((m) => m.t === 'file.data' && m.reqId === 'g1');
  ok(fd && fd.done && fd.files.length === 3 && fd.files.every((f) => f.b64 && f.hash), 'file.get * atgriež visus failus', `${fd && fd.files.length}`);
  const aVer = D.state() && fd.files.find((f) => f.path === 'src/a.js').version;
  B.send({ t: 'file.del', path: 'src/a.js', baseVersion: aVer - 1, reqId: 'd0' });
  const rest = await B.next((m) => m.t === 'file.update' && m.path === 'src/a.js' && m.restored);
  ok(!!rest, 'dzēšana ar novecojušu bāzi -> fails atjaunots dzēsējam');
  B.send({ t: 'file.del', path: 'src/a.js', baseVersion: aVer, reqId: 'd1' });
  const dack = await B.next((m) => m.t === 'file.ack' && m.reqId === 'd1');
  const ddel = await A.next((m) => m.t === 'file.deleted' && m.path === 'src/a.js');
  ok(dack && dack.deleted && ddel && ddel.version === dack.version, 'file.del -> ack + file.deleted otram');
  A.send({ t: 'file.put', path: '../evil', b64: b64('x'), baseVersion: null, reqId: 'ev' });
  ok(!!(await A.next((m) => m.t === 'error' && m.reqId === 'ev')), 'ceļš ar .. noraidīts');
  D.send({ t: 'file.put', path: 'z', b64: b64('x'), reqId: 'dz' });
  ok(!!(await D.next((m) => m.t === 'error' && m.reqId === 'dz')), 'panelis nevar rakstīt failus');

  // session end, reuse label
  A.send({ t: 'session.end', sessionKey: 'r1' });
  ok(!!(await waitUntil(() => { const s = D.state(); return s && !s.sessions.some((x) => x.sessionId === 'r1'); })), 'session.end noņem sesiju + apakšaģentus');
  A.send({ t: 'session.upsert', sessionKey: 'r3', sessionId: 'r3', status: 'idle' });
  ok(!!(await waitUntil(() => { const s = D.state(); const x = s && s.sessions.find((y) => y.key === 'r3'); return x && x.label === 'anna#1'; })), 'brīvā etiķete anna#1 tiek atkārtoti izmantota');

  // agent reconnect within window keeps sessions; disconnect removes after window
  await A.close();
  const A2 = client(port, { token: 'T1', role: 'agent', user: 'anna', machine: 'mA' });
  await A2.next((m) => m.t === 'welcome');
  await sleep(450);
  ok(D.state().sessions.some((s) => s.key === 'r3'), 'ātrs pārslēgums saglabā sesijas');
  await B.close();
  ok(!!(await D.next((m) => m.t === 'event' && m.kind === 'offline' && m.user === 'janis')), 'offline notikums');
  const cleaned = await waitUntil(() => { const s = D.state(); return s && !s.sessions.some((x) => x.user === 'janis') && s; }, 2000);
  ok(!!cleaned, 'atvienota aģenta sesijas noņemtas pēc KOPA_AGENT_GONE_MS');

  // persistence
  const before = A2.msgs.find((m) => m.t === 'welcome');
  await A2.close(); await D.close();
  const evCount = (await httpReq(port, 'GET', '/api/state?token=T1')).json.events.length;
  await hub.close();
  const hub2 = await freshHub().start({ port: 0, data: dataDir, project: 'tests', print: false });
  ok(hub2.token === 'T1', 'tokens saglabājas datu mapē');
  const A3 = client(hub2.port, { token: 'T1', role: 'agent', user: 'anna', machine: 'mA' });
  const w3 = await A3.next((m) => m.t === 'welcome');
  const mm = w3 && w3.manifest.find((f) => f.path === 'm.txt');
  ok(mm && mm.hash === hashOf(want) && w3.manifest.length === 2, 'pēc restarta faili + versijas saglabājas', mm && `m.txt v${mm.version}`);
  ok(w3.deleted.some((d) => d.path === 'src/a.js'), 'dzēstie faili atzīmēti welcome.deleted');
  ok(w3.events.length > 10 && w3.events.length <= 200, 'notikumi atjaunoti pēc restarta', `${w3.events.length} (pirms ${evCount})`);
  A3.send({ t: 'file.get', paths: ['m.txt'], reqId: 'g2' });
  const fd2 = await A3.next((m) => m.t === 'file.data' && m.reqId === 'g2');
  ok(fd2 && unb64(fd2.files[0].b64) === want, 'saturs pēc restarta pareizs');
  await A3.close();
  await hub2.close();
  void before;
}

async function suiteAI(tmp) {
  console.log('\n# hub (AI api ar mock Anthropic)');
  const mock = await startMock((body) => {
    const user = body.messages[0].content;
    if (body.model === 'mock-merge') {
      return '```js\nconst color = "orange"; // AI\n```';
    }
    if (/dzelten/i.test(user) && /sarkan/i.test(user)) {
      return 'Lūk: {"task":"Poga dzeltena","conflict":{"with":"anna#1","reason":"Abi maina pogas krāsu (sarkana pret dzeltenu).","suggestion":"Vienojieties par krāsu."}}';
    }
    if (/sarkan/i.test(user)) return '{"task":"Poga sarkana","conflict":null}';
    return '{"task":"Cits darbs","conflict":null}';
  });
  process.env.KOPA_AI = 'api';
  process.env.ANTHROPIC_API_KEY = 'k-test';
  process.env.ANTHROPIC_BASE_URL = `http://127.0.0.1:${mock.port}`;
  process.env.KOPA_AI_FAST_MODEL = 'mock-fast';
  process.env.KOPA_AI_MERGE_MODEL = 'mock-merge';
  process.env.KOPA_CLAIM_LEASE_MS = '90000';
  const hub = await freshHub().start({ port: 0, data: path.join(tmp, 'data2'), token: 'T2', print: false });
  const A = client(hub.port, { token: 'T2', role: 'agent', user: 'anna', machine: 'mA' });
  const B = client(hub.port, { token: 'T2', role: 'agent', user: 'janis', machine: 'mB' });
  const D = client(hub.port, { token: 'T2', role: 'dashboard', user: 'panelis' });
  const wA = await A.next((m) => m.t === 'welcome'); await B.next((m) => m.t === 'welcome'); await D.next((m) => m.t === 'welcome');
  ok(wA.ai.mode === 'api', 'AI režīms api');

  A.send({ t: 'session.upsert', sessionKey: 'r1', sessionId: 'r1', status: 'idle' });
  B.send({ t: 'session.upsert', sessionKey: 'e1', sessionId: 'e1', status: 'idle' });
  const t0 = Date.now();
  A.send({ t: 'prompt', sessionKey: 'r1', prompt: 'Uztaisi pogu sarkanu' });
  const tasked = await waitUntil(() => { const s = D.state(); const x = s && s.sessions.find((y) => y.key === 'r1'); return x && x.task === 'Poga sarkana' && x; }, 3000);
  ok(!!tasked, 'AI uzstāda uzdevuma nosaukumu', `${Date.now() - t0} ms`);
  B.send({ t: 'prompt', sessionKey: 'e1', prompt: 'Pogai jābūt dzeltenai' });
  const cf = await B.next((m) => m.t === 'conflict', 3000);
  ok(cf && cf.withSessionKey === 'r1' && /dzelten/.test(cf.reason) && cf.withTask === 'Poga sarkana', 'AI konflikts piegādāts Jāņam', cf && cf.reason);
  ok(!!(await A.next((m) => m.t === 'inbox' && m.to.sessionKey === 'r1' && /wanted/.test(m.text))), 'Annasm inbox');
  const call = mock.calls.find((c) => c.model === 'mock-fast');
  ok(call && call.headers['x-api-key'] === 'k-test' && call.headers['anthropic-version'] === '2023-06-01' && [300, 420].includes(call.body.max_tokens), 'API izsaukums ar pareiziem headeriem');

  // same-line conflict -> AI merge
  A.send({ t: 'file.put', path: 'src/color.js', b64: b64('const color = "blue";\n'), baseVersion: null, reqId: 'p0', origin: { sessionKey: 'r1' } });
  const p0 = await A.next((m) => m.t === 'file.ack' && m.reqId === 'p0');
  await B.next((m) => m.t === 'file.update' && m.path === 'src/color.js');
  A.send({ t: 'file.put', path: 'src/color.js', b64: b64('const color = "red";\n'), baseVersion: p0.version, reqId: 'pA', origin: { sessionKey: 'r1' } });
  B.send({ t: 'file.put', path: 'src/color.js', b64: b64('const color = "yellow";\n'), baseVersion: p0.version, reqId: 'pB', origin: { sessionKey: 'e1' } });
  const tm = Date.now();
  const ua = await A.next((m) => m.t === 'file.update' && m.path === 'src/color.js' && m.merged, 4000);
  const ub = await B.next((m) => m.t === 'file.update' && m.path === 'src/color.js' && m.merged, 4000);
  const expect = 'const color = "orange"; // AI\n';
  ok(ua && ub && unb64(ua.b64) === expect && unb64(ub.b64) === expect, 'AI apvienošana (fence noņemts) abiem diskiem', `${Date.now() - tm} ms`);
  ok(!!(await D.next((m) => m.t === 'event' && m.kind === 'ai_merge')), 'ai_merge notikums');
  const mc = mock.calls.find((c) => c.model === 'mock-merge');
  ok(mc && /<<<BASE>>>/.test(mc.body.messages[0].content) && /Poga sarkana/.test(mc.body.messages[0].content), 'merge izsaukums satur bāzi un uzdevumus');

  await A.close(); await B.close(); await D.close();
  await hub.close();
  mock.srv.close();
}

async function suiteAIFallback(tmp) {
  console.log('\n# hub (AI kļūda -> heuristika / merge_lost)');
  const mock = await startMock(() => 'nav JSON');
  process.env.KOPA_AI = 'api';
  process.env.ANTHROPIC_BASE_URL = `http://127.0.0.1:${mock.port}`;
  const hub = await freshHub().start({ port: 0, data: path.join(tmp, 'data3'), token: 'T3', print: false });
  const A = client(hub.port, { token: 'T3', role: 'agent', user: 'anna', machine: 'mA' });
  const D = client(hub.port, { token: 'T3', role: 'dashboard' });
  await A.next((m) => m.t === 'welcome'); await D.next((m) => m.t === 'welcome');
  A.send({ t: 'prompt', sessionKey: 'r1', prompt: 'Salabo login lapu tagad' });
  ok(!!(await waitUntil(() => { const s = D.state(); const x = s && s.sessions.find((y) => y.key === 'r1'); return x && x.task === 'Salabo login lapu tagad'; })), 'nederīga AI atbilde -> heuristiskais uzdevums');
  await A.close(); await D.close(); await hub.close(); mock.srv.close();
}

async function suiteConflictModes(tmp) {
  console.log('\n# konfliktu režīmi (ask / latest / off)');
  process.env.KOPA_AI = 'off';
  process.env.KOPA_CLAIM_LEASE_MS = '90000';
  delete process.env.KOPA_CONFLICTS;
  const dataDir = path.join(tmp, 'data-modes');
  let hub = await freshHub().start({ port: 0, data: dataDir, token: 'TM', conflictMode: 'latest', print: false });
  let A = client(hub.port, { token: 'TM', role: 'agent', user: 'anna', machine: 'mA' });
  let B = client(hub.port, { token: 'TM', role: 'agent', user: 'janis', machine: 'mB' });
  let D = client(hub.port, { token: 'TM', role: 'dashboard', user: 'anna' });
  const wA = await A.next((m) => m.t === 'welcome'); await B.next((m) => m.t === 'welcome'); await D.next((m) => m.t === 'welcome');
  ok(wA.settings.conflictMode === 'latest', 'start({conflictMode:"latest"}) -> welcome.settings');
  A.send({ t: 'session.upsert', sessionKey: 'r1', sessionId: 'r1', status: 'idle' });
  B.send({ t: 'session.upsert', sessionKey: 'e1', sessionId: 'e1', status: 'idle' });

  // latest: newer instruction wins, no question
  A.send({ t: 'prompt', sessionKey: 'r1', prompt: 'Uztaisi pogu index.html sarkanu' });
  A.send({ t: 'activity', sessionKey: 'r1', kind: 'tool', tool: 'Edit', file: 'index.html' });
  await sleep(30);
  B.send({ t: 'prompt', sessionKey: 'e1', prompt: 'Pogai index.html jābūt dzeltenai' });
  const cfL = await B.next((m) => m.t === 'conflict');
  ok(cfL && cfL.mode === 'latest' && cfL.withSessionKey === 'r1', 'latest: jaunākajai sesijai conflict ar mode "latest"');
  const inbL = await A.next((m) => m.t === 'inbox' && m.to.sessionKey === 'r1');
  ok(inbL && /^⚠ janis#1 \(janis\) gave a newer instruction: "Pogai index.html jābūt dzeltenai"/.test(inbL.text) && /Newest wins: do not change this part any more and do not revert anything/.test(inbL.text), 'latest: vecākajai sesijai inbox "Jaunākais uzvar"', inbL && inbL.text.slice(0, 70));
  const evL = await D.next((m) => m.t === 'event' && m.kind === 'conflict');
  ok(evL && evL.mode === 'latest' && /^janis#1 uzvar: /.test(evL.text), 'latest: notikums "<label> uzvar: …"', evL && evL.text);
  B.send({ t: 'prompt', sessionKey: 'e1', prompt: 'Un pievieno arī ēnu pogai' });
  await sleep(60);
  const e1 = D.state().sessions.find((x) => x.key === 'e1');
  ok(e1.lastPrompt === 'Un pievieno arī ēnu pogai', 'latest: nākamais prompts nav "atbilde", tiek analizēts parasti');

  // off via WS from dashboard
  D.send({ t: 'settings', conflictMode: 'off', reqId: 's1' });
  const sok = await D.next((m) => m.t === 'settings.ok' && m.reqId === 's1');
  const evS = await D.next((m) => m.t === 'event' && m.kind === 'settings');
  ok(sok && sok.settings.conflictMode === 'off' && evS && evS.text === 'Konfliktu režīms: Izslēgts' && evS.user === 'anna', 'WS settings -> off, notikums ar lietotāju', evS && evS.text);
  ok(!!(await waitUntil(() => { const s = D.state(); return s && s.settings && s.settings.conflictMode === 'off'; })), 'state.settings atjaunots visiem');
  A.send({ t: 'session.upsert', sessionKey: 'r2', sessionId: 'r2', status: 'idle' });
  A.send({ t: 'prompt', sessionKey: 'r2', prompt: 'Pogai index.html jābūt zaļai' });
  const tasked = await waitUntil(() => { const s = D.state(); const x = s.sessions.find((y) => y.key === 'r2'); return x && x.task; });
  await sleep(80);
  ok(tasked && !A.has((m) => m.t === 'conflict') && !D.has((m) => m.t === 'event' && m.kind === 'conflict' && !m._used), 'off: uzdevums analizēts, konflikts netiek celts');
  D.send({ t: 'settings', conflictMode: 'bogus', reqId: 's2' });
  ok(!!(await D.next((m) => m.t === 'error' && m.reqId === 's2')), 'nederīgs režīms -> error');

  // ask via HTTP
  const bad = await httpReq(hub.port, 'POST', '/api/settings', { conflictMode: 'ask' });
  ok(bad.status === 401, 'POST /api/settings bez tokena -> 401');
  const hs = await httpReq(hub.port, 'POST', '/api/settings?token=TM', { conflictMode: 'ask', from: 'janis' });
  const evA = await D.next((m) => m.t === 'event' && m.kind === 'settings' && m.value === 'ask');
  ok(hs.status === 200 && hs.json.settings.conflictMode === 'ask' && evA && evA.text === 'Konfliktu režīms: Jautāt' && evA.user === 'janis', 'HTTP /api/settings -> ask');
  const h400 = await httpReq(hub.port, 'POST', '/api/settings?token=TM', { conflictMode: 'x' });
  ok(h400.status === 400, 'HTTP nederīgs režīms -> 400');
  B.send({ t: 'session.upsert', sessionKey: 'e2', sessionId: 'e2', status: 'idle' });
  B.send({ t: 'prompt', sessionKey: 'e2', prompt: 'Pogai index.html jābūt violetai' });
  const cfA = await B.next((m) => m.t === 'conflict' && m.sessionKey === 'e2');
  ok(cfA && cfA.mode === 'ask', 'ask: conflict ar mode "ask"');
  const inbA = await A.next((m) => m.t === 'inbox' && /asked to confirm/.test(m.text));
  ok(!!inbA, 'ask: otrai sesijai "prasa apstiprinājumu"');
  const st = await httpReq(hub.port, 'GET', '/api/state?token=TM');
  ok(st.json.settings.conflictMode === 'ask' && st.json.state.settings.conflictMode === 'ask', '/api/state rāda settings');

  // persistence of a live change
  D.send({ t: 'settings', conflictMode: 'latest', reqId: 's3' });
  await D.next((m) => m.t === 'settings.ok' && m.reqId === 's3');
  await A.close(); await B.close(); await D.close();
  await hub.close();
  hub = await freshHub().start({ port: 0, data: dataDir, print: false });
  A = client(hub.port, { token: 'TM', role: 'agent', user: 'anna', machine: 'mA' });
  const w2 = await A.next((m) => m.t === 'welcome');
  ok(w2.settings.conflictMode === 'latest', 'režīms saglabājas meta.json pēc restarta');
  await A.close(); await hub.close();

  // env + precedence
  process.env.KOPA_CONFLICTS = 'off';
  hub = await freshHub().start({ port: 0, data: path.join(tmp, 'data-env'), token: 'TE', print: false });
  ok(hub.getSettings().conflictMode === 'off', 'KOPA_CONFLICTS=off');
  await hub.close();
  hub = await freshHub().start({ port: 0, data: path.join(tmp, 'data-env2'), token: 'TE', conflictMode: 'latest', print: false });
  ok(hub.getSettings().conflictMode === 'latest', 'start opcija pārspēj env');
  await hub.close();
  process.env.KOPA_CONFLICTS = 'ask';
}

async function suiteTarball(tmp) {
  console.log('\n# /kopa.tgz');
  process.env.KOPA_AI = 'off';
  const zlib = require('zlib');
  const tgz = path.join(tmp, 'kopa-0.1.0.tgz');
  let ready = null;
  const hub = await freshHub().start({ port: 0, data: path.join(tmp, 'data-tgz'), token: 'TT', print: false, tarballPath: () => ready });
  const get = (method) => new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: hub.port, method, path: '/kopa.tgz' }, (res) => {
      const chunks = []; res.on('data', (c) => chunks.push(c)); res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on('error', reject); req.end();
  });
  let r = await get('GET');
  ok(r.status === 404 && /nav gatava/.test(r.body.toString('utf8')), '/kopa.tgz 404 (latviski), kamēr pakotne nav gatava');
  const payload = zlib.gzipSync(Buffer.alloc(300 * 1024, 7));
  fs.writeFileSync(tgz, payload);
  ready = tgz;
  r = await get('GET');
  ok(r.status === 200 && r.headers['content-type'] === 'application/gzip' && Number(r.headers['content-length']) === payload.length && r.body.equals(payload), '/kopa.tgz straumē failu bez tokena', `${r.body.length} B`);
  r = await get('HEAD');
  ok(r.status === 200 && r.body.length === 0 && Number(r.headers['content-length']) === payload.length, 'HEAD /kopa.tgz');
  await hub.close();
  const hub2 = await freshHub().start({ port: 0, data: path.join(tmp, 'data-tgz'), print: false, tarballPath: tgz });
  const r2 = await httpReq(hub2.port, 'GET', '/kopa.tgz');
  ok(r2.status === 200, 'tarballPath kā virkne');
  await hub2.close();
  const hub3 = await freshHub().start({ port: 0, data: path.join(tmp, 'data-tgz'), print: false });
  ok((await httpReq(hub3.port, 'GET', '/kopa.tgz')).status === 404, 'bez tarballPath -> 404');
  await hub3.close();
}

async function suiteInvite(tmp) {
  console.log('\n# ielūgums vienā saitē (/api/invite, /i/<token>, /i/<token>.ps1)');
  process.env.KOPA_AI = 'off';
  const { spawn, spawnSync } = require('child_process');
  let tarball = null;
  const dataDir = path.join(tmp, 'data-invite');
  let hub = await freshHub().start({ port: 0, data: dataDir, token: 'TINV', project: 'Mans Projekts', print: false, tarballPath: () => tarball });
  const port = hub.port;
  const base = `http://127.0.0.1:${port}`;

  // /api/invite
  ok((await httpReq(port, 'GET', '/api/invite')).status === 401, '/api/invite bez tokena -> 401');
  let inv = (await httpReq(port, 'GET', '/api/invite?token=TINV')).json;
  ok(inv && inv.project === 'Mans Projekts' && inv.host === null && inv.publicBase === base && Array.isArray(inv.online) && inv.online.length === 0 && inv.files === 0, '/api/invite tukšam hub', JSON.stringify(inv));
  const A = client(port, { token: 'TINV', role: 'agent', user: 'anna', machine: 'mA' });
  await A.next((m) => m.t === 'welcome');
  const E = client(port, { token: 'TINV', role: 'agent', user: 'janis', machine: 'mE' });
  await E.next((m) => m.t === 'welcome');
  A.send({ t: 'file.put', path: 'a.txt', b64: b64('x'), baseVersion: null, reqId: 'i1' });
  await A.next((m) => m.t === 'file.ack' && m.reqId === 'i1');
  inv = (await httpReq(port, 'GET', '/api/invite?token=TINV', null, { 'x-forwarded-proto': 'https', 'x-forwarded-host': 'abc-def.trycloudflare.com' })).json;
  ok(inv.host === 'anna' && inv.publicBase === 'https://abc-def.trycloudflare.com' && inv.online.join() === 'anna,janis' && inv.files === 1, '/api/invite: host = senākais aģents, publicBase no x-forwarded-*', JSON.stringify(inv));

  // installer routes
  let r = await httpReq(port, 'GET', '/i/nepareizs');
  ok(r.status === 404 && /nav derīga/.test(r.text), '/i/<nepareizs tokens> -> 404 teksts');
  ok((await httpReq(port, 'GET', '/i/nepareizs.ps1')).status === 404 && (await httpReq(port, 'GET', '/i/')).status === 404, '/i/<nepareizs>.ps1 un /i/ -> 404');
  r = await httpReq(port, 'GET', '/i/TINV');
  const sh = r.text;
  ok(r.status === 200 && sh.startsWith('#!/usr/bin/env bash') && sh.includes(`local BASE='${base}'`) && sh.includes(`local LINK='${base}/?token=TINV'`) && sh.includes("local SLUG='mans-projekts'") && sh.includes("local HOST='anna'") && sh.includes("local AS=''"), 'bash skriptā pareizs base / tokens / slug / host');
  const shFile = path.join(tmp, 'install.sh');
  fs.writeFileSync(shFile, sh);
  const syn = spawnSync('bash', ['-n', shFile], { encoding: 'utf8' });
  ok(syn.status === 0, 'bash -n: sintakse kārtībā', syn.stderr.trim());
  r = await httpReq(port, 'GET', '/i/TINV?as=' + encodeURIComponent("Janis T';$(touch /tmp/kopa-pwn)"), null, { 'x-forwarded-proto': 'https', 'x-forwarded-host': 'x";$(touch /tmp/kopa-pwn)' });
  ok(r.text.includes("local AS='janis-t-touch-tmp-kopa-pwn'") && r.text.includes(`local BASE='https://127.0.0.1:${port}'`) && !r.text.includes('$(touch'), '?as= un Host tiek sanitizēti servera pusē');
  r = await httpReq(port, 'GET', '/i/TINV', null, { 'x-forwarded-proto': 'https', 'x-forwarded-host': 'abc-def.trycloudflare.com' });
  ok(r.text.includes("local LINK='https://abc-def.trycloudflare.com/?token=TINV'"), 'aiz tuneļa skripts lieto publisko https adresi');

  // PowerShell variant
  r = await httpReq(port, 'GET', '/i/TINV.ps1?as=Janis');
  const ps = r.text;
  ok(r.status === 200 && ps.charCodeAt(0) === 0xfeff && /^[\x00-\x7f]*$/.test(ps.slice(1)), '.ps1: UTF-8 BOM + tālāk tīrs ASCII');
  ok(ps.includes(`$base = '${base}'`) && ps.includes(`$link = '${base}/?token=TINV'`) && ps.includes("$slug = 'mans-projekts'") && ps.includes("$as = 'janis'") && ps.includes("'.kopa'") && ps.includes('claude plugin install kopa@kopa-tools --scope local') && ps.indexOf('Push-Location $dir') < ps.indexOf('plugin install') && ps.indexOf('# c) project folder') < ps.indexOf('Push-Location $dir') && ps.includes('Set-Location $dir') && /\r\n/.test(ps), '.ps1 saturā pareizs base / tokens / slug / vārds');
  const opens = (ps.match(/\{/g) || []).length, closes = (ps.match(/\}/g) || []).length;
  const b64s = [...ps.matchAll(/\(T '([A-Za-z0-9+/=]+)'\)/g)].map((m) => Buffer.from(m[1], 'base64').toString('utf8'));
  ok(opens === closes && b64s.length > 10 && b64s.some((x) => x === ' · {0} aicina tevi uz „{1}”') && b64s.some((x) => x === 'Gatavs. Projekts ir mapē {0}') && b64s.includes('Saite vairs nav derīga, palūdz jaunu.'), '.ps1: iekavas sabalansētas, latviešu teksti base64', `${b64s.length} teksti`);
  r = await httpReq(port, 'GET', '/i/TINV.ps1', null, { 'user-agent': 'Mozilla/5.0 (Windows NT; Windows NT 10.0; en-US) WindowsPowerShell/5.1.19041.1' });
  ok(r.status === 200 && r.text.startsWith('# kopa'), '.ps1 caur irm (PowerShell UA): bez BOM, lai iex nesaņem lieku simbolu');

  if (process.platform === 'win32') { await A.close(); await E.close(); await hub.close(); return; }

  // ---- REAL run of the bash installer with stubs ----
  const home = path.join(tmp, 'home-janis');
  const bin = path.join(tmp, 'inv-bin');        // node + claude stub
  const binNoClaude = path.join(tmp, 'inv-bin2'); // node only
  for (const d of [home, bin, binNoClaude]) fs.mkdirSync(d, { recursive: true });
  fs.symlinkSync(process.execPath, path.join(bin, 'node'));
  fs.symlinkSync(process.execPath, path.join(binNoClaude, 'node'));
  const claudeLog = path.join(tmp, 'claude-stub.log');
  const kopaLog = path.join(tmp, 'kopa-stub.log');
  fs.writeFileSync(path.join(bin, 'claude'), `#!/bin/bash\necho "$PWD :: $*" >> "${claudeLog}"\nif [ "$1 $2" = "plugin list" ]; then echo "  > kopa@kopa-tools (user)"; fi\nexit 0\n`);
  fs.chmodSync(path.join(bin, 'claude'), 0o755);
  const stubCjs = `const fs = require('fs');
fs.appendFileSync(${JSON.stringify(kopaLog)}, JSON.stringify(process.argv.slice(2)) + '\\n');
if (process.argv[2] === 'join') {
  if (process.env.KOPA_STUB_FAIL === '401') { console.error('kopa: hub atbildēja 401 (nederīgs tokens)'); process.exit(1); }
  if (process.env.KOPA_STUB_FAIL) { console.error('hub nav sasniedzams'); process.exit(1); }
  if (process.env.KOPA_STUB_SLOW) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Number(process.env.KOPA_STUB_SLOW));
  console.log('savienojos...');
  console.log('Pieslēgts kā ' + process.argv[process.argv.indexOf('--name') + 1] + ' · 3 faili sinhronizēti');
}
`;
  const mkTgz = (name, nested) => {
    const stage = path.join(tmp, 'stage-' + name);
    const rootDir = nested ? path.join(stage, 'kopa-plugin') : stage;
    fs.mkdirSync(path.join(rootDir, 'dist'), { recursive: true });
    fs.mkdirSync(path.join(rootDir, '.claude-plugin'), { recursive: true });
    fs.writeFileSync(path.join(rootDir, '.claude-plugin', 'plugin.json'), JSON.stringify({ name: 'kopa', version: name }));
    fs.writeFileSync(path.join(rootDir, 'dist', 'kopa.cjs'), stubCjs);
    const out = path.join(tmp, name + '.tgz');
    const t = spawnSync('tar', ['-czf', out, '-C', stage, '.']);
    if (t.status !== 0) throw new Error('tar failed');
    return out;
  };
  const run = (script, env, pathDir) => new Promise((resolve) => {
    const child = spawn('bash', [], { env: { HOME: home, PATH: `${pathDir || bin}:/usr/bin:/bin`, USER: 'Janis', LOGNAME: 'Janis', LANG: 'C.UTF-8', KOPA_LANG: 'lv', ...env }, stdio: ['pipe', 'pipe', 'pipe'], detached: true });
    let out = '';
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (out += d));
    child.on('close', (code) => resolve({ code, out, lines: out.split('\n').filter((l) => l.length) }));
    child.stdin.end(script); // exactly like: curl -fsSL <base>/i/<token> | bash
  });
  const readLog = (f) => (fs.existsSync(f) ? fs.readFileSync(f, 'utf8').trim().split('\n').filter(Boolean) : []);

  // 0) package not ready yet -> clean failure
  let res = await run(sh, { KOPA_NO_CLAUDE: '1' });
  ok(res.code === 1 && /✗ Neizdevās lejupielādēt kopa/.test(res.out) && res.lines.length <= 12 && !fs.existsSync(path.join(home, '.kopa', 'plugin')), 'pakotne nav gatava -> ✗ ar skaidrojumu, exit 1', res.lines[res.lines.length - 2]);

  // 1) first install
  tarball = mkTgz('v1', false);
  const t0 = Date.now();
  res = await run(sh, { KOPA_NO_CLAUDE: '1', KOPA_NAME: 'Janis' });
  const sample = res.out;
  ok(res.code === 0, 'īsts bash palaidiens: exit 0', `${Date.now() - t0} ms`);
  ok(res.lines.length <= 12 && !/\x1b|\r/.test(res.out), 'izvade ≤ 12 rindas, bez ANSI krāsām un bez "dzīvās" rindas (nav TTY)', `${res.lines.length} rindas`);
  const marks = res.lines.filter((l) => l.startsWith('✓ '));
  ok(res.lines[0] === 'kopa · anna aicina tevi uz „mans-projekts”' && marks.length === 4 && marks[0] === '✓ Node.js v' + process.versions.node.split('.')[0] + ' un Claude Code ir'
    && /^✓ kopa lejupielādēts( {2}\d+\.\ds)?$/.test(marks[1]) && /^✓ Claude Code spraudnis ieslēgts šai mapei( {2}\d+\.\ds)?$/.test(marks[2]), 'virsraksts + 4 soļi ar ✓ (ar laiku pie soļiem)', marks.join(' | '));
  ok(JSON.parse(fs.readFileSync(path.join(home, '.kopa', 'plugin', '.claude-plugin', 'plugin.json'), 'utf8')).version === 'v1' && fs.existsSync(path.join(home, '.kopa', 'plugin', 'dist', 'kopa.cjs')), 'spraudnis izpakots ~/.kopa/plugin');
  const projDir = path.join(home, 'mans-projekts');
  const joinArgs = JSON.parse(readLog(kopaLog).pop());
  ok(JSON.stringify(joinArgs) === JSON.stringify(['join', `${base}/?token=TINV`, '--cwd', projDir, '--name', 'janis']) && fs.statSync(projDir).isDirectory(), 'join izsaukts ar saiti, --cwd un --name', joinArgs.join(' '));
  let cl = readLog(claudeLog);
  const realProj = fs.realpathSync(projDir);
  ok(cl.length === 3 && cl[0].endsWith(` :: plugin marketplace add ${path.join(home, '.kopa', 'plugin')}`) && cl[1] === `${realProj} :: plugin install kopa@kopa-tools --scope local` && cl[2] === `${realProj} :: plugin list`, 'spraudnis ieslēgts tikai projekta mapē: install --scope local + list palaisti no tās', cl.map((l) => l.replace(home, '~')).join(' | '));
  ok(fs.statSync(projDir).mtimeMs <= fs.statSync(claudeLog).mtimeMs, 'mape izveidota pirms spraudņa instalēšanas');
  ok(res.lines.some((l) => l.startsWith('✓ Pieslēgts kā janis · 3 faili sinhronizēti')) && res.lines.includes('│ Gatavs. Projekts ir mapē ~/mans-projekts')
    && res.lines.includes('│ Tālāk palaid:') && res.lines.includes(`│   cd "${projDir}" && claude`) && /uzticies mapei: atbildi Jā/.test(res.lines[res.lines.length - 1])
    && !cl.some((l) => / :: *$/.test(l)), 'join pēdējā rinda + kopsavilkums ar VIENU nākamo komandu; Claude netiek palaists');
  ok(fs.readdirSync(os.tmpdir()).filter((f) => f.startsWith('kopa.')).every((f) => !fs.existsSync(path.join(os.tmpdir(), f, 'kopa.tgz'))), 'pagaidu faili satīrīti');

  // 2) update run: nested tgz layout, old agent stopped, non-empty unrelated folder is left alone, ?as= name
  fs.writeFileSync(path.join(projDir, 'mans-cits-fails.txt'), 'nav kopa projekts');
  tarball = mkTgz('v2', true);
  fs.writeFileSync(claudeLog, ''); fs.writeFileSync(kopaLog, '');
  const shAs = (await httpReq(port, 'GET', '/i/TINV?as=Janis%20T')).text;
  res = await run(shAs, { KOPA_NO_CLAUDE: '1' });
  const kl = readLog(kopaLog).map((l) => JSON.parse(l));
  ok(res.code === 0 && res.lines.length <= 12 && JSON.parse(fs.readFileSync(path.join(home, '.kopa', 'plugin', '.claude-plugin', 'plugin.json'), 'utf8')).version === 'v2' && res.lines.some((l) => l.startsWith('✓ kopa atjaunināts')), 'atkārtots palaidiens atjauno spraudni un pasaka "atjaunināts" (tgz ar apakšmapi)', `${res.lines.length} rindas`);
  ok(kl[0][0] === 'stop' && kl[1][0] === 'join' && kl[1][3] === path.join(home, 'mans-projekts-kopa') && kl[1][5] === 'janis-t', 'vecais aģents apturēts; aizņemta mape -> <slug>-kopa; vārds no ?as=', kl[1].join(' '));
  ok(res.lines.some((l) => l.startsWith('! ') && l.includes('mans-projekts-kopa')) && fs.readdirSync(projDir).join() === 'mans-cits-fails.txt', 'par citu mapi pasaka; svešā mape neaiztikta');
  cl = readLog(claudeLog);
  const dir2 = fs.realpathSync(path.join(home, 'mans-projekts-kopa'));
  ok(cl.some((l) => l.endsWith(' :: plugin marketplace update kopa-tools')) && cl.includes(`${dir2} :: plugin install kopa@kopa-tools --scope local`) && cl.includes(`${dir2} :: plugin update kopa@kopa-tools --scope local`) && cl[cl.length - 1] === `${dir2} :: plugin list`, 'atjaunojot: marketplace update + plugin update --scope local jaunajā mapē');

  // 3) folder that already is a kopa project is reused; KOPA_DIR respected
  fs.mkdirSync(path.join(projDir, '.kopa'), { recursive: true });
  fs.writeFileSync(path.join(projDir, '.kopa', 'config.json'), '{}');
  fs.writeFileSync(kopaLog, '');
  res = await run(sh, { KOPA_NO_CLAUDE: '1' });
  ok(res.code === 0 && JSON.parse(readLog(kopaLog).pop())[3] === projDir && JSON.parse(readLog(kopaLog).pop())[5] === os.userInfo().username.toLowerCase().replace(/[^a-z0-9._-]/g, ''), 'esošs kopa projekts tiek izmantots atkārtoti; vārds no id -un', JSON.parse(readLog(kopaLog).pop())[5]);
  const custom = path.join(home, 'cita vieta', 'proj');
  res = await run(sh, { KOPA_NO_CLAUDE: '1', KOPA_DIR: custom });
  ok(res.code === 0 && JSON.parse(readLog(kopaLog).pop())[3] === custom && fs.existsSync(custom), 'KOPA_DIR ar atstarpēm ceļā');

  // async on purpose: the hub runs in this process, a spawnSync would freeze it while the script calls it
  const runCmd = (cmd, args, env, input) => new Promise((resolve) => {
    const child = spawn(cmd, args, { env, stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.on('data', (d) => (out += d)); child.stderr.on('data', (d) => (out += d));
    child.on('close', (code) => resolve({ status: code, stdout: out }));
    child.stdin.end(input || '');
  });
  // 3b) in a real terminal: colours, a live line per step, timings; HOME with a space; Git Bash is sent to PowerShell
  let ttySample = '';
  if (process.platform === 'linux' && spawnSync('script', ['--version']).status === 0) {
    const home2 = path.join(tmp, 'home janis tty');
    fs.mkdirSync(home2, { recursive: true });
    const shTty = path.join(tmp, 'install-tty.sh');
    fs.writeFileSync(shTty, sh);
    const tty = await runCmd('script', ['-qefc', `bash ${shTty}`, '/dev/null'], { HOME: home2, PATH: `${bin}:/usr/bin:/bin`, TERM: 'xterm-256color', LANG: 'C.UTF-8', KOPA_LANG: 'lv', KOPA_NO_CLAUDE: '1', KOPA_NAME: 'Janis', KOPA_STUB_SLOW: '450' });
    const raw = tty.stdout || '';
    // what the terminal shows at the end: apply \r + erase-line, drop colours
    ttySample = raw.replace(/\r\n/g, '\n').split('\n').map((l) => l.split('\r').pop().replace(/\x1b\[K/g, '')).join('\n').replace(/\x1b\[[0-9;]*m/g, '').trimEnd();
    const shown = ttySample.split('\n').filter((l) => l.length);
    ok(tty.status === 0 && /\x1b\[38;5;\d+m/.test(raw) && /[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]\x1b\[0m Pieslēdzos projektam…/.test(raw) && /\r\x1b\[K/.test(raw), 'terminālī: krāsas un rinda, kas griežas, kamēr solis notiek');
    ok(shown.length <= 12 && shown.some((l) => /^✓ Pieslēgts kā janis · 3 faili sinhronizēti {2}0\.[4-9]s$/.test(l)) && !shown.some((l) => /[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]/.test(l)), 'terminālī: beigās paliek ≤ 12 tīras rindas, solim blakus laiks', shown.find((l) => l.includes('Pieslēgts')));
    ok(fs.existsSync(path.join(home2, '.kopa', 'plugin', 'dist', 'kopa.cjs')) && fs.existsSync(path.join(home2, 'mans-projekts')) && shown.includes(`│   cd "${path.join(home2, 'mans-projekts')}" && claude`), 'mājas mape ar atstarpi nosaukumā: viss nonāk pareizajā vietā, komanda ir pēdiņās');
  }
  const fakeUname = path.join(tmp, 'gitbash-bin');
  fs.mkdirSync(fakeUname, { recursive: true });
  fs.writeFileSync(path.join(fakeUname, 'uname'), '#!/bin/bash\necho MINGW64_NT-10.0-19045\n');
  fs.chmodSync(path.join(fakeUname, 'uname'), 0o755);
  res = await run(shAs, { KOPA_NO_CLAUDE: '1' }, `${fakeUname}:${bin}`);
  ok(res.code === 1 && /Git Bash/.test(res.out) && res.out.includes(`irm '${base}/i/TINV.ps1?as=janis-t' | iex`), 'Git Bash uz Windows: pasaka izmantot PowerShell komandu', res.lines[res.lines.length - 1].trim());
  // an expired link is detected before anything is downloaded or changed
  const deadSh = sh.replace("local TOK='TINV'", "local TOK='vecs-tokens'");
  const home3 = path.join(tmp, 'home-dead');
  fs.mkdirSync(home3, { recursive: true });
  const dead = await runCmd('bash', [], { HOME: home3, PATH: `${bin}:/usr/bin:/bin`, LANG: 'C.UTF-8', KOPA_LANG: 'lv', KOPA_NO_CLAUDE: '1' }, deadSh);
  ok(dead.status === 1 && dead.stdout.includes('✗ Saite vairs nav derīga, palūdz jaunu.') && !fs.existsSync(path.join(home3, '.kopa')), 'novecojusi saite: "Saite vairs nav derīga, palūdz jaunu." un nekas netiek mainīts');
  const unreachable = await runCmd('bash', [], { HOME: home3, PATH: `${bin}:/usr/bin:/bin`, LANG: 'C.UTF-8', KOPA_LANG: 'lv', KOPA_NO_CLAUDE: '1' }, sh.replace(`local BASE='${base}'`, "local BASE='http://127.0.0.1:9'"));
  ok(unreachable.status === 1 && /✗ kopa pie anna nav sasniedzama/.test(unreachable.stdout) && /palūdz jaunu saiti/.test(unreachable.stdout), 'hub nav sasniedzams: skaidri pasaka, ko darīt');
  // no write permission to ~/.kopa
  if (process.getuid && process.getuid() !== 0) {
    const home4 = path.join(tmp, 'home-ro');
    fs.mkdirSync(path.join(home4, '.kopa'), { recursive: true });
    fs.chmodSync(path.join(home4, '.kopa'), 0o555);
    const ro = await runCmd('bash', [], { HOME: home4, PATH: `${bin}:/usr/bin:/bin`, LANG: 'C.UTF-8', KOPA_LANG: 'lv', KOPA_NO_CLAUDE: '1' }, sh);
    ok(ro.status === 1 && /✗ Nav tiesību rakstīt mapē/.test(ro.stdout), 'nav rakstīšanas tiesību ~/.kopa: skaidra kļūda');
    fs.chmodSync(path.join(home4, '.kopa'), 0o755);
  }
  // old Node
  const oldNode = path.join(tmp, 'oldnode-bin');
  fs.mkdirSync(oldNode, { recursive: true });
  fs.writeFileSync(path.join(oldNode, 'node'), '#!/bin/bash\necho 16\n');
  fs.chmodSync(path.join(oldNode, 'node'), 0o755);
  res = await run(sh, { KOPA_NO_CLAUDE: '1' }, `${oldNode}:${bin}`);
  ok(res.code === 1 && /✗ Node\.js v16 ir par vecu \(vajag 18 vai jaunāku\)/.test(res.out), 'vecs Node.js: pasaka versiju un ko darīt');

  // 4) failures: no claude, join fails, plugin not listed
  res = await run(sh, { KOPA_NO_CLAUDE: '1' }, binNoClaude);
  ok(res.code === 1 && /✗ Nav atrasts Claude Code/.test(res.out) && res.out.includes('npm i -g @anthropic-ai/claude-code') && res.lines.length <= 12, 'nav claude -> ✗ ar instalācijas komandu, exit 1', res.lines.slice(1).join(' / '));
  res = await run(sh, { KOPA_NO_CLAUDE: '1' }, path.join(tmp, 'nav-tadas-mapes'));
  ok(res.code === 1 && /✗ Nav atrasts Node\.js/.test(res.out) && res.out.includes(process.platform === 'darwin' ? 'brew install node' : 'https://nodejs.org'), 'nav node -> ✗ ar instalācijas norādi');
  res = await run(sh, { KOPA_NO_CLAUDE: '1', KOPA_STUB_FAIL: '1' });
  ok(res.code === 1 && /✗ Neizdevās pieslēgties: hub nav sasniedzams/.test(res.out) && res.lines.length <= 12, 'join kļūda -> ✗ ar pēdējo rindu, exit 1');
  res = await run(sh, { KOPA_NO_CLAUDE: '1', KOPA_STUB_FAIL: '401' });
  ok(res.code === 1 && res.out.includes('✗ Saite vairs nav derīga, palūdz jaunu.'), 'join ar novecojušu saiti -> tieši "Saite vairs nav derīga, palūdz jaunu."');
  fs.writeFileSync(path.join(bin, 'claude'), `#!/bin/bash\nexit 1\n`);
  res = await run(sh, { KOPA_NO_CLAUDE: '1' });
  ok(res.code === 1 && /✗ Claude Code spraudni neizdevās uzinstalēt/.test(res.out) && res.out.includes(`claude plugin marketplace add ~/.kopa/plugin && cd "${projDir}" && claude plugin install kopa@kopa-tools --scope local`), 'spraudnis nav sarakstā -> ✗ ar manuālajām komandām');

  await A.close(); await E.close();
  await hub.close();

  // hostName option wins and is persisted
  hub = await freshHub().start({ port: 0, data: dataDir, print: false, hostName: 'Ānna Š' });
  inv = (await httpReq(hub.port, 'GET', '/api/invite?token=TINV')).json;
  ok(inv.host === 'Ānna Š' && (await httpReq(hub.port, 'GET', '/i/TINV')).text.includes("local HOST='anna-s'"), 'hostName opcija: /api/invite rāda to, skriptā sanitizēta');
  await hub.close();
  hub = await freshHub().start({ port: 0, data: dataDir, print: false });
  ok((await httpReq(hub.port, 'GET', '/api/invite?token=TINV')).json.host === 'Ānna Š', 'hostName saglabājas pēc restarta');
  await hub.close();

  console.log('\n--- bash instalētāja izvade (nav terminālis, piem. žurnālā) ---\n' + sample.trimEnd().replace(new RegExp(home.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'g'), '/Users/janis') + '\n---');
  if (ttySample) console.log('--- bash instalētāja izvade terminālī (krāsas noņemtas; soļi pirms ✓ rādās kā "⠋ Pieslēdzos projektam…") ---\n' + ttySample.split(path.join(tmp, 'home janis tty')).join('/Users/janis') + '\n---');
}

async function suiteCli(tmp) {
  if (process.platform === 'win32') return;
  console.log('\n# ai.js cli režīms (viltots `claude` uz PATH)');
  const bin = path.join(tmp, 'fakebin');
  fs.mkdirSync(bin, { recursive: true });
  const logf = path.join(tmp, 'fake-claude.log');
  fs.writeFileSync(path.join(bin, 'claude'), `#!/bin/bash
input=$(cat)
echo "start $(date +%s%N) $PWD $*" >> "${logf}"
sleep 0.3
echo "end $(date +%s%N)" >> "${logf}"
if echo "$input" | grep -q "<<<BASE>>>"; then printf '{"type":"result","is_error":false,"result":"MERGED\\\\n"}'
else printf '{"type":"result","is_error":false,"result":"{\\\\"task\\\\":\\\\"CLI uzdevums\\\\",\\\\"conflict\\\\":null}"}'; fi
`);
  fs.chmodSync(path.join(bin, 'claude'), 0o755);
  const oldPath = process.env.PATH;
  process.env.PATH = bin + path.delimiter + oldPath;
  delete process.env.KOPA_AI; delete process.env.ANTHROPIC_API_KEY;
  delete process.env.KOPA_AI_FAST_MODEL; delete process.env.KOPA_AI_MERGE_MODEL;
  delete require.cache[require.resolve('../src/hub/ai.js')];
  const { createAI } = require('../src/hub/ai.js');
  const ai = createAI({});
  ok(ai.mode === 'cli', 'auto: bez API atslēgas, ar claude uz PATH -> cli');
  const t0 = Date.now();
  const res = await Promise.all([1, 2, 3, 4, 5].map((i) => ai.analyzePrompt({ prompt: `darbs ${i}`, session: { key: 's' + i, label: 'r#1', user: 'r' }, others: [] })));
  const took = Date.now() - t0;
  ok(res.every((r) => r.task === 'CLI uzdevums'), 'claude -p rezultāts parsēts');
  const lines = fs.readFileSync(logf, 'utf8').trim().split('\n');
  let cur = 0, max = 0;
  const evs = lines.map((l) => l.split(' ')).map((p) => ({ k: p[0], t: BigInt(p[1]) })).sort((a, b) => (a.t < b.t ? -1 : 1));
  for (const e of evs) { cur += e.k === 'start' ? 1 : -1; max = Math.max(max, cur); }
  ok(max === 2, 'ne vairāk kā 2 vienlaicīgi claude -p', `max ${max}, 5 izsaukumi ${took} ms`);
  const cwds = lines.filter((l) => l.startsWith('start')).map((l) => l.split(' ')[2]);
  ok(cwds.every((d) => fs.realpathSync(d) === fs.realpathSync(os.tmpdir())), 'claude -p palaists os.tmpdir(), nevis projekta mapē');
  ok(lines[0].includes('-p --model haiku --output-format json'), 'claude -p argumenti');
  const merged = await ai.mergeFile({ path: 'a', base: 'x\n', ours: 'y\n', theirs: 'z\n' });
  ok(merged === 'MERGED\n', 'cli merge');
  process.env.PATH = oldPath;
}

// ---------- helpers for the newer suites ----------
let rqSeq = 0;
function put(c, p, text, base, sessionKey) {
  const id = 'q' + (++rqSeq);
  const buf = Buffer.isBuffer(text) ? text : Buffer.from(text);
  c.send({ t: 'file.put', path: p, b64: buf.toString('base64'), hash: P.sha1(buf), baseVersion: base, reqId: id, origin: sessionKey ? { sessionKey } : undefined });
  return id;
}
// the hub's answer to a put: file.ack, or (after a merge) file.update carrying the same reqId
const settled = (c, id, timeout = 5000) => c.next((m) => (m.t === 'file.ack' || m.t === 'file.update' || m.t === 'error') && m.reqId === id, timeout);
async function connect(port, token, user, machine, role = 'agent') {
  const c = client(port, { token, role, user, machine });
  c.welcome = await c.next((m) => m.t === 'welcome');
  return c;
}
function copyDir(src, dst) { fs.cpSync(src, dst, { recursive: true }); }
const pct = (arr, q) => { const a = [...arr].sort((x, y) => x - y); return a.length ? a[Math.min(a.length - 1, Math.floor(a.length * q))] : 0; };

async function suiteAiKey(tmp) {
  console.log('\n# AI atslēga: KOPA_API_KEY / ~/.kopa/anthropic-key / ANTHROPIC_API_KEY, /api/ai-test');
  const saved = { ...process.env };
  const home = path.join(tmp, 'kopahome-key');
  fs.mkdirSync(home, { recursive: true });
  const keyFile = path.join(home, 'anthropic-key');
  const emptyBin = path.join(tmp, 'emptybin'); fs.mkdirSync(emptyBin, { recursive: true });
  for (const k of ['KOPA_AI', 'ANTHROPIC_API_KEY', 'KOPA_API_KEY']) delete process.env[k];
  process.env.KOPA_HOME = home;
  process.env.KOPA_KEY_POLL_MS = '40';
  process.env.PATH = emptyBin; // no `claude` here: without a key the coordinator is off
  let fail500 = false;
  const mock = await startMock((body) => (fail500 ? 'nav JSON' : '{"task":"Atslēgas tests","conflict":null}'));
  process.env.ANTHROPIC_BASE_URL = `http://127.0.0.1:${mock.port}`;
  process.env.KOPA_AI_FAST_MODEL = 'mock-fast';
  const logs = [];
  const hub = await freshHub().start({ port: 0, data: path.join(tmp, 'data-key'), token: 'TKEYSECRET', print: false, log: (...a) => logs.push(a.join(' ')) });
  const port = hub.port;
  const D = await connect(port, 'TKEYSECRET', 'panelis', 'd', 'dashboard');
  ok(D.welcome.ai.mode === 'off' && D.welcome.state.ai && D.welcome.state.ai.mode === 'off', 'bez atslēgas un bez claude: AI off (welcome.ai + state.ai)');
  let t = (await httpReq(port, 'POST', '/api/ai-test?token=TKEYSECRET')).json;
  ok(t && t.mode === 'off' && t.ok === true && t.keySource === null, '/api/ai-test off režīmā', JSON.stringify(t));
  ok((await httpReq(port, 'POST', '/api/ai-test')).status === 401, '/api/ai-test bez tokena -> 401');

  // key file appears while the hub runs -> api, no restart
  fs.writeFileSync(keyFile, '# mana atslēga\n\n  sk-file-KEY-111  \n');
  const t0 = Date.now();
  const st = await D.next((m) => m.t === 'state' && m.ai && m.ai.mode === 'api', 2000);
  ok(!!st && /api \(mock-fast/.test(st.ai.describe), 'atslēgas fails parādās -> režīms api bez hub restarta (nākamajā state)', `${Date.now() - t0} ms`);
  ok(!!(await D.next((m) => m.t === 'event' && m.kind === 'settings' && m.setting === 'ai' && m.value === 'api', 1000)), 'notikums "settings" par AI režīma maiņu');
  t = (await httpReq(port, 'POST', '/api/ai-test?token=TKEYSECRET')).json;
  ok(t.mode === 'api' && t.ok && t.keySource === 'file:anthropic-key' && typeof t.ms === 'number', '/api/ai-test: api, ok, ms', JSON.stringify(t));
  ok(mock.calls.length === 1 && mock.calls[0].headers['x-api-key'] === 'sk-file-KEY-111', 'API saņem atslēgu no faila (komentārs un tukšumi ignorēti)');

  // KOPA_API_KEY beats the file; ANTHROPIC_API_KEY is the last resort
  process.env.KOPA_API_KEY = 'sk-env-KOPA-222';
  process.env.ANTHROPIC_API_KEY = 'sk-env-ANTHROPIC-333';
  t = (await httpReq(port, 'POST', '/api/ai-test?token=TKEYSECRET')).json;
  ok(t.keySource === 'env:KOPA_API_KEY' && mock.calls[mock.calls.length - 1].headers['x-api-key'] === 'sk-env-KOPA-222', 'KOPA_API_KEY ir pirmā');
  delete process.env.KOPA_API_KEY;
  fs.writeFileSync(keyFile, '   \n');
  await sleep(150);
  t = (await httpReq(port, 'POST', '/api/ai-test?token=TKEYSECRET')).json;
  ok(t.keySource === 'env:ANTHROPIC_API_KEY' && mock.calls[mock.calls.length - 1].headers['x-api-key'] === 'sk-env-ANTHROPIC-333', 'tukšs fails ignorēts -> ANTHROPIC_API_KEY kā pēdējā');
  delete process.env.ANTHROPIC_API_KEY;
  fs.writeFileSync(keyFile, 'sk-file-KEY-444\n');
  await sleep(150);

  // failing API: ok:false with an error, and the key never shows up anywhere
  fail500 = true;
  t = (await httpReq(port, 'POST', '/api/ai-test?token=TKEYSECRET')).json;
  ok(t.mode === 'api' && t.ok === false && typeof t.error === 'string' && t.error.length > 0, '/api/ai-test ar salūzušu AI -> ok:false + kļūda', t.error);
  const A = await connect(port, 'TKEYSECRET', 'anna', 'mA');
  A.send({ t: 'prompt', sessionKey: 'k1', prompt: 'Salabo galveni' });
  await waitUntil(() => { const s = D.state(); return s && s.sessions.some((x) => x.key === 'k1' && x.task); }, 2000);
  const doc = await httpReq(port, 'GET', '/api/doctor?token=TKEYSECRET');
  const state = await httpReq(port, 'GET', '/api/state?token=TKEYSECRET');
  const all = doc.text + state.text + logs.join('\n') + JSON.stringify(D.msgs, (k, v) => (typeof v === 'bigint' ? undefined : v));
  ok(doc.status === 200 && !/sk-file-KEY|sk-env-/.test(all), 'API atslēga nekur neparādās (doctor, state, žurnāls, WS ziņas)');
  ok(!logs.join('\n').includes('TKEYSECRET') && !doc.text.includes('TKEYSECRET'), 'tokens nav ne žurnālā, ne /api/doctor', `${logs.length} žurnāla rindas`);
  ok(doc.json.ai.keySource === 'file:anthropic-key' && doc.json.ai.lastAnalyze && doc.json.ai.errors >= 1 && doc.json.ai.lastError, 'doctor.ai: keySource, pēdējais mērījums, kļūdu skaits');

  fs.rmSync(keyFile);
  ok(!!(await D.next((m) => m.t === 'state' && m.ai && m.ai.mode === 'off', 2000)), 'atslēgas fails izdzēsts -> atpakaļ uz off');
  await A.close(); await D.close(); await hub.close(); mock.srv.close();
  for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
  Object.assign(process.env, saved);
}

async function suiteProvisional(tmp) {
  if (process.platform === 'win32') return;
  console.log('\n# lēns AI (cli): tūlītējs heuristikas konflikts, ko AI apstiprina vai atsauc (conflict.cancel)');
  const saved = { ...process.env };
  const bin = path.join(tmp, 'slowbin');
  fs.mkdirSync(bin, { recursive: true });
  // a slow `claude -p`: 500 ms; says "no conflict" when the prompt contains NEPARKLAJAS, else a conflict with anna#1
  fs.writeFileSync(path.join(bin, 'claude'), `#!/bin/bash
input=$(cat)
sleep 0.5
if echo "$input" | grep -q "OBLIGATI"; then printf '{"type":"result","is_error":false,"result":"{\\\\"task\\\\":\\\\"Poga zaļa\\\\",\\\\"conflict\\\\":{\\\\"with\\\\":\\\\"anna#1\\\\",\\\\"reason\\\\":\\\\"AI: abi maina pogu\\\\",\\\\"suggestion\\\\":\\\\"Vienojieties\\\\"}}"}'
elif echo "$input" | grep -q "NEPARKLAJAS"; then printf '{"type":"result","is_error":false,"result":"{\\\\"task\\\\":\\\\"Cits stūris\\\\",\\\\"conflict\\\\":null}"}'
else printf '{"type":"result","is_error":false,"result":"{\\\\"task\\\\":\\\\"Poga dzeltena\\\\",\\\\"conflict\\\\":{\\\\"with\\\\":\\\\"anna#1\\\\",\\\\"reason\\\\":\\\\"AI: abi maina pogu\\\\",\\\\"suggestion\\\\":\\\\"Vienojieties\\\\"}}"}'; fi
`);
  fs.chmodSync(path.join(bin, 'claude'), 0o755);
  for (const k of ['KOPA_AI', 'ANTHROPIC_API_KEY', 'KOPA_API_KEY', 'KOPA_AI_FAST_MODEL', 'KOPA_AI_MERGE_MODEL']) delete process.env[k];
  process.env.KOPA_HOME = path.join(tmp, 'kopahome-prov');
  process.env.KOPA_AI_SLOW_MS = '200'; // the fake claude answers in 500 ms: that counts as slow here
  process.env.PATH = bin + path.delimiter + saved.PATH;
  const hub = await freshHub().start({ port: 0, data: path.join(tmp, 'data-prov'), token: 'TP', print: false });
  const A = await connect(hub.port, 'TP', 'anna', 'mA');
  const B = await connect(hub.port, 'TP', 'janis', 'mB');
  const D = await connect(hub.port, 'TP', 'panelis', 'd', 'dashboard');
  ok(A.welcome.ai.mode === 'cli', 'režīms cli');
  A.send({ t: 'session.upsert', sessionKey: 'a1', status: 'working' });
  A.send({ t: 'claim', sessionKey: 'a1', path: 'src/Button.tsx' });
  B.send({ t: 'session.upsert', sessionKey: 'b1', status: 'idle' });
  B.send({ t: 'session.upsert', sessionKey: 'b2', status: 'idle' });
  await sleep(60);

  // 1) heuristic hit, AI confirms: asked immediately, exactly once
  let t0 = Date.now();
  B.send({ t: 'prompt', sessionKey: 'b1', prompt: 'Nomaini Button.tsx pogu uz dzeltenu' });
  const c1 = await B.next((m) => m.t === 'conflict', 400);
  const tProv = Date.now() - t0;
  ok(c1 && c1.provisional === true && c1.mode === 'ask' && c1.withSessionKey === 'a1' && tProv < 300, 'heuristikas konflikts atnāk uzreiz, negaidot claude -p', `${tProv} ms (claude -p atbild pēc 500 ms)`);
  await sleep(150);
  ok(!A.has((m) => m.t === 'inbox'), 'provizorisks konflikts: vecākā sesija vēl NEKO nesaņem');
  const n1 = await A.next((m) => m.t === 'inbox' && /wanted/.test(m.text), 1500);
  ok(n1 && n1.kind === 'conflict' && n1.quiet === true && Date.now() - t0 >= 450, 'vecākā sesija paziņojumu saņem tikai pēc AI apstiprinājuma (kind: conflict)', `${Date.now() - t0} ms pēc prompta`);
  await sleep(400);
  ok(!B.has((m) => m.t === 'conflict.cancel') && B.msgs.filter((m) => m.t === 'conflict').length === 1, 'AI apstiprina to pašu konfliktu: nekas netiek atsaukts un nav otra jautājuma');
  ok(A.msgs.filter((m) => m.t === 'inbox').length === 1, 'vecākajai sesijai tieši viens paziņojums');
  B.send({ t: 'conflict.ack', conflictId: c1.id, sessionKey: 'b1', decision: 'cancel' });
  const fyi = await A.next((m) => m.t === 'inbox' && /cancelled/.test(m.text), 500);
  ok(fyi && fyi.quiet === true && fyi.kind === 'info', 'atbildes FYI vecākajai sesijai ir kluss (quiet:true, kind: info)');

  // 2) heuristic hit, AI says "no overlap": cancelled before the user is asked
  t0 = Date.now();
  B.send({ t: 'prompt', sessionKey: 'b2', prompt: 'NEPARKLAJAS: pievieno Button.tsx komentāru faila beigās' });
  const c2 = await B.next((m) => m.t === 'conflict' && m.sessionKey === 'b2', 400);
  ok(c2 && c2.provisional === true, 'otrs heuristikas konflikts uzreiz');
  const cc = await B.next((m) => m.t === 'conflict.cancel', 2500);
  ok(cc && cc.conflictId === c2.id && cc.sessionKey === 'b2', 'AI neatrod pārklāšanos -> conflict.cancel ar to pašu conflictId', `${Date.now() - t0} ms pēc prompta`);
  ok(!!(await D.next((m) => m.t === 'conflict.cancel' && m.conflictId === c2.id, 500)) && !!(await D.next((m) => m.t === 'event' && m.kind === 'conflict_cancel', 500)), 'panelis saņem conflict.cancel + notikumu conflict_cancel');
  await sleep(200);
  ok(!A.has((m) => m.t === 'inbox' && !m._used), 'atsaukts provizorisks konflikts: vecākā sesija nesaņem ne brīdinājumu, ne atsaukumu', `inbox kopā ${A.msgs.filter((m) => m.t === 'inbox').length} (abi no 1. gadījuma)`);
  // the cancelled conflict no longer "waits for an answer": the next prompt is analysed normally
  B.send({ t: 'prompt', sessionKey: 'b2', prompt: 'NEPARKLAJAS: sakārto importus failā utils.ts' });
  ok(!!(await waitUntil(() => { const s = D.state(); const x = s && s.sessions.find((y) => y.key === 'b2'); return x && /sakārto importus/.test(x.lastPrompt || ''); }, 3000)), 'pēc atsaukšanas nākamais prompts ir jauns uzdevums, nevis "atbilde uz jautājumu"');

  // 3) latest mode: no provisional notice (a wrong "you lost" message would stop the other session for nothing)
  await httpReq(hub.port, 'POST', '/api/settings?token=TP', { conflictMode: 'latest' });
  B.send({ t: 'session.upsert', sessionKey: 'b3', status: 'idle' });
  t0 = Date.now();
  B.send({ t: 'prompt', sessionKey: 'b3', prompt: 'OBLIGATI: pārkrāso Button.tsx pogu zaļu' });
  const early = await B.next((m) => m.t === 'conflict' && m.sessionKey === 'b3', 250);
  const late = early || await B.next((m) => m.t === 'conflict' && m.sessionKey === 'b3', 3000);
  ok(!early && late && late.mode === 'latest' && !late.provisional, '"jaunākais uzvar": paziņojums tikai pēc AI atbildes', `${Date.now() - t0} ms`);
  const doc = (await httpReq(hub.port, 'GET', '/api/doctor?token=TP')).json;
  console.log(`    cli analīzes latentums (viltots claude -p, 500 ms): pēdējais ${doc.ai.lastAnalyze && doc.ai.lastAnalyze.ms} ms, vidējais ${doc.ai.avgAnalyzeMs.cli} ms; provizoriskais konflikts ${tProv} ms`);
  await A.close(); await B.close(); await D.close(); await hub.close();
  for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
  Object.assign(process.env, saved);
}

async function suiteRealWorld(tmp) {
  console.log('\n# īstās lietošanas atradumi: sveicieni un komandas nav uzdevumi, mazāk paziņojumu, inbox kind/quiet, ziņu lauki');
  const saved = { ...process.env };
  process.env.KOPA_HOME = path.join(tmp, 'kopahome-rw');
  process.env.KOPA_CLAIM_LEASE_MS = '90000';
  for (const k of ['ANTHROPIC_API_KEY', 'KOPA_API_KEY', 'KOPA_NOTICE_GAP_MS']) delete process.env[k];
  process.env.KOPA_CONFLICTS = 'ask';
  const sess = (D, key) => { const st = D.state(); return st && st.sessions.find((x) => x.key === key); };

  // ===== 1. no AI: the heuristic is the final answer =====
  process.env.KOPA_AI = 'off';
  let hub = await freshHub().start({ port: 0, data: path.join(tmp, 'data-rw1'), token: 'TR', print: false });
  let A = await connect(hub.port, 'TR', 'anna', 'mA');
  let B = await connect(hub.port, 'TR', 'janis', 'mB');
  let D = await connect(hub.port, 'TR', 'panelis', 'd', 'dashboard');
  A.send({ t: 'session.upsert', sessionKey: 'a1', status: 'idle' });
  B.send({ t: 'session.upsert', sessionKey: 'b1', status: 'idle' });
  A.send({ t: 'prompt', sessionKey: 'a1', prompt: 'Uztaisi galveno pogu sarkanu ar tumšāku hover' });
  await waitUntil(() => { const x = sess(D, 'a1'); return x && x.lastPrompt; });
  const taskA = sess(D, 'a1').task; const lastA = sess(D, 'a1').lastPrompt;

  // the exact case from the field: both type the same kopa command / greeting
  A.send({ t: 'prompt', sessionKey: 'a1', prompt: '/kopa:say @janis cau' });
  B.send({ t: 'prompt', sessionKey: 'b1', prompt: '/kopa:say @anna cau' });
  A.send({ t: 'prompt', sessionKey: 'a1', prompt: 'cau' });
  B.send({ t: 'prompt', sessionKey: 'b1', prompt: 'cau' });
  B.send({ t: 'prompt', sessionKey: 'b1', prompt: 'labi, turpini' });
  B.send({ t: 'prompt', sessionKey: 'b1', prompt: 'Uztaisi galveno pogu sarkanu ar tumšāku hover', noAnalyze: true });
  B.send({ t: 'prompt', sessionKey: 'b1', prompt: '<task-notification> <summary>Stop hook feedback</summary> Uztaisi galveno pogu sarkanu ar tumšāku hover </task-notification>' });
  B.send({ t: 'prompt', sessionKey: 'b1', prompt: '<system-reminder>Uztaisi galveno pogu sarkanu ar tumšāku hover</system-reminder>' });
  await sleep(250);
  ok(!A.has((m) => m.t === 'conflict') && !B.has((m) => m.t === 'conflict') && !D.has((m) => m.t === 'event' && m.kind === 'conflict'),
    'slash komandas, "cau", īsas atbildes, noAnalyze un <tagu> prompti: nekad nav konflikts');
  ok(!A.has((m) => m.t === 'inbox') && !B.has((m) => m.t === 'inbox'), '…un neviena sesija nesaņem paziņojumu');
  const a1 = sess(D, 'a1'); const b1 = sess(D, 'b1');
  ok(a1.task === taskA && a1.lastPrompt === lastA, 'sesijas uzdevums un pēdējais prompts paliek, kādi bija', `task "${a1.task}"`);
  ok(!b1.task && !b1.lastPrompt, 'sesijai, kas tikai sveicināja, nav ne uzdevuma, ne pēdējā prompta');
  const pe = D.msgs.filter((m) => m.t === 'event' && m.kind === 'prompt').map((m) => m.text);
  ok(pe.some((t) => t === 'cau') && !pe.some((t) => /^</.test(t)), '<task-notification>/<system-reminder> promptiem nav "prompt" notikuma; parastiem ir', `${pe.length} prompt notikumi`);

  // chat that happens to be long: questions never qualify, two shared words are not evidence
  B.send({ t: 'prompt', sessionKey: 'b1', prompt: 'Kāpēc galvenā poga ir sarkana ar tumšāku hover?' });
  B.send({ t: 'prompt', sessionKey: 'b1', prompt: 'Pastāsti man par galveno pogu projektā lūdzu' });
  await sleep(200);
  ok(!B.has((m) => m.t === 'conflict'), 'jautājums un pļāpāšana ar pāris kopīgiem vārdiem: nav konflikts');
  // real evidence 1: >= 3 shared significant words and Jaccard >= 0.5
  B.send({ t: 'prompt', sessionKey: 'b1', prompt: 'Uztaisi galveno pogu dzeltenu ar tumšāku hover' });
  const cw = await B.next((m) => m.t === 'conflict', 600);
  ok(cw && cw.withSessionKey === 'a1' && cw.mode === 'ask' && !cw.provisional, 'tas pats uzdevums (>=3 kopīgi nozīmīgi vārdi): konflikts');
  const nw = await A.next((m) => m.t === 'inbox', 600);
  ok(nw && nw.kind === 'conflict' && nw.quiet === true, 'bez AI heuristika ir galīga: vecākā sesija paziņojumu saņem uzreiz (kind: conflict, kluss)');
  B.send({ t: 'conflict.ack', conflictId: cw.id, sessionKey: 'b1', decision: 'proceed' });
  const fy = await A.next((m) => m.t === 'inbox' && /goes ahead anyway/.test(m.text), 600);
  ok(fy && fy.quiet === true && fy.kind === 'info', '"tomēr turpina" FYI: quiet:true, kind: info');

  // coalescing: a second ask-conflict for the same pair within a minute does not notify the older session again
  A.send({ t: 'claim', sessionKey: 'a1', path: 'src/Footer.tsx' });
  await sleep(6000); // past the 5 s "this prompt answers the question" window
  B.send({ t: 'prompt', sessionKey: 'b1', prompt: 'Pārtaisi src/Footer.tsx par trīs kolonnām ar saitēm' });
  const c2 = await B.next((m) => m.t === 'conflict', 800);
  ok(c2 && c2.withSessionKey === 'a1', 'jauns kopīgs fails tam pašam pārim: jaunā sesija tiek apturēta');
  await sleep(200);
  ok(!A.has((m) => m.t === 'inbox' && !m._used), 'tam pašam pārim minūtes laikā otrs konflikta paziņojums netiek sūtīts');
  B.send({ t: 'conflict.ack', conflictId: c2.id, sessionKey: 'b1', decision: 'cancel' });
  await A.next((m) => m.t === 'inbox', 400);

  // real evidence 2: a file named in the prompt that the other session is working on (named in its task)
  const C = await connect(hub.port, 'TR', 'marta', 'mC');
  C.send({ t: 'session.upsert', sessionKey: 'c1', status: 'idle' });
  A.send({ t: 'session.upsert', sessionKey: 'a2', status: 'idle' });
  A.send({ t: 'prompt', sessionKey: 'a2', prompt: 'Pievieno login.html lapai paroles lauku un pogu' });
  await sleep(80);
  C.send({ t: 'prompt', sessionKey: 'c1', prompt: 'Nomaini login.html fona krāsu uz gaišāku toni' });
  const cf = await C.next((m) => m.t === 'conflict', 600);
  ok(cf && cf.withSessionKey === 'a2', 'fails, ko otra strādājoša sesija nosauca savā uzdevumā: konflikts');

  // latest wins: the notice is kind "latest" and not quiet
  await httpReq(hub.port, 'POST', '/api/settings?token=TR', { conflictMode: 'latest' });
  A.send({ t: 'session.upsert', sessionKey: 'a3', status: 'idle' });
  C.send({ t: 'session.upsert', sessionKey: 'c2', status: 'idle' });
  A.send({ t: 'prompt', sessionKey: 'a3', prompt: 'Pārraksti cenu tabulu pricing.html ar trim plāniem' });
  await sleep(80);
  C.send({ t: 'prompt', sessionKey: 'c2', prompt: 'Pārraksti cenu tabulu pricing.html ar diviem plāniem' });
  const ln = await A.next((m) => m.t === 'inbox' && /newer instruction/.test(m.text), 800);
  ok(ln && ln.kind === 'latest' && !ln.quiet && ln.to.sessionKey === 'a3', '"jaunākais uzvar" paziņojums: kind: latest, nav quiet');

  // messages: inbox kind + structured event fields
  D.send({ t: 'message', to: { all: true }, text: 'cauu visiem' });
  const m1 = await A.next((m) => m.t === 'inbox' && m.text === 'cauu visiem', 600);
  const e1 = await D.next((m) => m.t === 'event' && m.kind === 'message' && m.body === 'cauu visiem', 600);
  ok(m1 && m1.kind === 'message' && !m1.quiet, 'ziņa no paneļa: inbox kind: message, nav quiet');
  ok(e1 && e1.via === 'panel' && e1.from === 'panelis' && e1.fromLabel === null && e1.toAll === true && e1.toUser === null && e1.toLabel === null && /→ visiem: cauu visiem/.test(e1.text),
    'ziņas notikums no paneļa: from, via: panel, toAll, body; vecais text paliek', e1 && e1.text);
  const r2 = await httpReq(hub.port, 'POST', '/api/message?token=TR', { to: 'janis', text: 'sveiks no termināļa', from: 'anna' });
  const e2 = await D.next((m) => m.t === 'event' && m.kind === 'message' && m.body === 'sveiks no termināļa', 600);
  ok(r2.status === 200 && e2 && e2.via === 'cli' && e2.from === 'anna' && e2.fromLabel === null && e2.toUser === 'janis' && e2.toLabel === null && e2.toAll === false, 'ziņas notikums no CLI: via: cli, toUser');
  const labA = sess(D, 'a1').label; const labB = sess(D, 'b1').label;
  A.send({ t: 'message', to: labB, text: 'no sesijas uz sesiju', fromSessionKey: 'a1' });
  const e3 = await D.next((m) => m.t === 'event' && m.kind === 'message' && m.body === 'no sesijas uz sesiju', 600);
  ok(e3 && e3.via === 'session' && e3.from === 'anna' && e3.fromLabel === labA && e3.toUser === 'janis' && e3.toLabel === labB && e3.toAll === false, 'ziņas notikums no sesijas: via: session, fromLabel, toLabel', e3 && `${e3.fromLabel} → ${e3.toLabel}`);
  const r4 = await httpReq(hub.port, 'POST', '/api/message?token=TR', { to: 'janis', text: 'ar sesijas vārdu', from: labA });
  const e4 = await D.next((m) => m.t === 'event' && m.kind === 'message' && m.body === 'ar sesijas vārdu', 600);
  ok(r4.status === 200 && e4 && e4.via === 'session' && e4.from === 'anna' && e4.fromLabel === labA, 'CLI ar sesijas nosaukumu kā sūtītāju: from = cilvēks, fromLabel = sesija');
  await A.close(); await B.close(); await C.close(); await D.close(); await hub.close();

  // ===== 2. with an AI: non-tasks cost no call; task:null keeps the old task =====
  const mock = await startMock((body) => {
    const u = body.messages && body.messages[0] ? String(body.messages[0].content) : '';
    const np = (/NEW PROMPT[^\n]*\n"""\n([\s\S]*?)\n"""/.exec(u) || [])[1] || '';
    if (/NAVUZDEVUMS/.test(np)) return '{"task":null,"conflict":{"with":"anna#1","reason":"it kā pārklājas","suggestion":"x"}}';
    return '{"task":"Darbs pie pogas","conflict":null}';
  });
  process.env.KOPA_AI = 'api'; process.env.ANTHROPIC_API_KEY = 'k'; process.env.ANTHROPIC_BASE_URL = `http://127.0.0.1:${mock.port}`;
  process.env.KOPA_AI_FAST_MODEL = 'mock-fast'; process.env.KOPA_AI_MERGE_MODEL = 'mock-merge';
  hub = await freshHub().start({ port: 0, data: path.join(tmp, 'data-rw2'), token: 'TR', print: false });
  A = await connect(hub.port, 'TR', 'anna', 'mA');
  B = await connect(hub.port, 'TR', 'janis', 'mB');
  D = await connect(hub.port, 'TR', 'panelis', 'd', 'dashboard');
  A.send({ t: 'session.upsert', sessionKey: 'a1', status: 'idle' });
  B.send({ t: 'session.upsert', sessionKey: 'b1', status: 'idle' });
  A.send({ t: 'prompt', sessionKey: 'a1', prompt: 'Uztaisi galveno pogu sarkanu ar tumšāku hover' });
  B.send({ t: 'prompt', sessionKey: 'b1', prompt: 'Pievieno lapas apakšā kājeni ar kontaktiem' });
  await waitUntil(() => { const x = sess(D, 'b1'); return x && x.task === 'Darbs pie pogas' && sess(D, 'a1').task; }, 3000);
  const calls0 = mock.calls.length;
  for (const pr of ['/kopa:say @anna cau', '/kopa:status', 'cau', 'jā', 'ok paldies', '<task-notification> <summary>Stop hook feedback</summary> Janis tev sūta cau </task-notification>']) B.send({ t: 'prompt', sessionKey: 'b1', prompt: pr });
  B.send({ t: 'prompt', sessionKey: 'b1', prompt: 'Šis ir garš teksts, ko klients atzīmējis kā ne-uzdevumu', noAnalyze: true });
  await sleep(350);
  ok(mock.calls.length === calls0, 'ne-uzdevumi (komandas, sveicieni, īsas atbildes, tagu bloki, noAnalyze): 0 AI izsaukumu', `${mock.calls.length - calls0} izsaukumi`);
  const lastB = sess(D, 'b1').lastPrompt;
  ok(/kājeni/.test(lastB) && sess(D, 'b1').task === 'Darbs pie pogas', 'uzdevums un pēdējais prompts paliek no īstā uzdevuma');
  B.send({ t: 'prompt', sessionKey: 'b1', prompt: 'NAVUZDEVUMS: pastāsti, kā strādā pogas hover stāvoklis šajā projektā' });
  await waitUntil(() => mock.calls.length > calls0, 2000);
  await sleep(250);
  ok(mock.calls.length === calls0 + 1 && /NEVER a conflict/.test(String(mock.calls[mock.calls.length - 1].body.system || '')), 'garš jautājums aiziet AI, un sistēmas prompts pasaka, ka ne-uzdevums NEKAD nav konflikts');
  ok(!B.has((m) => m.t === 'conflict') && !A.has((m) => m.t === 'inbox'), 'AI atbild task:null: nav konflikta, pat ja atbildē tāds ierakstīts');
  ok(sess(D, 'b1').task === 'Darbs pie pogas' && sess(D, 'b1').lastPrompt === lastB, 'task:null: iepriekšējais uzdevums un pēdējais prompts atjaunoti');
  await A.close(); await B.close(); await D.close(); await hub.close();
  await new Promise((r) => mock.srv.close(r));
  for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
  Object.assign(process.env, saved);
}

async function suiteEdge(tmp) {
  console.log('\n# robežgadījumi: daudz sesiju, 3 puses, EOL, lieli/bināri faili, vētras, restarts, lēns aģents');
  const saved = { ...process.env };
  process.env.KOPA_AI = 'off';
  process.env.KOPA_HOME = path.join(tmp, 'kopahome-edge');
  process.env.KOPA_CLAIM_LEASE_MS = '90000';
  process.env.KOPA_AGENT_GONE_MS = '200';
  process.env.KOPA_WS_HIGH_WATER = String(256 * 1024);
  const dataDir = path.join(tmp, 'data-edge');
  let hub = await freshHub().start({ port: 0, data: dataDir, token: 'TE', project: 'edge', print: false, conflictMode: 'latest', hostName: 'Anna' });
  let port = hub.port;
  let A = await connect(port, 'TE', 'anna', 'mA');
  let B = await connect(port, 'TE', 'janis', 'mB');
  let C = await connect(port, 'TE', 'marta', 'mC');
  const A2 = await connect(port, 'TE', 'anna', 'mA2'); // the same person on a second computer
  const D = await connect(port, 'TE', 'panelis', 'd0', 'dashboard');
  const state = () => D.state();
  const lab = (k) => { const s = state(); const x = s && s.sessions.find((y) => y.key === k); return x && x.label; };

  // ---- many sessions, labels, same user on two machines ----
  for (let i = 1; i <= 6; i++) A.send({ t: 'session.upsert', sessionKey: 'a' + i, status: 'idle' });
  for (let i = 7; i <= 8; i++) A2.send({ t: 'session.upsert', sessionKey: 'a' + i, status: 'idle' });
  for (let i = 1; i <= 5; i++) B.send({ t: 'session.upsert', sessionKey: 'b' + i, status: 'idle' });
  C.send({ t: 'session.upsert', sessionKey: 'c1', status: 'idle' });
  await waitUntil(() => state() && state().sessions.length === 14, 2000);
  const labels = state().sessions.map((s) => s.label);
  ok(labels.length === 14 && new Set(labels).size === 14 && lab('a6') === 'anna#6' && lab('a7') === 'anna#7' && lab('a8') === 'anna#8' && lab('b5') === 'janis#5', '14 sesijas: etiķetes unikālas; viens cilvēks uz 2 datoriem dala numerāciju', labels.filter((l) => l.startsWith('anna')).join(','));
  A.send({ t: 'session.end', sessionKey: 'a2' }); A.send({ t: 'session.end', sessionKey: 'a4' });
  await sleep(40);
  A2.send({ t: 'session.upsert', sessionKey: 'a9', status: 'idle' });
  await waitUntil(() => lab('a9'), 1000);
  ok(lab('a9') === 'anna#2' && lab('a1') === 'anna#1' && lab('a6') === 'anna#6', 'sesijām beidzoties un sākoties etiķetes paliek stabilas; brīvais numurs tiek izmantots atkārtoti', `a9=${lab('a9')}`);
  D.send({ t: 'message', to: { user: 'anna' }, text: 'abiem Annas datoriem' });
  ok(!!(await A.next((m) => m.t === 'inbox' && /abiem/.test(m.text), 800)) && !!(await A2.next((m) => m.t === 'inbox' && /abiem/.test(m.text), 800)), 'ziņa lietotājam sasniedz abus viņa datorus');

  // two sessions of ONE person asking for overlapping things (heuristic, latest mode -> notice, nobody blocked)
  A.send({ t: 'activity', sessionKey: 'a1', kind: 'tool', tool: 'Edit', file: 'src/header.css' });
  await sleep(40);
  A2.send({ t: 'prompt', sessionKey: 'a7', prompt: 'Pārtaisi header.css krāsas' });
  const selfCf = await A2.next((m) => m.t === 'conflict', 1000);
  ok(selfCf && selfCf.withSessionKey === 'a1' && selfCf.withUser === 'anna' && selfCf.mode === 'latest', 'vienas personas divas sesijas: konflikts tiek pamanīts arī starp tām', selfCf && selfCf.reason);
  await httpReq(port, 'POST', '/api/settings?token=TE', { conflictMode: 'ask' });

  // machine of the second computer disappears: only its sessions go
  await A2.close();
  await waitUntil(() => state() && !state().sessions.some((s) => ['a7', 'a8', 'a9'].includes(s.key)), 2000);
  ok(!state().sessions.some((s) => ['a7', 'a8', 'a9'].includes(s.key)) && !!lab('a1') && !!lab('a6'), 'otrs dators atvienojas: pazūd tikai tā sesijas');

  // ---- 6 dashboards all get events ----
  const dashes = [];
  for (let i = 1; i <= 6; i++) dashes.push(await connect(port, 'TE', 'skatitajs' + i, 'd' + i, 'dashboard'));
  A.send({ t: 'activity', sessionKey: 'a1', kind: 'assistant_text', text: 'sveiki visiem paneļiem' });
  const got = await Promise.all(dashes.map((d) => d.next((m) => m.t === 'event' && /visiem paneļiem/.test(m.text || ''), 1000)));
  ok(got.every(Boolean), '6 paneļi vienlaikus: visi saņem notikumu');
  for (const d of dashes) await d.close();

  // ---- 3-way concurrent edit of one file ----
  const base3 = Array.from({ length: 30 }, (_, i) => `rinda ${i + 1}`).join('\n') + '\n';
  let id = put(A, 'three.txt', base3, null, 'a1');
  const v1 = (await settled(A, id)).version;
  await B.next((m) => m.t === 'file.update' && m.path === 'three.txt'); await C.next((m) => m.t === 'file.update' && m.path === 'three.txt');
  const t3 = Date.now();
  const ia = put(A, 'three.txt', base3.replace('rinda 2\n', 'rinda 2 ANNA\n'), v1, 'a1');
  const ib = put(B, 'three.txt', base3.replace('rinda 15\n', 'rinda 15 JANIS\n'), v1, 'b1');
  const ic = put(C, 'three.txt', base3.replace('rinda 29\n', 'rinda 29 MARTA\n'), v1, 'c1');
  await Promise.all([settled(A, ia), settled(B, ib), settled(C, ic)]);
  const final3 = await waitUntil(() => {
    const last = (c) => [...c.msgs].reverse().find((m) => (m.t === 'file.update' || m.t === 'file.ack') && m.path === 'three.txt');
    const h = [last(A), last(B), last(C)].map((m) => m && m.hash);
    return h[0] && h[0] === h[1] && h[1] === h[2] && h[0];
  }, 3000);
  const finalText = unb64([...C.msgs].reverse().find((m) => m.t === 'file.update' && m.path === 'three.txt').b64);
  ok(!!final3 && /ANNA/.test(finalText) && /JANIS/.test(finalText) && /MARTA/.test(finalText), '3 cilvēki vienlaikus labo vienu failu dažādās vietās: visas 3 izmaiņas, visiem viena versija', `${Date.now() - t3} ms`);

  // ---- line endings ----
  const crlf = 'a\r\nb\r\nc\r\nd\r\ne\r\n';
  id = put(A, 'eol.txt', crlf, null);
  const e1 = (await settled(A, id)).version;
  id = put(A, 'eol.txt', crlf.replace('e\r\n', 'e WINDOWS\r\n'), e1);
  await settled(A, id);
  // janis' editor saved the whole file with LF and changed the first line, on top of the OLD version
  id = put(B, 'eol.txt', 'a MAC\nb\nc\nd\ne\n', e1);
  const eu = await settled(B, id);
  const eolText = eu && eu.b64 ? unb64(eu.b64) : '';
  ok(eu && eu.t === 'file.update' && eu.merged && eolText === 'a MAC\r\nb\r\nc\r\nd\r\ne WINDOWS\r\n', 'CRLF pret LF: apvienojas tīri, fails patur savas rindu beigas (CRLF), nevis tiek pārrakstīts', JSON.stringify(eolText));
  ok(!D.has((m) => m.t === 'event' && m.kind === 'merge_lost' && m.path === 'eol.txt'), 'rindu beigu atšķirība pati par sevi nav konflikts');
  id = put(A, 'lf.txt', 'x\ny\nz\n', null); const l1 = (await settled(A, id)).version;
  id = put(A, 'lf.txt', 'x\ny\nz A\n', l1); await settled(A, id);
  id = put(B, 'lf.txt', 'x B\ny\nz\n', l1);
  ok(unb64((await settled(B, id)).b64) === 'x B\ny\nz A\n', 'LF fails paliek LF');

  // ---- binary: last writer wins, never merged ----
  const bin1 = Buffer.from([0, 1, 2, 3, 0, 255]); const bin2 = Buffer.from([0, 9, 9, 9, 0, 1]); const bin3 = Buffer.from([0, 7, 7, 0]);
  id = put(A, 'img.png', bin1, null); const bv = (await settled(A, id)).version;
  id = put(A, 'img.png', bin2, bv); await settled(A, id);
  id = put(B, 'img.png', bin3, bv);
  const bs = await settled(B, id);
  ok(bs && bs.t === 'file.ack' && bs.hash === P.sha1(bin3), 'binārs fails ar novecojušu bāzi: pēdējais rakstītājs uzvar, bez apvienošanas');

  // ---- size limits ----
  const big = Buffer.alloc(P.MAX_FILE_BYTES - 1024, 'k');
  const tb = Date.now();
  id = put(A, 'big.bin.txt', big, null);
  const bigAck = await settled(A, id, 8000);
  const bigUpd = await B.next((m) => m.t === 'file.update' && m.path === 'big.bin.txt', 8000);
  ok(bigAck && bigAck.t === 'file.ack' && bigUpd && bigUpd.hash === P.sha1(big), `${(big.length / 1048576).toFixed(1)} MB fails iziet cauri`, `${Date.now() - tb} ms`);
  id = put(A, 'toobig.txt', Buffer.alloc(P.MAX_FILE_BYTES + 10, 'k'), null);
  const tooBig = await settled(A, id, 8000);
  ok(tooBig && tooBig.t === 'error' && /par lielu/.test(tooBig.message), 'fails virs limita: skaidra kļūda, hub turpina strādāt');

  // ---- delete vs edit ----
  id = put(A, 'gone.txt', 'v1\n', null); const g1 = (await settled(A, id)).version;
  id = put(B, 'gone.txt', 'v2 no Jāņa\n', g1); await settled(B, id);
  A.send({ t: 'file.del', path: 'gone.txt', baseVersion: g1, reqId: 'del1' });
  const restored = await A.next((m) => m.reqId === 'del1', 1500);
  ok(restored && restored.t === 'file.update' && restored.restored && unb64(restored.b64) === 'v2 no Jāņa\n', 'dzēšana pret labojumu: labojums uzvar, dzēsējam fails tiek atjaunots');
  A.send({ t: 'file.del', path: 'gone.txt', baseVersion: restored.version, reqId: 'del2' });
  const delAck = await A.next((m) => m.reqId === 'del2', 1500);
  id = put(B, 'gone.txt', 'v3 pēc dzēšanas\n', restored.version);
  const reborn = await settled(B, id);
  ok(delAck && delAck.deleted && reborn && reborn.t === 'file.ack' && reborn.version > delAck.version, 'labojums pēc dzēšanas: fails atdzimst ar jaunāku versiju');

  // ---- storm: "rename" of a folder with 500 files = 500 deletes + 500 creates ----
  const N = 500;
  // counted with plain listeners: 1,000 waiters on the test client would measure the test, not the hub
  const cnt = { ackA: 0, updB: 0, delB: 0 };
  const onA = (d) => { if (d.toString().startsWith('{"t":"file.ack"')) cnt.ackA++; };
  const onB = (d) => { const x = d.toString(); if (x.startsWith('{"t":"file.update"')) cnt.updB++; else if (x.startsWith('{"t":"file.deleted"')) cnt.delB++; };
  A.ws.on('message', onA); B.ws.on('message', onB);
  let ts = Date.now();
  for (let i = 0; i < N; i++) put(A, `old/f${i}.txt`, `saturs ${i}\n`, null);
  await waitUntil(() => cnt.ackA === N && cnt.updB === N, 15000, 2);
  const createMs = Date.now() - ts;
  const evBefore = D.msgs.filter((m) => m.t === 'event' && m.kind === 'file_sync').length;
  ts = Date.now();
  for (let i = 0; i < N; i++) {
    A.send({ t: 'file.del', path: `old/f${i}.txt`, baseVersion: 1, reqId: `sd${i}` });
    put(A, `new/f${i}.txt`, `saturs ${i}\n`, null);
  }
  await waitUntil(() => cnt.ackA === 3 * N && cnt.updB === 2 * N && cnt.delB === N, 20000, 2);
  const stormMs = Date.now() - ts;
  A.ws.off('message', onA); B.ws.off('message', onB);
  await sleep(2300); // the burst summary event is emitted when the burst is over
  const stormEvents = D.msgs.filter((m) => m.t === 'event' && m.kind === 'file_sync').slice(evBefore);
  const summary = stormEvents.filter((e) => e.count);
  ok(cnt.ackA === 3 * N && cnt.updB === 2 * N && cnt.delB === N && B.msgs.filter((m) => m.t === 'file.deleted' && m.path.startsWith('old/')).length === N, `mapes pārsaukšana (${N} dzēšanas + ${N} jauni faili): viss apstiprināts un atnāk otram`, `${N} jauni faili ${createMs} ms; pārsaukšana ${stormMs} ms`);
  ok(stormEvents.length <= 40 && summary.length >= 1 && summary.reduce((n, e) => n + e.count, 0) + (stormEvents.length - summary.length) >= N, 'vētras laikā panelis saņem dažus notikumus + kopsavilkumu ar skaitu, nevis 1000 rindas', `${stormEvents.length} notikumi, kopsavilkumā ${summary.reduce((n, e) => n + e.count, 0)} faili`);

  // ---- slow agent: backpressure, superseded versions, nothing lost ----
  C.ws._socket.pause(); // marta's link stalls
  const chunk = 'x'.repeat(120 * 1024);
  let hv = null; const hot = [];
  id = put(A, 'hot.txt', `0\n${chunk}`, null); hv = (await settled(A, id)).version;
  for (let i = 1; i <= 40; i++) { id = put(A, 'hot.txt', `${i}\n${chunk}`, hv); hv = (await settled(A, id)).version; hot.push(id); }
  id = put(A, 'cold.txt', 'tikai viena versija\n', null); await settled(A, id);
  let doc = (await httpReq(port, 'GET', '/api/doctor?token=TE')).json;
  const cView = doc.agents.find((a) => a.machine === 'mC');
  ok(doc.network.superseded > 0 && cView && (cView.queuedFiles > 0 || cView.bufferedBytes > 0), 'lēnam aģentam: novecojušas versijas tiek aizstātas rindā, nevis krājas atmiņā', `aizstātas ${doc.network.superseded}, rindā ${cView && cView.queuedFiles}, buferī ${cView && Math.round(cView.bufferedBytes / 1024)} KB`);
  const bHot = B.msgs.filter((m) => m.t === 'file.update' && m.path === 'hot.txt').length;
  C.ws._socket.resume();
  const cFinal = await waitUntil(() => [...C.msgs].reverse().find((m) => m.t === 'file.update' && m.path === 'hot.txt' && m.version === hv), 8000);
  const cHot = C.msgs.filter((m) => m.t === 'file.update' && m.path === 'hot.txt').length;
  const cCold = await waitUntil(() => C.msgs.find((m) => m.t === 'file.update' && m.path === 'cold.txt'), 4000);
  ok(!!cFinal && unb64(cFinal.b64).startsWith('40\n') && !!cCold && cHot < bHot, 'kad saite atkopjas, lēnais aģents saņem JAUNĀKO versiju un pārējos failus; ātrais saņēma visas', `ātrais ${bHot} atjauninājumi, lēnais ${cHot}`);

  // ---- /api/doctor ----
  doc = (await httpReq(port, 'GET', '/api/doctor?token=TE')).json;
  ok((await httpReq(port, 'GET', '/api/doctor')).status === 401, '/api/doctor bez tokena -> 401');
  ok(doc.ok && doc.version === P.VERSION && doc.uptimeMs > 0 && doc.ai.mode === 'off' && doc.counts.files > 500 && doc.counts.sessions >= 10 && doc.settings.conflictMode === 'ask' && doc.settings.hostName === 'Anna'
    && doc.agents.length === 3 && doc.agents.every((a) => typeof a.pingMs === 'number') && doc.dashboards.length === 1 && Array.isArray(doc.warnings) && doc.merges.clean >= 3 && doc.memory.rssMb > 0,
  '/api/doctor: versija, AI, skaitītāji, aģenti ar ping ms, brīdinājumi', `ping ${doc.agents.map((a) => a.pingMs).join('/')} ms, faili ${doc.counts.files}, rss ${doc.memory.rssMb} MB`);
  const viaTunnel = (await httpReq(port, 'GET', '/api/doctor?token=TE', null, { 'x-forwarded-proto': 'https', 'x-forwarded-host': 'abc-def.trycloudflare.com' })).json;
  ok(viaTunnel.publicBase.seenNow === 'https://abc-def.trycloudflare.com' && viaTunnel.publicBase.lastTunnel && viaTunnel.publicBase.lastTunnel.base === 'https://abc-def.trycloudflare.com', 'doctor.publicBase: adrese, pa kuru hub pēdējoreiz sasniegts caur tuneli');

  // ---- rate limits (only for requests that arrive through a proxy / tunnel) ----
  const far = { 'x-forwarded-for': '203.0.113.9' };
  const codes = await Promise.all(Array.from({ length: 330 }, () => httpReq(port, 'GET', '/api/settings?token=TE', null, far).then((r) => r.status)));
  const limited = codes.filter((c) => c === 429).length;
  ok(limited >= 20 && codes.filter((c) => c === 200).length >= 290, 'pieprasījumu limits caur tuneli: virs ~300/10 s -> 429', `${limited} noraidīti no 330`);
  ok((await httpReq(port, 'GET', '/api/settings?token=TE')).status === 200 && (await httpReq(port, 'GET', '/api/settings?token=TE', null, { 'x-forwarded-for': '203.0.113.10' })).status === 200, 'lokālie izsaukumi un citas adreses netiek ierobežotas');
  const guess = { 'x-forwarded-for': '203.0.113.77' };
  const badCodes = [];
  for (let i = 0; i < 34; i++) badCodes.push((await httpReq(port, 'GET', `/api/state?token=minejums${i}`, null, guess)).status);
  ok(badCodes.slice(0, 30).every((c) => c === 401) && badCodes.slice(30).every((c) => c === 429) && (await httpReq(port, 'GET', '/api/state?token=TE', null, guess)).status === 429, 'tokena minēšana: pēc 30 kļūdainiem mēģinājumiem adrese tiek bloķēta uz minūti');

  // ---- hub dies without a clean shutdown: everything that was acked must be there ----
  const crashIds = [];
  for (let i = 0; i < 40; i++) crashIds.push(put(A, `crash/f${i}.txt`, `akcepts ${i}\n`, null));
  const crashAcks = await Promise.all(crashIds.map((x) => settled(A, x, 8000)));
  id = put(A, 'crash/f0.txt', 'akcepts 0 v2\n', crashAcks[0].version); const c0 = await settled(A, id);
  id = put(A, 'crash/f1.txt', 'x', crashAcks[1].version); await settled(A, id);
  A.send({ t: 'file.del', path: 'crash/f1.txt', baseVersion: crashAcks[1].version + 1, reqId: 'cdel' });
  await A.next((m) => m.reqId === 'cdel', 2000);
  const crashDir = path.join(tmp, 'data-edge-crash');
  copyDir(dataDir, crashDir); // = the disk at the moment of a power cut (no flush, no close)
  const hub2 = await freshHub().start({ port: 0, data: crashDir, print: false });
  const A3 = await connect(hub2.port, 'TE', 'anna', 'mA');
  const man = new Map(A3.welcome.manifest.map((m) => [m.path, m]));
  const allThere = crashAcks.every((a, i) => i < 2 || (man.get(`crash/f${i}.txt`) && man.get(`crash/f${i}.txt`).version === a.version && man.get(`crash/f${i}.txt`).hash === a.hash));
  ok(allThere && man.get('crash/f0.txt') && man.get('crash/f0.txt').version === c0.version && man.get('crash/f0.txt').hash === P.sha1(Buffer.from('akcepts 0 v2\n')), 'hub nokrīt bez izslēgšanas: viss apstiprinātais ir diskā ar tām pašām versijām', `${man.size} faili manifestā`);
  ok(!man.has('crash/f1.txt') && A3.welcome.deleted.some((d) => d.path === 'crash/f1.txt' && d.version === crashAcks[1].version + 2) && A3.welcome.settings.conflictMode === 'ask', 'arī dzēšana un konfliktu režīms pārdzīvo kritienu');
  id = put(A3, 'crash/f0.txt', 'akcepts 0 v3\n', c0.version);
  const after = await settled(A3, id);
  ok(after && after.t === 'file.ack' && after.version === c0.version + 1, 'pēc kritiena versijas turpinās bez dublikātiem: nākamais labojums ir parasts v+1, nevis apvienošana');
  await A3.close(); await hub2.close();

  // ---- clean restart: merge bases survive, so an agent that was a few versions behind still merges cleanly ----
  id = put(A, 'base.txt', 'viens\ndivi\ntrīs\nčetri\n', null); const b1 = (await settled(A, id)).version;
  id = put(A, 'base.txt', 'viens\ndivi\ntrīs\nčetri A\n', b1); await settled(A, id);
  await A.close(); await B.close(); await C.close(); await D.close();
  await hub.close();
  hub = await freshHub().start({ port: 0, data: dataDir, print: false });
  port = hub.port;
  B = await connect(port, 'TE', 'janis', 'mB');
  ok(hub.token === 'TE' && B.welcome.settings.conflictMode === 'ask' && (await httpReq(port, 'GET', '/api/invite?token=TE')).json.host === 'Anna', 'pēc restarta: tokens, konfliktu režīms un hostName saglabāti');
  id = put(B, 'base.txt', 'viens B\ndivi\ntrīs\nčetri\n', b1); // janis was offline and still has version 1
  const mb = await settled(B, id);
  ok(mb && mb.t === 'file.update' && mb.merged && unb64(mb.b64) === 'viens B\ndivi\ntrīs\nčetri A\n', 'pēc restarta aģents ar vecāku versiju apvienojas tīri (bāze saglabāta diskā)');
  await B.close(); await hub.close();
  for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
  Object.assign(process.env, saved);
}

async function suiteAiLoad(tmp) {
  console.log('\n# AI slodze: daudz sesiju un promptu vētra');
  const saved = { ...process.env };
  let delay = 30;
  const calls = [];
  const srv = http.createServer((req, res) => {
    let s = ''; req.on('data', (c) => (s += c)); req.on('end', () => {
      const body = JSON.parse(s);
      calls.push({ at: Date.now(), user: body.messages[0].content });
      setTimeout(() => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ content: [{ type: 'text', text: '{"task":"Slodzes tests","conflict":null}' }] }));
      }, delay);
    });
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  process.env.KOPA_AI = 'api'; process.env.KOPA_API_KEY = 'k-load';
  process.env.KOPA_HOME = path.join(tmp, 'kopahome-load');
  process.env.ANTHROPIC_BASE_URL = `http://127.0.0.1:${srv.address().port}`;
  process.env.KOPA_AI_FAST_MODEL = 'mock-fast';
  const hub = await freshHub().start({ port: 0, data: path.join(tmp, 'data-load'), token: 'TL', print: false });
  const A = await connect(hub.port, 'TL', 'anna', 'mA');
  const B = await connect(hub.port, 'TL', 'janis', 'mB');
  // 13 other sessions; only one of them (the OLDEST) works on the file the prompt names
  B.send({ t: 'session.upsert', sessionKey: 'old', status: 'idle' });
  B.send({ t: 'activity', sessionKey: 'old', kind: 'tool', tool: 'Edit', file: 'src/special/Invoice.tsx' });
  B.send({ t: 'prompt', sessionKey: 'old', prompt: 'Rēķina veidne ar PVN' });
  await sleep(30);
  for (let i = 1; i <= 12; i++) {
    B.send({ t: 'session.upsert', sessionKey: 'n' + i, status: 'working' });
    B.send({ t: 'activity', sessionKey: 'n' + i, kind: 'tool', tool: 'Edit', file: `src/other/file${i}.ts` });
    B.send({ t: 'prompt', sessionKey: 'n' + i, prompt: `Uzdevums numur ${i} par kaut ko pavisam citu ${'abc'.repeat(i)}` });
  }
  await waitUntil(() => calls.length >= 13, 3000);
  calls.length = 0;
  A.send({ t: 'prompt', sessionKey: 'a1', prompt: 'Salabo Invoice.tsx summu aprēķinu' });
  await waitUntil(() => calls.length >= 1, 2000);
  const lines = (calls[0] ? calls[0].user : '').split('\n').filter((l) => l.startsWith('- janis#'));
  ok(lines.length === 8 && lines[0].includes('Invoice.tsx'), '13 citas sesijas: AI redz 8 būtiskākās, un pirmā ir tā, kas strādā ar pieminēto failu', `${lines.length} rindas; pirmā: ${lines[0] && lines[0].slice(0, 40)}`);

  // burst: 80 prompts from 40 sessions within a moment, while files keep syncing
  delay = 400; calls.length = 0;
  const t0 = Date.now();
  for (let r = 0; r < 2; r++) for (let i = 1; i <= 40; i++) A.send({ t: 'prompt', sessionKey: 's' + i, prompt: `Vētras prompts ${r} sesijai ${i}` });
  const lat = [];
  for (let i = 0; i < 30; i++) {
    const t = process.hrtime.bigint();
    const id = put(A, `burst/f${i}.txt`, `x${i}\n`, null);
    await settled(A, id);
    lat.push(Number(process.hrtime.bigint() - t) / 1e6);
  }
  const doc = (await httpReq(hub.port, 'GET', '/api/doctor?token=TL')).json;
  ok(pct(lat, 0.95) < 30, 'promptu vētras laikā failu sinhronizācija nekavējas', `put→ack p50 ${pct(lat, 0.5).toFixed(2)} ms, p95 ${pct(lat, 0.95).toFixed(2)} ms`);
  ok(doc.ai.queued <= 20 && doc.ai.running <= 4 && doc.ai.dropped >= 40, 'AI rinda ir ierobežota: ≤4 vienlaikus, ≤20 gaida, vecākie saņem heuristiku', `rindā ${doc.ai.queued}, darbojas ${doc.ai.running}, atmesti ${doc.ai.dropped}`);
  await waitUntil(() => { const s = B.state(); return s && s.sessions.filter((x) => /^s\d+$/.test(x.key) && x.task).length === 40; }, 6000);
  const tasked = B.state().sessions.filter((x) => /^s\d+$/.test(x.key) && x.task).length;
  ok(tasked === 40 && calls.length <= 45, 'visas 40 sesijas tomēr dabū uzdevuma nosaukumu, AI izsaukumu skaits paliek ierobežots', `${calls.length} AI izsaukumi 80 promptiem, ${Date.now() - t0} ms`);
  await A.close(); await B.close(); await hub.close(); srv.close();
  for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
  Object.assign(process.env, saved);
}


// ---------- regressions for the findings of the scale / chaos / session simulations ----------
// A mock Anthropic API whose merge model takes `delayMs` and merges like a careful human: the file as it
// is on the hub (THEIRS) with, on every line starting "HOT:", the union of the words of both sides.
function startSimMock(opts = {}) {
  const st = { merges: 0, analyses: 0, delayMs: opts.delayMs || 40, crlfBlind: true };
  const cut = (u, tag) => { const m = new RegExp(`<<<${tag}>>>\\n([\\s\\S]*?)\\n<<<END ${tag}>>>`).exec(u); return m ? m[1] : ''; };
  const srv = http.createServer((req, res) => {
    let s = ''; req.on('data', (c) => (s += c)); req.on('end', () => {
      let body = {}; try { body = JSON.parse(s); } catch (_) {}
      const user = body.messages && body.messages[0] ? body.messages[0].content : '';
      let text;
      if (body.model === 'sim-merge') {
        st.merges++;
        const ours = cut(user, 'OURS').split('\n'); const theirs = cut(user, 'THEIRS').split('\n');
        const hot = (ls) => ls.filter((l) => l.startsWith('HOT:')).flatMap((l) => l.slice(4).trim().split(/\s+/)).filter(Boolean);
        const all = [...new Set([...hot(theirs), ...hot(ours)])];
        text = theirs.map((l) => (l.startsWith('HOT:') ? `HOT: ${all.join(' ')}` : l)).join('\n'); // LF only, like a model
      } else { st.analyses++; text = '{"task":"Darbs","conflict":null}'; }
      setTimeout(() => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ id: 'msg', type: 'message', role: 'assistant', content: [{ type: 'text', text }], stop_reason: 'end_turn' }));
      }, body.model === 'sim-merge' ? st.delayMs : 5);
    });
  });
  return new Promise((r) => srv.listen(0, '127.0.0.1', () => r(Object.assign(st, { srv, port: srv.address().port }))));
}

async function suiteSimFindings(tmp) {
  console.log('\n# simulāciju atradumi: pāra miers abos virzienos, bezsaistes pastkaste, CRLF pēc AI, liekie AI merge, AI merge nebloķē');
  const saved = { ...process.env };
  const hubState = async (port, tok) => (await httpReq(port, 'GET', `/api/doctor?token=${tok}`)).json;
  const content = async (c, p) => { const id = 'g' + (++rqSeq); c.send({ t: 'file.get', paths: [p], reqId: id }); const d = await c.next((m) => m.t === 'file.data' && m.reqId === id); return d && d.files[0] && d.files[0].b64 != null ? unb64(d.files[0].b64) : null; };
  const verOf = async (c, p) => { const id = 'g' + (++rqSeq); c.send({ t: 'file.get', paths: [p], reqId: id }); const d = await c.next((m) => m.t === 'file.data' && m.reqId === id); return d.files[0].version; };

  // ===== 1. symmetric pair cooldown (heuristic conflicts, no AI) =====
  process.env.KOPA_AI = 'off'; process.env.KOPA_CONFLICTS = 'ask'; process.env.KOPA_CLAIM_LEASE_MS = '90000';
  let hub = await freshHub().start({ port: 0, data: path.join(tmp, 'data-sim1'), token: 'TS', print: false });
  let A = await connect(hub.port, 'TS', 'anna', 'mA');
  let B = await connect(hub.port, 'TS', 'janis', 'mB');
  A.send({ t: 'session.upsert', sessionKey: 'a1', status: 'idle' });
  B.send({ t: 'session.upsert', sessionKey: 'b1', status: 'idle' });
  A.send({ t: 'prompt', sessionKey: 'a1', prompt: 'Uztaisi pogu src/Button.tsx sarkanu' });
  A.send({ t: 'claim', sessionKey: 'a1', path: 'src/Button.tsx' });
  await sleep(40);
  B.send({ t: 'prompt', sessionKey: 'b1', prompt: 'Pogai Button.tsx jābūt dzeltenai' });
  const cf1 = await B.next((m) => m.t === 'conflict', 1000);
  ok(cf1 && cf1.mode === 'ask' && cf1.withSessionKey === 'a1', 'jaunākā sesija tiek pajautāta');
  // while the question is open the OLDER session keeps working on its own task: it must not be asked back
  A.send({ t: 'prompt', sessionKey: 'a1', prompt: 'Pievieno Button.tsx arī hover stāvokli' });
  ok(!(await A.next((m) => m.t === 'conflict', 250)), 'kamēr jautājums atvērts, vecākā sesija netiek apturēta pretējā virzienā');
  B.send({ t: 'conflict.ack', conflictId: cf1.conflictId || cf1.id, sessionKey: 'b1', decision: 'proceed' });
  B.send({ t: 'claim', sessionKey: 'b1', path: 'src/Button.tsx' });
  await sleep(60);
  A.send({ t: 'prompt', sessionKey: 'a1', prompt: 'Pabeidz to pašu darbu Button.tsx, pieliec fokusa gredzenu' });
  ok(!(await A.next((m) => m.t === 'conflict', 300)), 'pēc "turpini" vecākā sesija par to pašu darbu netiek apturēta (pāra miers abos virzienos)');
  // ... but a different file the other one is on is a new overlap
  B.send({ t: 'claim', sessionKey: 'b1', path: 'src/pages/Login.tsx' });
  await sleep(40);
  A.send({ t: 'prompt', sessionKey: 'a1', prompt: 'Pārtaisi Login.tsx formu ar e-pasta kodu' });
  const cf2 = await A.next((m) => m.t === 'conflict', 1000);
  ok(cf2 && cf2.withSessionKey === 'b1', 'cits fails, pie kura strādā otrs -> jauns konflikts tomēr tiek pacelts');
  // switching the mode takes an open question back at the agent that holds it
  const D = await connect(hub.port, 'TS', 'panelis', 'd', 'dashboard');
  D.send({ t: 'settings', conflictMode: 'off' });
  const cc = await A.next((m) => m.t === 'conflict.cancel', 1000);
  ok(cc && cc.conflictId === (cf2.conflictId || cf2.id), 'režīma maiņa uz off atsauc vēl atvērto jautājumu (conflict.cancel)');
  // latest mode: after the "latest wins" notice the older session is not notified back for the same work
  D.send({ t: 'settings', conflictMode: 'latest' });
  A.send({ t: 'session.upsert', sessionKey: 'a2', status: 'idle' });
  B.send({ t: 'session.upsert', sessionKey: 'b2', status: 'idle' });
  B.send({ t: 'prompt', sessionKey: 'b2', prompt: 'Sakārto src/Nav.tsx izvēlni' });
  B.send({ t: 'claim', sessionKey: 'b2', path: 'src/Nav.tsx' });
  await sleep(40);
  A.send({ t: 'prompt', sessionKey: 'a2', prompt: 'Nav.tsx izvēlnei jābūt kreisajā pusē' });
  const cfL = await A.next((m) => m.t === 'conflict' && m.sessionKey === 'a2', 1000);
  ok(cfL && cfL.mode === 'latest', 'latest: jaunākā sesija saņem "tu uzvari"');
  A.send({ t: 'claim', sessionKey: 'a2', path: 'src/Nav.tsx' });
  await sleep(40);
  B.send({ t: 'prompt', sessionKey: 'b2', prompt: 'Turpini Nav.tsx izvēlni, pieliec ikonas' });
  ok(!(await B.next((m) => m.t === 'conflict' && m.sessionKey === 'b2', 300)), 'latest: pēc paziņojuma pretējā virzienā par to pašu darbu vairs neziņo');
  await A.close(); await B.close(); await D.close(); await hub.close();

  // ===== 2. inbox for a user whose agent is not connected =====
  const dataInbox = path.join(tmp, 'data-sim2');
  hub = await freshHub().start({ port: 0, data: dataInbox, token: 'TS', print: false });
  A = await connect(hub.port, 'TS', 'anna', 'mA');
  let r = await httpReq(hub.port, 'POST', '/api/message?token=TS', { to: 'janis', text: 'sveiks, kad atgriezīsies', from: 'anna' });
  ok(r.json && r.json.delivered === 0 && r.json.queued === 1, 'ziņa lietotājam bez pieslēgta aģenta: {delivered:0, queued:1}', JSON.stringify(r.json && { d: r.json.delivered, q: r.json.queued }));
  B = await connect(hub.port, 'TS', 'janis', 'mB');
  const q1 = await B.next((m) => m.t === 'inbox' && /kad atgriezīsies/.test(m.text), 1000);
  ok(q1 && q1.from === 'anna' && q1.to.user === 'janis' && q1.queued === true, 'tiek piegādāta, tiklīdz lietotāja aģents pieslēdzas');
  B.send({ t: 'session.upsert', sessionKey: 'b1', status: 'idle' });
  await sleep(40);
  await B.close();
  await sleep(40);
  // the session still exists on the hub (60 s grace), its computer is offline: a note for that session waits too
  A.send({ t: 'message', to: 'janis#1', text: 'tikai sesijai b1', reqId: 'mq1' });
  const mok = await A.next((m) => m.t === 'message.ok' && m.reqId === 'mq1');
  ok(mok && mok.delivered === 0 && mok.queued === 1, 'ziņa sesijai, kuras dators uz brīdi atvienojies, gaida rindā (WS message.ok ar queued)');
  r = await httpReq(hub.port, 'POST', '/api/message?token=TS', { to: 'all', text: 'visiem: pusdienas', from: 'anna' });
  ok(r.json.delivered === 1 && r.json.queued === 1, 'ziņa visiem: pieslēgtie saņem uzreiz, zināmie bezsaistē vēlāk');
  for (let i = 0; i < 55; i++) await httpReq(hub.port, 'POST', '/api/message?token=TS', { to: 'janis', text: `n${i}`, from: 'anna' });
  await A.close(); await hub.close();
  hub = await freshHub().start({ port: 0, data: dataInbox, token: 'TS', print: false }); // the queue survives a hub restart
  B = await connect(hub.port, 'TS', 'janis', 'mB');
  await sleep(150);
  const got = B.msgs.filter((m) => m.t === 'inbox');
  ok(got.length === 50 && got[got.length - 1].text === 'n54' && !got.some((m) => m.text === 'tikai sesijai b1'), 'rinda pārdzīvo hub restartu, ne vairāk par 50 uz lietotāju (vecākās izkrīt)', `${got.length} ziņas`);
  await B.close();
  B = await connect(hub.port, 'TS', 'janis', 'mB');
  await sleep(100);
  ok(!B.msgs.some((m) => m.t === 'inbox'), 'piegādātās ziņas netiek sūtītas otrreiz');
  await B.close(); await hub.close();

  // ===== 3–5. merges with a (slow) AI =====
  const mock = await startSimMock({ delayMs: 40 });
  process.env.KOPA_AI = 'api'; process.env.KOPA_API_KEY = 'k-sim'; process.env.ANTHROPIC_BASE_URL = `http://127.0.0.1:${mock.port}`;
  process.env.KOPA_AI_FAST_MODEL = 'sim-fast'; process.env.KOPA_AI_MERGE_MODEL = 'sim-merge';
  hub = await freshHub().start({ port: 0, data: path.join(tmp, 'data-sim3'), token: 'TS', print: false });
  A = await connect(hub.port, 'TS', 'anna', 'mA');
  B = await connect(hub.port, 'TS', 'janis', 'mB');
  const C = await connect(hub.port, 'TS', 'marta', 'mC');
  const seed = async (p, text) => { const a = await settled(A, put(A, p, text, null)); return a.version; };

  // 3. CRLF file, same-line conflict → AI merge → still CRLF (the model answers LF)
  const crlf = 'one\r\nHOT: x\r\ntwo\r\n';
  let v = await seed('eol/crlf.txt', crlf);
  await settled(A, put(A, 'eol/crlf.txt', crlf.replace('HOT: x', 'HOT: x a1'), v));
  const m0 = mock.merges;
  const rb = await settled(B, put(B, 'eol/crlf.txt', crlf.replace('HOT: x', 'HOT: x b1'), v));
  const afterAi = unb64(rb.b64 || '');
  ok(mock.merges === m0 + 1 && /a1/.test(afterAi) && /b1/.test(afterAi) && !/[^\r]\n/.test(afterAi) && (afterAi.match(/\r\n/g) || []).length === 3, 'CRLF fails, vienas rindas konflikts caur AI: rezultāts joprojām CRLF', JSON.stringify(afterAi));

  // 4a. two quick saves from one computer before the first ack: the second is the next state of the first
  const body = (extra = {}) => ['// top', 'const a = 1;', 'const b = 2;', 'const c = 3;', 'const d = 4;', '// end'].map((l, i) => (extra[i] !== undefined ? extra[i] : l)).join('\n') + '\n';
  v = await seed('ff/nested.js', body());
  const m4 = mock.merges;
  const p1 = body({ 1: 'const a = 1;\nconst n1 = 1;' });
  const p2 = body({ 1: 'const a = 1;\nconst n2 = 2;\nconst n1 = 1;' }); // inserted right above its own earlier line
  const i1 = put(A, 'ff/nested.js', p1, v); const i2 = put(A, 'ff/nested.js', p2, v);
  await settled(A, i1); await settled(A, i2);
  ok((await content(B, 'ff/nested.js')) === p2 && mock.merges === m4, 'divi ātri saglabājumi no viena datora (tā pati bāze): otrais ir pirmā turpinājums, bez AI');
  // ... also when someone else's change landed in between
  v = await seed('ff/between.js', body());
  const a1 = put(A, 'ff/between.js', body({ 1: 'const a = 1;\nconst n1 = 1;' }), v);
  const b1 = put(B, 'ff/between.js', body({ 4: 'const d = 44;' }), v);
  const a2 = put(A, 'ff/between.js', body({ 1: 'const a = 1;\nconst n2 = 2;\nconst n1 = 1;' }), v);
  await settled(A, a1); await settled(B, b1); await settled(A, a2);
  let txt = await content(C, 'ff/between.js');
  ok(/n1 = 1/.test(txt) && /n2 = 2/.test(txt) && /d = 44/.test(txt) && mock.merges === m4, 'tas pats ar cita cilvēka izmaiņu pa vidu: viss saglabāts, AI nav vajadzīgs');
  // ... a quick undo is not resurrected, a quick re-edit of the same line does not conflict with itself
  v = await seed('ff/undo.js', body());
  const u1 = put(A, 'ff/undo.js', body({ 2: 'const b = 2;\nconst tmp = 0;' }), v); const u2 = put(A, 'ff/undo.js', body(), v);
  await settled(A, u1); await settled(A, u2);
  ok((await content(B, 'ff/undo.js')) === body(), 'ātra atcelšana (pielika rindu, uzreiz noņēma) netiek "atdzīvināta"');
  v = await seed('ff/reedit.js', body());
  const e1 = put(A, 'ff/reedit.js', body({ 2: 'const b = 20;' }), v); const e2 = put(A, 'ff/reedit.js', body({ 2: 'const b = 200;' }), v);
  await settled(A, e1); await settled(A, e2);
  ok((await content(B, 'ff/reedit.js')) === body({ 2: 'const b = 200;' }) && mock.merges === m4, 'tās pašas rindas atkārtota labošana no viena datora nekonfliktē pati ar sevi');

  // 4b. second pass: adjacent lines, unrelated insertions at one spot; related insertions still go to the AI
  v = await seed('sp/adjacent.js', body());
  await settled(A, put(A, 'sp/adjacent.js', body({ 2: 'const b = 22;' }), v));
  await settled(B, put(B, 'sp/adjacent.js', body({ 3: 'const c = 33;' }), v));
  ok((await content(C, 'sp/adjacent.js')) === body({ 2: 'const b = 22;', 3: 'const c = 33;' }) && mock.merges === m4, 'blakus rindas no diviem cilvēkiem: abas izmaiņas, bez AI');
  v = await seed('sp/insert.js', body());
  await settled(A, put(A, 'sp/insert.js', body({ 0: "// top\nimport red from './red';" }), v));
  await settled(B, put(B, 'sp/insert.js', body({ 0: '// top\nfunction helper() {\n  return 1;\n}' }), v));
  txt = await content(C, 'sp/insert.js');
  ok(/import red/.test(txt) && /function helper\(\) \{\n {2}return 1;\n\}/.test(txt) && mock.merges === m4, 'divas nesaistītas iespraudes vienā vietā: abas paliek, bez AI');
  v = await seed('sp/related.css', '.btn {\n  padding: 4px;\n}\nHOT: x\n');
  await settled(A, put(A, 'sp/related.css', '.btn {\n  padding: 4px;\n  color: red;\n}\nHOT: x\n', v));
  await settled(B, put(B, 'sp/related.css', '.btn {\n  padding: 4px;\n  color: yellow;\n}\nHOT: x\n', v));
  ok(mock.merges === m4 + 1, 'divas vienas lietas versijas vienā vietā (color: red / color: yellow) joprojām iet uz AI', `AI merge izsaukumi ${mock.merges - m4}`);

  // 4c. the merge base is still there after many versions in a short time
  const long = (l1, l50) => Array.from({ length: 60 }, (_, i) => (i === 0 ? l1 : i === 49 ? l50 : `line ${i}`)).join('\n') + '\n';
  v = await seed('hist/hot.txt', long('first', 'v0'));
  const baseV = v; const m5 = mock.merges;
  for (let i = 1; i <= 45; i++) { const a = await settled(A, put(A, 'hist/hot.txt', long('first', `v${i}`), v)); v = a.version; }
  const rs = await settled(B, put(B, 'hist/hot.txt', long('FIRST by janis', 'v0'), baseV));
  ok(rs && unb64(rs.b64 || '') === long('FIRST by janis', 'v45') && mock.merges === m5, 'bāzes versija pieejama arī pēc 45 versijām īsā laikā: tīra apvienošana, nevis AI');

  // 5. a slow AI merge does not hold up anything else
  mock.delayMs = 500;
  const hot = (toks, tail = 'tail') => `head\nHOT: ${toks}\nmid\n${tail}\n`;
  v = await seed('slow/hot.txt', hot('x'));
  const vq = await seed('slow/other.txt', 'q\n');
  await settled(A, put(A, 'slow/hot.txt', hot('x a1'), v));
  const m6 = mock.merges;
  const tStart = Date.now();
  const bIds = [put(B, 'slow/hot.txt', hot('x b1'), v)]; // conflicts with a1 → AI merge, 500 ms
  await sleep(30);
  let t0 = Date.now();
  const qa = await settled(A, put(A, 'slow/other.txt', 'q2\n', vq));
  const otherMs = Date.now() - t0;
  const vNow = await verOf(C, 'slow/hot.txt');
  t0 = Date.now();
  const ca = await settled(C, put(C, 'slow/hot.txt', hot('x a1', 'tail by marta'), vNow)); // clean: based on what is on the hub
  const cleanMs = Date.now() - t0;
  ok(qa && qa.t === 'file.ack' && otherMs < 150, 'kamēr AI apvieno vienu failu, cits fails tiek pieņemts uzreiz', `${otherMs} ms`);
  ok(ca && ca.t === 'file.ack' && cleanMs < 150, 'kamēr AI apvieno, cita cilvēka tīra izmaiņa TAJĀ PAŠĀ failā tiek pieņemta uzreiz', `${cleanMs} ms`);
  for (let i = 2; i <= 5; i++) { bIds.push(put(B, 'slow/hot.txt', hot(`x b1 b${i}`), v)); await sleep(20); } // janis keeps typing on that line
  const answers = await Promise.all(bIds.map((id) => settled(B, id, 6000)));
  await waitUntil(() => false, 150);
  txt = await content(A, 'slow/hot.txt');
  const allIn = ['a1', 'b1', 'b5'].every((t) => txt.includes(t)) && txt.includes('tail by marta');
  ok(answers.every(Boolean), 'visi gaidošie saglabājumi saņem atbildi (agrākie kā "contained")', answers.map((a) => (a ? (a.contained ? 'contained' : a.t) : 'nav')).join(','));
  ok(allIn, 'beigās failā ir visu trīs cilvēku izmaiņas', JSON.stringify(txt));
  ok(mock.merges - m6 <= 2, '5 konfliktējoši saglabājumi pēc kārtas = ne vairāk par 2 AI izsaukumiem (viens + viens kopīgs turpinājums)', `${mock.merges - m6} AI izsaukumi, ${Date.now() - tStart} ms`);
  // the file changes under the AI merge in a conflicting way → second attempt, nobody's words are dropped
  v = await seed('slow/race.txt', hot('x'));
  await settled(A, put(A, 'slow/race.txt', hot('x a1'), v));
  const rb1 = put(B, 'slow/race.txt', hot('x b1'), v);
  await sleep(40);
  const vr = await verOf(C, 'slow/race.txt');
  await settled(C, put(C, 'slow/race.txt', hot('x a1 c1'), vr)); // same line, accepted cleanly while the model works
  await settled(B, rb1, 6000);
  txt = await content(A, 'slow/race.txt');
  const doc = await hubState(hub.port, 'TS');
  ok(['a1', 'b1', 'c1'].every((t) => txt.includes(t)) && doc.merges.lost === 0, 'fails mainās zem AI merge tajā pašā rindā: otrs mēģinājums, neviena izmaiņa nav zaudēta, nav merge_lost', JSON.stringify(txt));
  await A.close(); await B.close(); await C.close(); await hub.close();
  // 4d. a version loaded at hub start is still a usable base 35 versions later (an agent that was offline holds it)
  hub = await freshHub().start({ port: 0, data: path.join(tmp, 'data-sim3'), token: 'TS', print: false });
  A = await connect(hub.port, 'TS', 'anna', 'mA');
  B = await connect(hub.port, 'TS', 'janis', 'mB');
  const startV = A.welcome.manifest.find((f) => f.path === 'hist/hot.txt').version;
  v = startV; const m7 = mock.merges;
  for (let i = 1; i <= 35; i++) { const a = await settled(A, put(A, 'hist/hot.txt', long('FIRST by janis', `w${i}`), v)); v = a.version; }
  const lines = long('FIRST by janis', 'v45').split('\n'); lines[2] = 'line 2 edited offline';
  const ro = await settled(B, put(B, 'hist/hot.txt', lines.join('\n'), startV));
  const want = long('FIRST by janis', 'w35').split('\n'); want[2] = 'line 2 edited offline';
  ok(ro && unb64(ro.b64 || '') === want.join('\n') && mock.merges === m7, 'pēc hub restarta ielādētā versija der par bāzi arī 35 versijas vēlāk (aģents bija bezsaistē)');
  await A.close(); await B.close(); await hub.close();
  mock.srv.close();
  for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
  Object.assign(process.env, saved);
}

(async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kopa-hub-test-'));
  process.env.KOPA_HOME = path.join(tmp, 'kopahome'); // never read a real ~/.kopa/anthropic-key in tests
  const only = process.argv[2];
  try {
    if (only) { await ({ key: suiteAiKey, prov: suiteProvisional, edge: suiteEdge, load: suiteAiLoad, invite: suiteInvite, cli: suiteCli, modes: suiteConflictModes, sim: suiteSimFindings })[only](tmp); throw Object.assign(new Error('only'), { only: true }); }
    await suiteHeuristic(tmp);
    await suiteAI(tmp);
    await suiteAIFallback(tmp);
    await suiteConflictModes(tmp);
    await suiteTarball(tmp);
    await suiteInvite(tmp);
    await suiteCli(tmp);
    await suiteAiKey(tmp);
    await suiteProvisional(tmp);
    await suiteEdge(tmp);
    await suiteAiLoad(tmp);
    await suiteSimFindings(tmp);
    await suiteRealWorld(tmp);
  } catch (e) {
    if (!e.only) { failed++; console.error(e); }
  }
  console.log(`\n${passed}/${passed + failed} izdevās`);
  process.exit(failed ? 1 : 0);
})();
