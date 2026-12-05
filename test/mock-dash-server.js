'use strict';
// Mock hub for dashboard development: serves src/hub/public/index.html and a scripted live WS stream.
// Usage: node test/mock-dash-server.js [port]   token = "test"
//
// Scenario = page flag ?mock=<name> (remembered per browser context in a cookie, so parallel contexts don't mix):
//   (none)            2 people, 2+2 sessions + a helper, conflict (ask) at 3 s, mode -> latest at 3.6 s, merges, messages
//   solo              only anna online (host invite banner)
//   join              solo, then janis' computer comes online after ~6 s
//   many              2 people x 6 sessions (+ helpers), mixed working / idle
//   crowd             4 people x 3 sessions; one person fully idle, one with no sessions
//   offline           janis' computer went offline 3 min ago (his sessions are still listed)
//   lost-connection   the hub drops the socket after 2.5 s and refuses to reconnect for 9 s
//   burst             12 working sessions, ~30 visible events/s (file syncs across many files) + tool noise
//   cancel            an ask-conflict that waits for an answer; the AI clears one (conflict.cancel), a person answers the other
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');

const PORT = Number(process.argv[2] || process.env.PORT || 4599);
const HTML = path.join(__dirname, '..', 'src', 'hub', 'public', 'index.html');
const received = [];
const settings = { conflictMode: 'ask' };
const sockets = new Set();
const CM_LV = { ask: 'Jautāt', latest: 'Jaunākais uzvar', off: 'Izslēgts' };
const INVITE = { project: 'demo-24h', host: 'anna', publicBase: 'https://kopa-demo.trycloudflare.com', online: ['anna'], files: 42 };
const visits = new Map(); // cookie id -> {mode, conns, blockUntil}

function cookies(req) {
  const out = {};
  for (const part of String(req.headers.cookie || '').split(';')) { const i = part.indexOf('='); if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim()); }
  return out;
}

const server = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x');
  if (u.pathname === '/api/invite') {
    if (u.searchParams.get('token') !== 'test') { res.writeHead(401); res.end('{}'); return; }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(INVITE));
  } else if (u.pathname === '/') {
    const id = crypto.randomBytes(6).toString('hex');
    visits.set(id, { mode: u.searchParams.get('mock') || '', conns: 0, blockUntil: 0 });
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'set-cookie': `mockid=${id}; Path=/` });
    res.end(fs.readFileSync(HTML));
  } else if (u.pathname === '/received') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(received));
  } else { res.writeHead(404); res.end('nav'); }
});

const now = () => Date.now();
const T0 = now();
let evId = 1;
function ev(o) { return { id: evId++, ts: now(), level: 'info', ...o }; }
const MACHINE = { anna: 'anna-pc', janis: 'janis-mac', marta: 'marta-mac', karlis: 'karlis-pc' };
function sess(user, n, status, task, extra) {
  const key = `${user.slice(0, 2)}${n}`;
  return Object.assign({ key, sessionId: key, user, machine: MACHINE[user], label: `${user}#${n}`, status, task,
    lastPrompt: task, currentTool: null, currentFile: null, lastText: '', recentFiles: [], startedAt: T0 - 600000,
    lastActivityAt: now() - (status === 'working' ? 1500 : 240000) }, extra || {});
}
function helper(parent, id, type, status, tool, file) {
  return { key: `${parent.key}:${id}`, sessionId: parent.key, agentId: id, agentType: type, parentKey: parent.key, user: parent.user, machine: parent.machine,
    label: `${parent.label}/${type}`, status, currentTool: tool, currentFile: file, recentFiles: [], startedAt: now() - 30000, lastActivityAt: now() - 800 };
}
const agentOn = (user, ago) => ({ user, machine: MACHINE[user], role: 'agent', since: now() - (ago || 600000) });

