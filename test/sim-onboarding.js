'use strict';
// sim-onboarding: the join flow under bad conditions, through the real machine-agent CLI
// (`kopa start` / `kopa join` / `kopa leave` via bin/kopa.js; one detached agent per simulated machine,
// each with its own KOPA_HOME + KOPA_PORT; hub in-process in the host's agent; KOPA_AI=off, no tunnel).
// Run: node test/sim-onboarding.js      SIM_SEED=n   SIM_VERBOSE=1 (print CLI output)   SIM_KEEP=1
const fs = require('fs');
const os = require('os');
const net = require('net');
const http = require('http');
const path = require('path');
const L = require('./sim-lib');

const rep = new L.Report('sim-onboarding');
const rnd = L.makeRng(L.SEED);
const VERBOSE = !!process.env.SIM_VERBOSE;
const FILES = 2000;
const homes = [];

function killAgents(sig = 'SIGKILL') {
  for (const h of homes) { try { const pid = Number(fs.readFileSync(path.join(h, 'agent.pid'), 'utf8')); if (pid) process.kill(pid, sig); } catch (_) {} }
}
process.on('exit', () => killAgents());

async function main() {
  const tmp = L.mkTmp('kopa-sim-onb-');
  const baseEnv = Object.assign({}, process.env, { KOPA_AI: 'off', KOPA_NO_TUNNEL: '1', NO_COLOR: '1' });
  delete baseEnv.CLAUDE_PLUGIN_ROOT; delete baseEnv.KOPA_API_KEY; delete baseEnv.ANTHROPIC_API_KEY;
  const machine = async (name) => {
    const home = path.join(tmp, 'home-' + name); homes.push(home);
    const port = await L.freePort();
    return { name, home, port, env: Object.assign({}, baseEnv, { KOPA_HOME: home, KOPA_PORT: String(port) }) };
  };
  const folder = (n) => { const d = path.join(tmp, n); fs.mkdirSync(d, { recursive: true }); return d; };
  const run = async (m, argv, opts) => { const r = await L.cli(argv, m.env, opts); if (VERBOSE) console.log(`--- [${m.name}] kopa ${argv.join(' ')} → exit ${r.code} (${r.ms} ms)\n${r.out}${r.err ? 'STDERR: ' + r.err : ''}`); return r; };
  const pidOf = (m) => { try { return Number(fs.readFileSync(path.join(m.home, 'agent.pid'), 'utf8')); } catch (_) { return 0; } };
  const hook = (m, cwd, event, sid, extra) => L.post(m.port, `/kopa-hook/${event}`, Object.assign({ session_id: sid, cwd, hook_event_name: event, transcript_path: path.join(tmp, `${sid}.jsonl`) }, extra));
  const tree = (dir) => L.walkTree(dir);
  const same = (a, b) => L.diffTrees({ a: tree(a), b: tree(b) });
  const waitSame = async (a, b, timeout) => { let d = null; const ok = await L.waitFor(() => { d = same(a, b); return d.length === 0; }, timeout, 150); return { ok: !!ok, d: d || [] }; };
  const pristine = (dir) => fs.readdirSync(dir).length === 0;

  // ---------- host project: 2,000 small files ----------
  const host = await machine('anna'); host.env.KOPA_HUB_PORT = String(await L.freePort());
  const A = folder('anna-proj');
  for (let i = 0; i < FILES; i++) {
    const rel = `src/mod${i % 40}/part${i % 7}/file${String(i).padStart(4, '0')}.js`;
    const abs = path.join(A, ...rel.split('/')); fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, `// file ${i}\nexport const id${i} = ${i};\nexport const name = "f${i}";\n// ${'x'.repeat(rnd.int(10, 60))}\n`);
  }
  fs.writeFileSync(path.join(A, '.env'), 'HOST_SECRET=1\n');
  let r = await run(host, ['start', '--cwd', A, '--name', 'anna', '--partner', 'janis', '--no-tunnel', '--json']);
  let j = {}; try { j = JSON.parse(r.out); } catch (_) {}
  const link = j.link; const invite = j.invite;
  if (!link) { rep.ok(false, 'host: `kopa start` with 2,000 files', `exit ${r.code} ${r.err.slice(0, 200)}`); return; }
  const hubPort = Number(new URL(link).port); const token = new URL(link).searchParams.get('token');
  const probe = new L.Probe(hubPort, token);
  const uploaded = await L.waitFor(() => probe.live().size >= FILES, 20000, 50);
  rep.ok(r.code === 0 && !!uploaded, 'host: `kopa start` in a folder with 2,000 files', `CLI returned after ${r.ms} ms (synced: ${j.synced}), all ${probe.live().size} files on the hub ${uploaded ? 'by then or shortly after' : 'NOT within 20 s'}`);
  const hubLink = (port, extra = '') => `http://127.0.0.1:${port}/?token=${token}${extra}`;

  // ---------- slow guest (karlis): 3 s round trip, 256 kbit/s — runs in the background ----------
  const slow = await machine('karlis'); const K = folder('karlis-proj');
  const pxSlow = await new L.Proxy({ target: hubPort, delayMs: 1500, kbps: 256 }).listen();
  const slowPings = []; let slowPinging = true;
  const tSlow = Date.now();
  const slowJoin = run(slow, ['join', hubLink(pxSlow.port), '--cwd', K, '--name', 'karlis']);
  (async () => { await L.sleep(4000); while (slowPinging) { const x = await hook(slow, K, 'PreToolUse', 'k-ping', { tool_name: 'Read', tool_input: { file_path: path.join(K, 'x.js') } }); if (x.status === 200) slowPings.push(x.ms); await L.sleep(200); } })();

  // ---------- failing joins (one machine, all at once) ----------
  const bad = await machine('marta-err');
  const deadPort = await L.freePort();
  const silent = net.createServer(() => {}); await new Promise((res) => silent.listen(0, '127.0.0.1', res)); // accepts, never answers
  const web = http.createServer((q, s) => { s.writeHead(200, { 'content-type': 'text/html' }); s.end('<html>hello, not kopa</html>'); }); await new Promise((res) => web.listen(0, '127.0.0.1', res));
  const pxHalf = await new L.Proxy({ target: hubPort }).listen(); pxHalf.maxConns = 2; // lets /health and /api/state through, then the hub "dies"
  const cases = [
    ['wrong token', `http://127.0.0.1:${hubPort}/?token=${'0'.repeat(24)}`],
    ['dead hub (connection refused)', `http://127.0.0.1:${deadPort}/?token=${token}`],
    ['hub that accepts but never answers', `http://127.0.0.1:${silent.address().port}/?token=${token}`],
    ['link that is not a URL', 'pievienojies-manam-projektam'],
    ['link without a token', `http://127.0.0.1:${hubPort}/`],
    ['a web server that is not kopa', `http://127.0.0.1:${web.address().port}/?token=${token}`],
  ];
  const dirs = cases.map((_, i) => folder(`bad-${i}`));
  await run(bad, ['agent-status', '--cwd', dirs[0]]); // spawn the agent once so the cases below can run in parallel
  const res = await Promise.all(cases.map(([, l], i) => run(bad, ['join', l, '--cwd', dirs[i]])));
  cases.forEach(([name], i) => {
    const ce = L.cleanError(res[i]);
    const untouched = pristine(dirs[i]);
    rep.ok(ce.ok && untouched && res[i].out.trim() === '', `join with ${name}: one clean error line, folder untouched`, `${res[i].ms} ms · ${ce.ok ? '' : ce.problems.join(', ') + ' · '}"${ce.line}"${untouched ? '' : ' · LEFT BEHIND: ' + fs.readdirSync(dirs[i]).join(', ')}`);
  });
  const dHalf = folder('bad-half');
  r = await run(bad, ['join', hubLink(pxHalf.port), '--cwd', dHalf]);
  const claims = /Pieslēgts projektam/.test(r.out);
  const st = await run(bad, ['agent-status', '--cwd', dHalf]); let sj = {}; try { sj = JSON.parse(st.out); } catch (_) {}
  const reallyConnected = !!(sj.project && sj.project.connected);
  rep.ok(!(claims && !reallyConnected && r.code === 0), 'join when the hub disappears right after the token check: does not report success', `exit ${r.code}; last line "${r.out.trim().split('\n').pop().slice(0, 90)}"; agent says connected=${reallyConnected}, files=${sj.project ? sj.project.files : '?'}`);
  await run(bad, ['leave', '--cwd', dHalf]);
  silent.close(); web.close(); await pxHalf.close();

  // ---------- two guests join in the same second ----------
  const janis = await machine('janis'); const marta = await machine('marta');
  const J = folder('janis-proj'); const M = folder('marta-proj');
  await Promise.all([run(janis, ['agent-status', '--cwd', J]), run(marta, ['agent-status', '--cwd', M])]); // agents up, so both joins really start together
  const t2 = Date.now();
  const [rj, rm] = await Promise.all([run(janis, ['join', invite, '--cwd', J]), run(marta, ['join', link, '--cwd', M, '--name', 'marta'])]);
  const cj = await waitSame(A, J, 15000); const cm = await waitSame(A, M, 15000);
  const lastJ = rj.out.trim().split('\n').pop();
  rep.ok(rj.code === 0 && rm.code === 0 && cj.ok && cm.ok && !fs.existsSync(path.join(J, '.env')), 'two guests join in the same second (2,000 files each): both complete and identical to the host', `CLI ${rj.ms}/${rm.ms} ms, folders identical after ${Date.now() - t2} ms · "${lastJ.slice(0, 80)}"${cj.ok && cm.ok ? '' : ' · ' + [...cj.d, ...cm.d].slice(0, 3).join(' | ')}`);

  // ---------- joining twice ----------
  const v0 = probe.versionSum();
  r = await run(janis, ['join', invite, '--cwd', J]);
  await L.sleep(800);
  const backupsJ = fs.existsSync(path.join(J, '.kopa', 'backup'));
  rep.ok(r.code === 0 && probe.versionSum() === v0 && !backupsJ && same(A, J).length === 0, 'joining the same folder twice is harmless', `exit ${r.code} in ${r.ms} ms; hub versions changed: ${probe.versionSum() - v0}; backups created: ${backupsJ}`);

  // ---------- the same person joins a second, NON-EMPTY folder on the same machine ----------
  const J2 = folder('janis-old-copy');
  const mine = {};
  const put = (rel, content) => { const abs = path.join(J2, ...rel.split('/')); fs.mkdirSync(path.dirname(abs), { recursive: true }); fs.writeFileSync(abs, content); };
  const rels = [...probe.live().keys()].filter((p) => p.startsWith('src/')).sort();
  for (let i = 0; i < 5; i++) { mine[rels[i]] = `// janis's older, different version of ${rels[i]} LOCALWORK_${i}_${L.SEED}\n`; put(rels[i], mine[rels[i]]); }
  for (let i = 5; i < 15; i++) put(rels[i], fs.readFileSync(path.join(A, ...rels[i].split('/')))); // identical copies
  for (let i = 0; i < 3; i++) put(`notes/only-janis-${i}.md`, `only in janis's folder ${i}\n`);
  put('.env', 'JANIS_SECRET=1\n'); put('node_modules/dep/index.js', 'module.exports = 1;\n');
  r = await run(janis, ['join', invite, '--cwd', J2]);
  const c2 = await waitSame(A, J2, 15000);
  let kept = 0; const bdir = path.join(J2, '.kopa', 'backup');
  const backups = fs.existsSync(bdir) ? L.walkTree(bdir, { skip: null, withBuf: true }) : new Map();
  for (const rel of Object.keys(mine)) if ([...backups].some(([k, v]) => k.startsWith(rel + '.') && v.buf.toString() === mine[rel])) kept++;
  const hubWins = Object.keys(mine).every((rel) => fs.readFileSync(path.join(J2, ...rel.split('/'))).equals(fs.readFileSync(path.join(A, ...rel.split('/')))));
  const extraOnHost = [0, 1, 2].filter((i) => fs.existsSync(path.join(A, 'notes', `only-janis-${i}.md`))).length;
  const privOk = fs.readFileSync(path.join(J2, '.env'), 'utf8') === 'JANIS_SECRET=1\n' && fs.readFileSync(path.join(A, '.env'), 'utf8') === 'HOST_SECRET=1\n' && !fs.existsSync(path.join(A, 'node_modules'));
  rep.ok(r.code === 0 && c2.ok && hubWins && kept === 5 && privOk, 'join into a non-empty folder with conflicting files: hub version wins, nothing of the local work is destroyed', `exit ${r.code}; converged ${c2.ok}; 5 conflicting files → hub content on disk: ${hubWins}, local versions preserved in .kopa/backup: ${kept}/5; .env / node_modules stayed private: ${privOk}`);
  const inCli = /backup|rezerv|kopij|saglabāt/i.test(r.out);
  const hk2 = await hook(janis, J2, 'UserPromptSubmit', 'j-old-copy', { prompt: 'sveiki' });
  const inHook = /\.kopa\/backup/.test(JSON.stringify(hk2.json || {}));
  await hook(janis, J2, 'SessionEnd', 'j-old-copy', {});
  rep.ok(inCli || inHook, 'join into a non-empty folder: the person is told that local files were replaced and where the copies are', `\`kopa join\` output mentions it: ${inCli}; the first Claude hook reply in that folder mentions .kopa/backup: ${inHook}`);
  rep.info('join into a non-empty folder: files that existed only there', `${extraOnHost}/3 were uploaded to everybody (by design: a local file the hub does not know is treated as new)`);
  // live sync between the two folders of the same person (same machine id)
  const mark = `SAME_MACHINE_${L.SEED}`;
  fs.appendFileSync(path.join(J, ...rels[20].split('/')), `// ${mark}\n`);
  const toHost = await L.waitFor(() => fs.readFileSync(path.join(A, ...rels[20].split('/')), 'utf8').includes(mark), 4000, 20);
  const toSibling = await L.waitFor(() => fs.readFileSync(path.join(J2, ...rels[20].split('/')), 'utf8').includes(mark), 4000, 20);
  rep.ok(!!toHost && !!toSibling, 'two folders of the same person on one machine keep syncing with each other', `edit in folder 1 → host: ${!!toHost}, → the person's folder 2: ${!!toSibling}${toSibling ? '' : ' (both folders connect with the same machine id, and the hub never sends a file back to "the machine it came from")'}`);
  await run(janis, ['leave', '--cwd', J2]);
  if (!toSibling) fs.appendFileSync(path.join(J2, ...rels[20].split('/')), `// ${mark}\n`); // keep later comparisons clean

  // ---------- two people use the same invite link ----------
  const X = folder('second-janis');
  r = await run(bad, ['join', invite, '--cwd', X]);
  await L.sleep(400);
  const online = ((probe.state && probe.state.online) || []).filter((o) => o.role === 'agent' && o.user === 'janis');
  const distinct = new Set(online.map((o) => o.machine)).size;
  rep.ok(!(distinct >= 2) || /janis-?2|cits vārds|jau ir|already/i.test(r.out + r.err), 'two different machines joining with the same invite link are told apart', `${distinct} machines are online as "janis" (${online.map((o) => o.machine).join(', ')}); the second join said: "${(r.out + r.err).trim().split('\n').pop().slice(0, 80)}"`);
  await run(bad, ['leave', '--cwd', X]);

  // ---------- leave, both sides change things, re-join ----------
  r = await run(janis, ['leave', '--cwd', J]);
  const f = (i) => rels[30 + i]; const pj = (rel) => path.join(J, ...rel.split('/')); const pa = (rel) => path.join(A, ...rel.split('/'));
  const tA = `AWAY_HOST_${L.SEED}`; const tJ = `AWAY_GUEST_${L.SEED}`;
  fs.writeFileSync(pa(f(0)), `// ${tA} top\n` + fs.readFileSync(pa(f(0)), 'utf8')); // host edits line 1 …
  fs.appendFileSync(pj(f(0)), `// ${tJ} bottom\n`); // … guest edits the end of the same file while away
  fs.appendFileSync(pj(f(1)), `// ${tJ} only guest\n`);
  fs.unlinkSync(pa(f(2))); // host deletes a file the guest still has untouched
  fs.writeFileSync(pa(f(3)), `// ${tA} rewritten by host\n`);
  await L.sleep(600);
  const leftClean = r.code === 0 && !fs.existsSync(path.join(J, '.kopa', 'config.json'));
  const noSync = !fs.readFileSync(pj(f(3)), 'utf8').includes(tA);
  r = await run(janis, ['join', invite, '--cwd', J]);
  const c3 = await waitSame(A, J, 15000);
  const g = (rel) => { try { return fs.readFileSync(pa(rel), 'utf8'); } catch (_) { return null; } };
  const both = (g(f(0)) || '').includes(tA) && (g(f(0)) || '').includes(tJ);
  const guestOnly = (g(f(1)) || '').includes(tJ);
  const inBackup = fs.existsSync(path.join(J, '.kopa', 'backup')) && [...L.walkTree(path.join(J, '.kopa', 'backup'), { skip: null, withBuf: true }).values()].some((v) => v.buf.includes(tJ));
  rep.ok(leftClean && noSync && r.code === 0 && c3.ok, '`leave`, then re-`join`: no sync while away, converges again afterwards', `leave clean: ${leftClean}; nothing synced while away: ${noSync}; re-join exit ${r.code} in ${r.ms} ms; identical to host: ${c3.ok}${c3.ok ? '' : ' · ' + c3.d.slice(0, 3).join(' | ')}`);
  rep.ok((both && guestOnly) || inBackup, '`leave` + re-`join`: edits made in the guest folder while away are not lost', `same file edited on both sides → merged: ${both}; file edited only by the guest → kept: ${guestOnly}; otherwise saved in .kopa/backup: ${inBackup}; file deleted by the host is gone at the guest: ${!fs.existsSync(pj(f(2)))}`);

  // ---------- hub dies in the middle of an initial sync; host restarts ----------
  const M3 = folder('marta-second');
  const pxMid = await new L.Proxy({ target: hubPort, kbps: 1500 }).listen(); // ~4 s for the whole project
  const hostPid = pidOf(host);
  const slowAtKillMs0 = tSlow;
  const midJoin = run(marta, ['join', hubLink(pxMid.port), '--cwd', M3, '--name', 'marta']);
  const count = () => tree(M3).size;
  await L.waitFor(() => count() >= 300, 20000, 5);
  const atKill = count();
  const slowAtKill = tree(K).size; const slowAtKillMs = Date.now() - slowAtKillMs0;
  try { process.kill(hostPid, 'SIGKILL'); } catch (_) {}
  pxMid.resetAll(); pxSlow.resetAll(); // a dead machine sends nothing more: drop what the simulated links still had queued
  const tDown = Date.now();
  const rmid = await midJoin;
  const hk = await hook(janis, J, 'PreToolUse', 'j-down', { tool_name: 'Edit', tool_input: { file_path: pj(rels[60]) } });
  // every file that did arrive must be complete and correct
  const partial = [...L.walkTree(M3, { withBuf: true })].filter(([rel, v]) => { try { return !v.buf.equals(fs.readFileSync(pa(rel))); } catch (_) { return true; } }).map(([rel]) => rel);
  const midLines = (rmid.out + rmid.err).trim().split('\n');
  const stack = /\n\s+at |node:internal|ECONNRE|socket hang up/.test(rmid.out + rmid.err);
  rep.ok(atKill >= 300 && atKill < FILES && partial.length === 0 && !stack, 'hub dies mid-initial-sync of 2,000 files: no half-written files, no stack trace', `host killed when the guest had ${atKill} of ${FILES} files; guest folder after the cut: ${count()} files, corrupt/partial: ${partial.length}; join exit ${rmid.code}, last line "${midLines[midLines.length - 1].slice(0, 80)}"`);
  rep.ok(rmid.code !== 0 || /vēl ielādējas|nav savienots|neizdevās/i.test(rmid.out), 'hub dies mid-initial-sync: the join command says the project is NOT complete', `exit ${rmid.code}; output mentions incomplete sync: ${/vēl ielādējas|nav savienots|neizdevās/i.test(rmid.out)}`);
  rep.ok(hk.status === 200 && hk.ms < 50 && !L.decisionOf(hk), 'host gone: guest hooks still answer at once (fail open)', `${hk.ms.toFixed(1)} ms`);
  // both sides keep working while the host is down
  const dA = `DOWN_HOST_${L.SEED}`; const dJ = `DOWN_GUEST_${L.SEED}`;
  fs.appendFileSync(pa(rels[61]), `// ${dA}\n`); fs.appendFileSync(pj(rels[62]), `// ${dJ}\n`);
  fs.writeFileSync(pa(rels[63]), `// ${dA} first line\n` + fs.readFileSync(pa(rels[63]), 'utf8')); fs.appendFileSync(pj(rels[63]), `// ${dJ} last line\n`);
  await L.sleep(1500);
  r = await run(host, ['start', '--cwd', A, '--no-tunnel', '--json']);
  let j2 = {}; try { j2 = JSON.parse(r.out); } catch (_) {}
  const tUp = Date.now();
  const sameLink = j2.link === link;
  const cJ = await waitSame(A, J, 20000); const backJ = Date.now() - tUp;
  const cM = await waitSame(A, M, 15000); const cM3 = await waitSame(A, M3, 20000); const backM3 = Date.now() - tUp;
  const cK = await waitSame(A, K, 60000); const backK = Date.now() - tUp;
  rep.ok(r.code === 0 && sameLink && cJ.ok && cM.ok, 'host restart (after kill -9): same link, guests reconnect on their own and converge', `hub was down ${((tUp - tDown) / 1000).toFixed(1)} s; start exit ${r.code}, same link: ${sameLink}; guests identical to host again after ${backJ} ms${cJ.ok && cM.ok ? '' : ' · ' + [...cJ.d, ...cM.d].slice(0, 3).join(' | ')}`);
  rep.ok(cM3.ok, 'the guest that was cut off mid-initial-sync finishes by itself after the host is back', cM3.ok ? `complete ${backM3} ms after the host returned` : `${cM3.d.total} files still missing/different after 20 s`);
  const txt = (rel) => g(rel) || '';
  const survived = txt(rels[61]).includes(dA) && txt(rels[62]).includes(dJ) && txt(rels[63]).includes(dA) && txt(rels[63]).includes(dJ);
  rep.ok(survived, 'edits made on both sides while the host was down all survive', `host-only file: ${txt(rels[61]).includes(dA)}, guest-only file: ${txt(rels[62]).includes(dJ)}, same file edited at both ends: host part ${txt(rels[63]).includes(dA)}, guest part ${txt(rels[63]).includes(dJ)}`);

  // ---------- the slow guest ----------
  const rs = await slowJoin;
  const cs = cK;
  slowPinging = false;
  rep.ok(rs.code === 0 && cs.ok, 'guest on a 3 s round-trip / 256 kbit/s link: join returns, the project arrives completely (host restart in between)', `CLI returned after ${rs.ms} ms (exit ${rs.code}, said: "${(rs.out.match(/Faili vēl ielādējas[^\n]*/) || [rs.out.trim().split('\n').pop()])[0].slice(0, 70)}"); ${slowAtKill} of ${FILES} files had arrived ${(slowAtKillMs / 1000).toFixed(1)} s after the join started (${(slowAtKill / (slowAtKillMs / 1000)).toFixed(0)} files/s), then the host was killed; identical to the host ${(backK / 1000).toFixed(1)} s after it returned${cs.ok ? '' : ' · missing/different: ' + cs.d.total}`);
  rep.ok(L.pct(slowPings, 0.95) < 20, 'slow guest: hook replies stay fast while 2,000 files trickle in', L.latLine(slowPings, 2));
  await L.sleep(1000); // let the link drain
  const crossing = async (tag) => {
    const m1 = `SLOW_TO_HOST_${tag}_${L.SEED}`; const m2 = `HOST_TO_SLOW_${tag}_${L.SEED}`;
    let t = Date.now();
    fs.appendFileSync(path.join(K, ...rels[50].split('/')), `// ${m1}\n`);
    const up = await L.waitFor(() => fs.readFileSync(pa(rels[50]), 'utf8').includes(m1), 12000, 20); const upMs = up ? Date.now() - t : Infinity;
    t = Date.now();
    fs.appendFileSync(pa(rels[51]), `// ${m2}\n`);
    const down = await L.waitFor(() => fs.readFileSync(path.join(K, ...rels[51].split('/')), 'utf8').includes(m2), 12000, 20); const downMs = down ? Date.now() - t : Infinity;
    return { upMs, downMs };
  };
  const quiet = await crossing('quiet');
  rep.ok(quiet.upMs < 4000 && quiet.downMs < 4000, 'slow guest: on a quiet link a live edit crosses in about one trip each way', `guest→host ${quiet.upMs} ms, host→guest ${quiet.downMs} ms (1.5 s one-way latency is the floor)`);
  // the rest of the team is busy: 3 sessions on the host and 3 on janis's machine make tool calls (20 hook calls/s in total)
  let chatter = true; let nChatter = 0; const dn0 = pxSlow.bytes[1];
  const tCh = Date.now();
  const talk = async (m, cwd, sid, i) => { await hook(m, cwd, 'UserPromptSubmit', sid, { prompt: `Garāks uzdevuma apraksts sesijai ${sid}: pārskati moduli ${i}, salabo validāciju un pievieno testus visām malām. `.repeat(4) }); while (chatter) { await hook(m, cwd, 'PreToolUse', sid, { tool_name: 'Read', tool_input: { file_path: path.join(cwd, ...rels[70 + i].split('/')) } }); nChatter++; await L.sleep(290); } };
  const talkers = []; for (let i = 0; i < 3; i++) { talkers.push(talk(host, A, `a-busy${i}`, i)); talkers.push(talk(janis, J, `j-busy${i}`, i + 3)); }
  await L.sleep(5000);
  const busy = await crossing('busy');
  chatter = false; await Promise.all(talkers);
  const chSecs = (Date.now() - tCh) / 1000;
  rep.ok(busy.downMs < 4000 && busy.upMs < 4000, 'slow guest: live edits are not held up by the team\'s session chatter (state/event broadcasts)', `while 6 other sessions made ${(nChatter / chSecs).toFixed(0)} tool calls/s: guest→host ${busy.upMs} ms, host→guest ${busy.downMs} ms; the hub pushed ${((pxSlow.bytes[1] - dn0) / 1024 / chSecs).toFixed(0)} KB/s of broadcasts at a guest whose link carries 32 KB/s`);

  // ---------- end ----------
  probe.close();
  await pxSlow.close(); await pxMid.close();
  const stops = await Promise.all([host, janis, marta, slow, bad].map((m) => run(m, ['stop'])));
  rep.ok(stops.every((s) => s.code === 0) && homes.every((h) => !fs.existsSync(path.join(h, 'agent.pid'))), '`kopa stop` on all five machines', `exit codes ${stops.map((s) => s.code).join('/')}`);
  const logs = homes.map((h) => { try { return fs.readFileSync(path.join(h, 'agent.log'), 'utf8'); } catch (_) { return ''; } }).join('\n');
  const exc = (logs.match(/uncaughtException|unhandledRejection|pieprasījuma kļūda/g) || []);
  rep.ok(exc.length === 0, 'no uncaught errors in any agent.log', exc.length ? `${exc.length} · ${(logs.split('\n').find((l) => /uncaughtException|unhandledRejection|pieprasījuma kļūda/.test(l)) || '').slice(0, 200)}` : '');
  L.rmTmp(tmp);
}

console.log(`sim-onboarding · seed ${L.SEED} · ${os.cpus().length} CPU(s)`);
main().then(() => { const code = rep.finish(); killAgents(); L.killAllChildren(); process.exit(code); }, (e) => { console.error(e); rep.finish(); killAgents(); L.killAllChildren(); process.exit(1); });