// ---------------- default scene (2 x 2) ----------------
function baseState() {
  const t = now();
  return {
    sessions: [
      { key: 'aaa1', sessionId: 'aaa1', user: 'anna', machine: 'anna-pc', label: 'anna#1', status: 'working',
        task: 'Galvenā poga sarkana', lastPrompt: 'Uztaisi galveno CTA pogu sarkanu ar tumšāku hover', currentTool: 'Edit',
        currentFile: 'src/components/Button.tsx', lastText: 'Mainu pogas fonu uz sarkanu un pielāgoju hover un focus stāvokļus, lai kontrasts paliek AA.',
        recentFiles: ['src/components/Button.tsx'], startedAt: T0 - 600000, lastActivityAt: t - 2000 },
      { key: 'aaa2', sessionId: 'aaa2', user: 'anna', machine: 'anna-pc', label: 'anna#2', status: 'working',
        task: 'API maršruts darbu sarakstam', lastPrompt: 'Pievieno GET /api/jobs ar filtriem pēc statusa', currentTool: 'Write',
        currentFile: 'src/api/jobs.ts', lastText: 'Pievienoju statusa filtru un lapošanu, tagad rakstu testu.',
        recentFiles: ['src/api/jobs.ts'], startedAt: T0 - 400000, lastActivityAt: t - 1000 },
      { key: 'aaa2:ag1', sessionId: 'aaa2', agentId: 'ag1', agentType: 'Explore', parentKey: 'aaa2', user: 'anna', machine: 'anna-pc',
        label: 'anna#2/Explore', status: 'working', task: 'Meklē DB shēmu', currentTool: 'Grep', currentFile: 'src/db/schema.ts',
        recentFiles: [], startedAt: T0 - 60000, lastActivityAt: t - 500 },
      { key: 'bbb1', sessionId: 'bbb1', user: 'janis', machine: 'janis-mac', label: 'janis#1', status: 'working',
        task: 'Pogas dizains dzeltens', lastPrompt: 'Nomaini galveno pogu uz zīmola dzelteno', currentTool: 'Read',
        currentFile: 'src/components/Button.tsx', lastText: 'Apskatu esošo pogas komponenti.',
        recentFiles: ['src/components/Button.tsx'], startedAt: T0 - 300000, lastActivityAt: t - 3000 },
      { key: 'bbb2', sessionId: 'bbb2', user: 'janis', machine: 'janis-mac', label: 'janis#2', status: 'idle',
        task: 'Login forma ar e-pasta kodu', lastPrompt: 'Login lapā pievieno e-pasta koda ievadi', currentTool: null,
        currentFile: null, lastText: 'Gatavs: login forma tagad prasa 6 ciparu kodu un rāda kļūdas zem lauka.',
        recentFiles: ['src/pages/Login.tsx'], startedAt: T0 - 900000, lastActivityAt: t - 185000 },
    ],
    claims: [],
    settings: { ...settings },
    online: [agentOn('anna', 900000), agentOn('janis', 800000), { user: 'panelis', machine: '', role: 'dashboard', since: t }],
  };
}
const baseHistory = () => [
  ev({ kind: 'online', user: 'anna', text: 'anna pieslēdzās (anna-pc)' }),
  ev({ kind: 'online', user: 'janis', text: 'janis pieslēdzās (janis-mac)' }),
  ev({ kind: 'session_start', user: 'janis', sessionKey: 'bbb2', label: 'janis#2', text: 'janis#2 sākās' }),
  ev({ kind: 'prompt', user: 'janis', sessionKey: 'bbb2', label: 'janis#2', text: 'Login lapā pievieno e-pasta koda ievadi' }),
  ev({ kind: 'file_sync', user: 'janis', sessionKey: 'bbb2', label: 'janis#2', path: 'src/pages/Login.tsx', text: 'janis#2 → src/pages/Login.tsx' }),
  ev({ kind: 'prompt', user: 'anna', sessionKey: 'aaa1', label: 'anna#1', text: 'Uztaisi galveno CTA pogu sarkanu ar tumšāku hover' }),
  ev({ kind: 'prompt', user: 'anna', sessionKey: 'aaa2', label: 'anna#2', text: 'Pievieno GET /api/jobs ar filtriem pēc statusa' }),
];

// ---------------- 2 x 6 ----------------
function manyState() {
  const a = [
    sess('anna', 1, 'working', 'Galvenā poga sarkana', { currentTool: 'Edit', currentFile: 'src/components/Button.tsx', lastText: 'Pielāgoju hover un focus stāvokļus, lai kontrasts paliek AA.' }),
    sess('anna', 2, 'working', 'API maršruts darbu sarakstam', { currentTool: 'Bash', lastText: 'Tests krīt uz lapošanu, laboju offset aprēķinu.' }),
    sess('anna', 3, 'idle', 'Datubāzes migrācija darbu tabulai'),
    sess('anna', 4, 'idle', 'E-pasta veidne rēķinam', { lastActivityAt: now() - 660000 }),
    sess('anna', 5, 'idle', 'Kalendāra skats nedēļai', { lastActivityAt: now() - 1500000 }),
    sess('anna', 6, 'idle', '', { lastPrompt: '', lastActivityAt: 0 }),
  ];
  const j = [
    sess('janis', 1, 'working', 'Login forma ar e-pasta kodu', { currentTool: 'Edit', currentFile: 'src/pages/Login.tsx', lastText: 'Pievienoju 6 ciparu koda lauku un kļūdu zem tā.' }),
    sess('janis', 2, 'working', 'Mobilā navigācija', { currentTool: 'Read', currentFile: 'src/components/TabBar.tsx', lastText: 'Skatos, kā tab josla šobrīd reaģē uz drošo zonu.' }),
    sess('janis', 3, 'working', 'Push paziņojumi par jaunu darbu', { currentTool: 'Grep', currentFile: 'src/notify', lastText: 'Meklēju, kur tiek reģistrēts ierīces tokens.' }),
    sess('janis', 4, 'idle', 'Tumšais režīms iestatījumos'),
    sess('janis', 5, 'idle', 'Ikonu komplekta nomaiņa', { lastActivityAt: now() - 900000 }),
    sess('janis', 6, 'idle', 'Tulkojumi latviešu valodā', { lastActivityAt: now() - 2400000 }),
  ];
  const helpers = [
    helper(a[1], 'h1', 'Explore', 'working', 'Grep', 'src/db/schema.ts'),
    helper(a[1], 'h2', 'Plan', 'idle', null, null),
    helper(a[1], 'h3', 'Explore', 'working', 'Read', 'src/db/migrations/003_jobs.sql'),
    helper(j[2], 'h1', 'Explore', 'working', 'Read', 'src/notify/register.ts'),
  ];
  return { sessions: [...a, ...j, ...helpers], claims: [], settings: { ...settings },
    online: [agentOn('anna'), agentOn('janis'), { user: 'panelis', machine: '', role: 'dashboard', since: now() }] };
}

// ---------------- 4 x 3 ----------------
function crowdState() {
  const s = [
    sess('anna', 1, 'working', 'Galvenā poga sarkana', { currentTool: 'Edit', currentFile: 'src/components/Button.tsx', lastText: 'Pielāgoju hover stāvokli.' }),
    sess('anna', 2, 'working', 'API maršruts darbu sarakstam', { currentTool: 'Write', currentFile: 'src/api/jobs.ts', lastText: 'Rakstu testu tukšam filtram.' }),
    sess('anna', 3, 'idle', 'Datubāzes migrācija darbu tabulai'),
    sess('janis', 1, 'working', 'Login forma ar e-pasta kodu', { currentTool: 'Edit', currentFile: 'src/pages/Login.tsx', lastText: 'Pievienoju 6 ciparu koda lauku.' }),
    sess('janis', 2, 'idle', 'Mobilā navigācija'),
    sess('janis', 3, 'idle', 'Push paziņojumi par jaunu darbu', { lastActivityAt: now() - 840000 }),
    sess('karlis', 1, 'idle', 'Rēķina PDF izskats', { lastActivityAt: now() - 300000 }),
    sess('karlis', 2, 'idle', 'Cenu kalkulators', { lastActivityAt: now() - 1260000 }),
    sess('karlis', 3, 'idle', 'Eksports uz grāmatvedību', { lastActivityAt: now() - 3900000 }),
    sess('marta', 1, 'working', 'Sākumlapas teksti', { currentTool: 'Edit', currentFile: 'src/pages/Home.tsx', lastText: 'Saīsinu virsrakstu un pārrakstu apakšvirsrakstu.' }),
    sess('marta', 2, 'working', 'Cenu lapa', { currentTool: 'Read', currentFile: 'src/pages/Pricing.tsx', lastText: 'Salīdzinu trīs plānu kartītes.' }),
    sess('marta', 3, 'idle', 'Kontaktu forma'),
  ];
  return { sessions: s, claims: [], settings: { ...settings },
    online: [agentOn('anna'), agentOn('janis'), agentOn('karlis'), agentOn('marta'), { user: 'panelis', machine: '', role: 'dashboard', since: now() }] };
}

// ---------------- 12 working ----------------
function burstState() {
  const tasks = ['Galvenā poga', 'API maršruts', 'Datubāzes migrācija', 'E-pasta veidne', 'Kalendāra skats', 'Meklēšana',
    'Login forma', 'Mobilā navigācija', 'Push paziņojumi', 'Tumšais režīms', 'Ikonu komplekts', 'Tulkojumi'];
  const s = [];
  ['anna', 'janis'].forEach((u, ui) => { for (let n = 1; n <= 6; n++) s.push(sess(u, n, 'working', tasks[ui * 6 + n - 1], { currentTool: 'Edit', currentFile: `src/f${n}.ts` })); });
  return { sessions: s, claims: [], settings: { ...settings },
    online: [agentOn('anna'), agentOn('janis'), { user: 'panelis', machine: '', role: 'dashboard', since: now() }] };
}

const wss = new WebSocketServer({ noServer: true });
server.on('upgrade', (req, sock, head) => {
  const u = new URL(req.url, 'http://x');
  if (u.pathname !== '/ws') { sock.destroy(); return; }
  const visit = visits.get(cookies(req).mockid) || { mode: '', conns: 0, blockUntil: 0 };
  if (visit.blockUntil > now()) { sock.destroy(); return; } // "the hub is gone"
  wss.handleUpgrade(req, sock, head, (ws) => {
    if (u.searchParams.get('token') !== 'test') { ws.close(4001, 'bad token'); return; }
    visit.conns++;
    run(ws, u.searchParams, visit);
  });
});

function run(ws, params, visit) {
  if (!sockets.size) settings.conflictMode = 'ask';
  const send = (o) => { if (ws.readyState === 1) ws.send(JSON.stringify(o)); };
  const mode = visit.mode;
  const solo = mode === 'solo' || mode === 'join';
  const scripted = !mode || mode === 'lost-connection'; // the default storyline
  let state = mode === 'many' ? manyState() : mode === 'crowd' ? crowdState() : mode === 'burst' ? burstState() : baseState();
  let events = mode === 'many' || mode === 'crowd' || mode === 'burst' ? [] : baseHistory();
  if (solo) {
    state.sessions = state.sessions.filter((s) => s.user === 'anna');
    state.online = state.online.filter((o) => o.user !== 'janis');
    events = events.filter((e) => e.user === 'anna');
  }
  if (mode === 'offline') {
    state.online = state.online.filter((o) => o.user !== 'janis');
    for (const s of state.sessions) if (s.user === 'janis') s.lastActivityAt = now() - 200000;
    events.push(Object.assign(ev({ kind: 'offline', user: 'janis', text: 'janis atvienojās (janis-mac)' }), { ts: now() - 180000 }));
  }
  events.sort((a, b) => a.ts - b.ts);
  if (mode === 'cancel') settings.conflictMode = 'ask';
  state.settings = { ...settings };
  const find = (k) => state.sessions.find((s) => s.key === k);
  if (params.get('user') === 'empty') {
    send({ t: 'welcome', project: 'demo-24h', you: { user: 'empty', role: 'dashboard' },
      state: { sessions: [], claims: [], online: [], settings: { conflictMode: 'ask' } }, events: [], ai: { mode: 'off' } });
    return;
  }
  sockets.add(send);
  send({ t: 'welcome', project: 'demo-24h', you: { user: params.get('user'), role: 'dashboard' }, state, events,
    ai: { mode: 'api', describe: 'claude-haiku-5-5 caur API' } });
  const setMode = (m, user) => {
    settings.conflictMode = m;
    state.settings = { ...settings };
    const e = ev({ kind: 'settings', user, setting: 'conflictMode', value: m, text: `Konfliktu režīms: ${CM_LV[m] || m}` });
    for (const s of sockets) { s({ t: 'state', ...state }); s({ t: 'event', ...e }); }
  };

  ws.on('message', (data) => {
    let m; try { m = JSON.parse(String(data)); } catch (e) { return; }
    received.push(m);
    if (m.t === 'settings' && ['ask', 'latest', 'off'].includes(m.conflictMode)) setMode(m.conflictMode, params.get('user') || 'panelis');
    if (m.t === 'message') {
      send({ t: 'message.ok' });
      const to = m.to && m.to.sessionKey ? (find(m.to.sessionKey) || {}).label : m.to && m.to.user ? m.to.user : 'visi';
      send({ t: 'event', ...ev({ kind: 'message', user: params.get('user') || 'panelis', text: `${params.get('user') || 'panelis'} → ${to}: ${m.text}`, to: m.to }) });
    }
    if (m.t === 'ping') send({ t: 'pong' });
  });

  const timers = [];
  const every = (ms, fn) => timers.push(setInterval(fn, ms));
  const at = (ms, fn) => timers.push(setTimeout(fn, ms));
  let stateDirty = false;
  every(50, () => { if (stateDirty) { stateDirty = false; send({ t: 'state', ...state }); } });
  const toolEv = (s, tool, file) => {
    s.currentTool = tool; s.currentFile = tool === 'Bash' ? null : file; s.status = 'working'; s.lastActivityAt = now();
    send({ t: 'event', ...ev({ kind: 'tool', user: s.user, sessionKey: s.key, label: s.label, tool, path: tool === 'Bash' ? undefined : file, text: tool === 'Bash' ? file : `${tool} ${file}` }) });
    stateDirty = true;
  };

  if (mode === 'join') at(6000, () => {
    state.online.push(agentOn('janis', 1));
    state.sessions.push({ key: 'bbb1', sessionId: 'bbb1', user: 'janis', machine: 'janis-mac', label: 'janis#1', status: 'idle',
      recentFiles: [], startedAt: now(), lastActivityAt: 0 });
    send({ t: 'state', ...state });
    send({ t: 'event', ...ev({ kind: 'online', user: 'janis', text: 'janis pieslēdzās (janis-mac)' }) });
    send({ t: 'event', ...ev({ kind: 'session_start', user: 'janis', sessionKey: 'bbb1', label: 'janis#1', text: 'janis#1 sākās' }) });
  });

  // ---- tool noise for whoever is working (hidden in the feed, drives the cards) ----
  if (mode !== 'offline' && mode !== 'burst') {
    const FILES = ['src/components/Button.tsx', 'src/styles/tokens.css', 'src/api/jobs.ts', 'src/api/jobs.test.ts', 'src/pages/Login.tsx', 'src/db/schema.ts', 'src/pages/Home.tsx', 'src/components/TabBar.tsx'];
    const TOOLS = ['Edit', 'Read', 'Grep', 'Write', 'Read', 'Edit'];
    let i = 0;
    every(60, () => {
      const working = state.sessions.filter((s) => s.status === 'working' && state.online.some((o) => o.user === s.user && o.role === 'agent'));
      if (!working.length) return;
      const s = working[i % working.length];
      const tool = s.currentTool === 'Bash' && i % 5 ? 'Bash' : TOOLS[i % TOOLS.length];
      toolEv(s, tool, tool === 'Bash' ? 'npm run typecheck' : s.parentKey ? FILES[(i * 3) % FILES.length] : (s.currentFile || FILES[i % FILES.length]));
      i++;
    });
  }

  // ---- the default storyline ----
  if (scripted && !(mode === 'lost-connection' && visit.conns > 1)) {
    const texts = {
      aaa1: ['Pārbaudu, kur vēl tiek lietota Button variant="primary".', 'Atjaunoju hover krāsu uz #b91c1c.', 'Poga gatava, pārbaudu kontrastu.'],
      aaa2: ['Tests krīt uz lapošanu, laboju offset aprēķinu.', 'Typecheck iziet. Pievienoju statusa enum.', 'Rakstu testu tukšam filtram.'],
      bbb1: ['Atradu Button.tsx, tur ir variant krāsas.', 'Zīmola dzeltenā ir #ffd60a.'],
    };
    let j = 0;
    every(700, () => {
      const keys = Object.keys(texts); const k = keys[j % keys.length]; const arr = texts[k];
      const s = find(k); const text = arr[Math.floor(j / keys.length) % arr.length]; j++;
      if (!s) return;
      s.lastText = text; s.lastActivityAt = now();
      send({ t: 'event', ...ev({ kind: 'assistant_text', user: s.user, sessionKey: k, label: s.label, text }) });
      stateDirty = true;
    });
    every(1300, () => send({ t: 'event', ...ev({ kind: 'file_sync', user: 'anna', sessionKey: 'aaa2', label: 'anna#2', path: 'src/api/jobs.ts', text: 'anna#2 → src/api/jobs.ts' }) }));
    at(1500, () => send({ t: 'event', ...ev({ kind: 'prompt', user: 'janis', sessionKey: 'bbb1', label: 'janis#1', text: 'Nomaini galveno pogu uz zīmola dzelteno un noņem ēnu' }) }));
    if (mode !== 'lost-connection') {
      at(3000, () => send({ t: 'event', ...ev({ kind: 'conflict', level: 'warn', mode: 'ask', conflictId: 'c-main', user: 'janis', sessionKey: 'bbb1', label: 'janis#1',
        withSessionKey: 'aaa1', withLabel: 'anna#1', withUser: 'anna',
        text: 'janis#1 grib galveno pogu dzeltenu, bet anna#1 to pašu pogu šobrīd maina uz sarkanu.' }) }));
      at(3400, () => send({ t: 'event', ...ev({ kind: 'merge', user: 'janis', sessionKey: 'bbb2', label: 'janis#2', path: 'src/styles/tokens.css', text: 'Apvienotas izmaiņas no janis#2 un anna#1' }) }));
      at(3600, () => setMode('latest', 'janis'));
      at(3800, () => send({ t: 'event', ...ev({ kind: 'ai_merge', user: 'anna', sessionKey: 'aaa1', label: 'anna#1', path: 'src/components/Button.tsx', text: 'AI apvienoja anna#1 un janis#1 izmaiņas' }) }));
      at(4100, () => {
        send({ t: 'event', ...ev({ kind: 'message', user: 'anna', text: 'anna → janis: Jāni, poga paliek sarkana, tu ņem login formu.', to: { user: 'janis' } }) });
        const s = find('bbb2'); if (s) { s.status = 'working'; s.currentTool = 'Edit'; s.currentFile = 'src/pages/Login.tsx'; s.lastActivityAt = now(); stateDirty = true; }
      });
      at(4300, () => send({ t: 'event', ...ev({ kind: 'merge_lost', level: 'warn', user: 'janis', sessionKey: 'bbb1', label: 'janis#1', path: 'src/components/Button.tsx', text: 'Nevarēja apvienot automātiski; janis#1 versija saglabāta konfliktu mapē.' }) }));
      at(4500, () => send({ t: 'event', ...ev({ kind: 'conflict', mode: 'latest', level: 'info', conflictId: 'c-latest', user: 'anna', sessionKey: 'aaa1', label: 'anna#1',
        withSessionKey: 'bbb1', withLabel: 'janis#1', winnerKey: 'aaa1', winnerLabel: 'anna#1',
        text: 'Jaunākā instrukcija: galvenā poga sarkana. janis#1 ir informēts un nemaina pogas krāsu.' }) }));
    }
  }
  if (mode === 'lost-connection' && visit.conns === 1) at(2500, () => { visit.blockUntil = now() + 9000; ws.terminate(); });

  // ---- many / crowd: a little life ----
  if (mode === 'many' || mode === 'crowd') {
    const people = [...new Set(state.sessions.map((s) => s.user))];
    const files = ['src/pages/Login.tsx', 'src/api/jobs.ts', 'src/components/Button.tsx', 'src/pages/Home.tsx', 'src/styles/tokens.css'];
    let n = 0;
    every(900, () => {
      const u = people[n % people.length]; const s = state.sessions.find((x) => x.user === u && x.status === 'working' && !x.parentKey);
      if (s) send({ t: 'event', ...ev({ kind: 'file_sync', user: u, sessionKey: s.key, label: s.label, path: files[n % files.length], text: `${s.label} → ${files[n % files.length]}` }) });
      n++;
    });
    at(1200, () => { const s = state.sessions.find((x) => x.user === 'janis' && x.status === 'working'); if (s) send({ t: 'event', ...ev({ kind: 'prompt', user: 'janis', sessionKey: s.key, label: s.label, text: 'Pievieno koda lauku un parādi kļūdu zem tā' }) }); });
    at(2000, () => send({ t: 'event', ...ev({ kind: 'merge', user: 'anna', path: 'src/styles/tokens.css', text: 'Apvienotas izmaiņas' }) }));
    if (mode === 'many') at(2600, () => {  // an idle session wakes up: its row turns into a card
      const s = find('an3'); if (!s) return;
      s.status = 'working'; s.currentTool = 'Edit'; s.currentFile = 'src/db/migrations/004_jobs.sql'; s.lastActivityAt = now(); s.lastText = 'Pievienoju indeksu statusa kolonnai.';
      send({ t: 'event', ...ev({ kind: 'prompt', user: 'anna', sessionKey: 'an3', label: 'anna#3', text: 'Pievieno indeksu statusa kolonnai' }) });
      stateDirty = true;
    });
  }

  // ---- burst: ~30 visible events / s on top of ~30 hidden ones ----
  if (mode === 'burst') {
    let n = 0;
    every(33, () => {
      const s = state.sessions[n % state.sessions.length];
      const r = n % 30;
      if (r === 7) send({ t: 'event', ...ev({ kind: 'prompt', user: s.user, sessionKey: s.key, label: s.label, text: `Pārbūvē moduli ${n} un atjauno testus` }) });
      else if (r === 15) send({ t: 'event', ...ev({ kind: 'merge', user: s.user, path: `src/shared/util${n % 5}.ts`, text: 'Apvienotas izmaiņas' }) });
      else if (r === 23) send({ t: 'event', ...ev({ kind: 'ai_merge', user: s.user, path: `src/shared/types${n % 3}.ts`, text: 'AI apvienoja' }) });
      else send({ t: 'event', ...ev({ kind: 'file_sync', user: s.user, sessionKey: s.key, label: s.label, path: `src/mod${n % 40}/file${n % 17}.ts`, text: `${s.label} → src/mod${n % 40}/file${n % 17}.ts` }) });
      toolEv(s, ['Edit', 'Read', 'Write', 'Grep'][n % 4], `src/mod${n % 40}/file${n % 17}.ts`);
      if (n % 9 === 0) { s.lastText = `Solis ${n}: atjaunoju importus un palaižu testus.`; send({ t: 'event', ...ev({ kind: 'assistant_text', user: s.user, sessionKey: s.key, label: s.label, text: s.lastText }) }); }
      n++;
    });
  }

  // ---- cancel: waiting for an answer; the AI clears one, a person answers the other ----
  if (mode === 'cancel') {
    at(1200, () => send({ t: 'event', ...ev({ kind: 'prompt', user: 'janis', sessionKey: 'bbb1', label: 'janis#1', text: 'Nomaini galveno pogu uz zīmola dzelteno' }) }));
    at(2000, () => send({ t: 'event', ...ev({ kind: 'conflict', level: 'warn', mode: 'ask', conflictId: 'c1', user: 'janis', sessionKey: 'bbb1', label: 'janis#1',
      withSessionKey: 'aaa1', withLabel: 'anna#1', withUser: 'anna', text: 'janis#1 ↔ anna#1: Abi maina tās pašas pogas krāsu (sarkana pret dzeltenu).' }) }));
    at(2600, () => {
      const s = find('bbb2'); if (s) { s.status = 'working'; s.currentTool = 'Read'; s.currentFile = 'src/api/jobs.ts'; s.lastActivityAt = now(); stateDirty = true; }
      send({ t: 'event', ...ev({ kind: 'prompt', user: 'janis', sessionKey: 'bbb2', label: 'janis#2', text: 'Pievieno kārtošanu darbu sarakstam' }) });
    });
    at(3200, () => send({ t: 'event', ...ev({ kind: 'conflict', level: 'warn', mode: 'ask', conflictId: 'c2', user: 'janis', sessionKey: 'bbb2', label: 'janis#2',
      withSessionKey: 'aaa2', withLabel: 'anna#2', withUser: 'anna', text: 'janis#2 ↔ anna#2: Abi strādā ar darbu saraksta API.' }) }));
    at(5200, () => send({ t: 'conflict.cancel', conflictId: 'c2' })); // false positive: sorting does not touch the filter
    at(7000, () => send({ t: 'event', ...ev({ kind: 'conflict_ack', level: 'warn', conflictId: 'c1', decision: 'proceed', user: 'janis', sessionKey: 'bbb1', label: 'janis#1',
      withSessionKey: 'aaa1', withLabel: 'anna#1', text: 'janis#1 tomēr turpina (pārklājas ar anna#1)' }) }));
  }

  ws.on('close', () => { sockets.delete(send); timers.forEach((t) => { clearInterval(t); clearTimeout(t); }); });
}

server.listen(PORT, '127.0.0.1', () => console.log(`mock dash on http://127.0.0.1:${PORT}/?token=test`));
