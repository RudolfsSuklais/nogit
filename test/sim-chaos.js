'use strict';
// sim-chaos: 3 people (anna = host side, janis behind a fault-injecting proxy, marta = bystander), a light
// background load of 2 sessions each, and one chaos phase after another. After every phase the writers pause and
// the same assertions run: every folder byte-identical to the hub, no token (edit) lost, no conflict markers.
// Run: node test/sim-chaos.js      SIM_SEED=n   SIM_ONLY=offline,crlf (phase names)   SIM_KEEP=1 (keep temp dir)
const fs = require('fs');
const path = require('path');
const L = require('./sim-lib');

const rep = new L.Report('sim-chaos');
const rnd = L.makeRng(L.SEED);
const ONLY = process.env.SIM_ONLY ? new Set(process.env.SIM_ONLY.split(',')) : null;
const TOKEN = 'chaostok';

const tokens = new Map(); // token -> {phase, rel, who, special}
let tokSeq = 0;
function tok(who, phase, rel, special) {
  const t = `tk_${who[0]}x${phase.replace(/[^a-z0-9]/g, '').slice(0, 6)}_${String(++tokSeq).padStart(5, '0')}`;
  tokens.set(t, { phase, rel, who, special: !!special, lost: false });
  return t;
}
const lines = (n, tag, eol = '\n') => Array.from({ length: n }, (_, i) => `L${String(i + 1).padStart(2, '0')} ${tag} ${'.'.repeat(20)}`).join(eol) + eol;
function appendToLine(text, lineNo, token) {
  if (text == null) return null;
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const ls = text.split(eol);
  const i = ls.findIndex((l) => l.startsWith(`L${String(lineNo).padStart(2, '0')} `));
  if (i < 0) return null;
  ls[i] = `${ls[i]} ${token}`;
  return ls.join(eol);
}
const eolStyle = (buf) => {
  const s = buf.toString('latin1'); const crlf = (s.match(/\r\n/g) || []).length; const lf = (s.match(/\n/g) || []).length - crlf;
  return crlf && lf ? `mixed (${crlf} CRLF / ${lf} LF)` : crlf ? 'CRLF' : 'LF';
};

async function main() {
  const tmp = L.mkTmp('kopa-sim-chaos-');
  const mock = await L.startMockAI({ rnd: rnd.fork(5), mergeMs: [120, 300], analyzeMs: [40, 100] });
  const hubPort = await L.freePort();
  const hubData = path.join(tmp, 'hubdata');
  const startHub = () => L.startHub({ port: hubPort, data: hubData, token: TOKEN, project: 'chaos', env: mock.env });
  let hub = await startHub();
  const hubs = [hub];
  const proxyJ = await new L.Proxy({ target: hubPort, delayMs: 15 }).listen();
  const mk = async (name, port) => {
    const root = path.join(tmp, name); fs.mkdirSync(root, { recursive: true });
    return new L.Person({ name, root, hubUrl: `http://127.0.0.1:${port}`, token: TOKEN, hookPort: await L.freePort() });
  };
  const anna = await mk('anna', hubPort); const janis = await mk('janis', proxyJ.port); const marta = await mk('marta', hubPort);
  const people = [anna, janis, marta];
  const probe = new L.Probe(hubPort, TOKEN);
  const quarantine = new Set();
  const skip = (rel) => L.neverSync(rel) || quarantine.has(rel) || [...quarantine].some((q) => q.endsWith('/') && rel.startsWith(q));

  // ---------- project + fixtures (seeded by anna) ----------
  const layout = L.makeProject(anna.root, { files: 60, sessions: 6, regionFiles: 4, lineFiles: 2 });
  const fx = (rel, content) => anna.write(rel, content);
  for (let i = 0; i < 100; i++) fx(`bulk/dirA/f${String(i).padStart(3, '0')}.txt`, lines(6, `bulk${i}`));
  for (let i = 0; i < 40; i++) fx(`k1/f${i}.txt`, lines(8, `k1-${i}`));
  for (let i = 0; i < 5; i++) fx(`k1/shared${i}.txt`, lines(30, `k1s${i}`));
  for (let i = 0; i < 3; i++) fx(`k1/del${i}.txt`, lines(4, `del${i}`));
  for (let i = 0; i < 3; i++) { fx(`hubr/a${i}.txt`, lines(10, `ha${i}`)); fx(`hubr/j${i}.txt`, lines(10, `hj${i}`)); }
  fx('hubr/shared.txt', lines(30, 'hs'));
  for (let i = 0; i < 5; i++) fx(`hubk/f${i}.txt`, lines(10, `hk${i}`));
  for (const n of ['x', 'y', 'd1', 'd2', 'r35']) fx(`off/${n}.txt`, lines(30, n));
  for (let i = 0; i < 3; i++) { fx(`off/own-a${i}.txt`, lines(10, `oa${i}`)); fx(`off/own-j${i}.txt`, lines(10, `oj${i}`)); }
  for (let i = 0; i < 20; i++) fx(`dve/f${i}.txt`, lines(10, `dve${i}`));
  fx('rapid/q.txt', 'rapid save -1\n'); fx('rapid/both.txt', lines(30, 'both'));
  fx('big/grow.txt', lines(12000, 'grow'));
  fx('eol/e1.txt', lines(20, 'e1', '\r\n')); fx('eol/e2.txt', lines(20, 'e2', '\r\n')); fx('eol/e3.txt', lines(20, 'e3', '\n'));
  fx('torn/w.txt', lines(60, 'torn'));
  fx('swap/x/a.txt', 'file inside directory x\n'); fx('swap/y', 'plain file y\n');
  const fixtureCount = L.walkTree(anna.root).size;

  let t0 = Date.now();
  await anna.start();
  await L.waitFor(() => probe.live().size >= fixtureCount, 15000, 20);
  await Promise.all([janis.start(), marta.start()]);
  const settle = (timeout = 8000) => L.converge({ people, probe, timeout, mock, skip });
  const c0 = await settle(15000);
  rep.ok(c0.ok, 'setup: 3 folders identical to hub', `${fixtureCount} files in ${Date.now() - t0} ms${c0.ok ? '' : ' · ' + c0.diffs.slice(0, 3).join(' | ')}`);

  // ---------- background load ----------
  const bg = { stop: false, pause: false, active: 0, n: 0 };
  async function bgSession(person, pi, si) {
    const g = pi * 2 + si; const r = rnd.fork(100 + g); const sid = `${person.name}-s${si + 1}`;
    const own = layout.own.filter((_, i) => i % 6 === g);
    await person.hook('SessionStart', sid, { source: 'startup' });
    while (!bg.stop) {
      if (bg.pause) { await L.sleep(15); continue; }
      bg.active++;
      try {
        const roll = r(); const kind = roll < 0.6 ? 'own' : roll < 0.9 ? 'region' : 'line';
        const rel = kind === 'own' ? r.pick(own) : kind === 'region' ? r.pick(layout.region) : r.pick(layout.line);
        const abs = person.abs(rel);
        await person.hook('UserPromptSubmit', sid, { prompt: `fona darbs ${rel}` });
        const viaHooks = r.chance(0.7);
        if (viaHooks) await person.hook('PreToolUse', sid, { tool_name: 'Edit', tool_input: { file_path: abs } });
        const token = tok(person.name, 'bg', rel);
        const text = person.read(rel);
        const next = kind === 'own' ? L.edits.own(text, token, r) : kind === 'region' ? L.edits.region(text, token, g) : L.edits.line(text, token);
        if (next == null) tokens.delete(token);
        else { fs.writeFileSync(abs, next); bg.n++; if (viaHooks) await person.hook('PostToolUse', sid, { tool_name: 'Edit', tool_input: { file_path: abs }, tool_response: {} }); }
        await person.hook('Stop', sid, {});
      } finally { bg.active--; }
      await L.sleep(r.int(250, 800));
    }
  }
  const bgLoops = [];
  people.forEach((p, pi) => { for (let si = 0; si < 2; si++) bgLoops.push(bgSession(p, pi, si)); });
  const quiesce = async () => { bg.pause = true; await L.waitFor(() => bg.active === 0, 4000, 5); };

  // ---------- checkpoint: the assertions that follow every phase ----------
  const phaseStats = [];
  async function checkpoint(name, { timeout = 7000 } = {}) {
    await quiesce();
    const hook0 = people.map((p) => p.hookMs.length);
    const conv = await L.converge({ people, probe, timeout, mock, skip });
    const hubFiles = conv.hubFiles || (await probe.fetchAll()) || new Map();
    const have = L.allTokens(hubFiles);
    const lost = [];
    for (const [t, e] of tokens) if (!e.lost && !have.has(t)) { e.lost = true; if (!e.special) lost.push(`${t}(${e.who} ${e.rel})`); }
    const marked = [...hubFiles].filter(([p, b]) => !skip(p) && L.MARKER_RE.test(b.toString('utf8'))).map(([p]) => p);
    rep.ok(conv.ok && marked.length === 0, `${name}: all folders identical to the hub, no conflict markers`,
      conv.ok ? `converged ${conv.ms} ms after writers paused${marked.length ? ' · MARKERS in ' + marked.slice(0, 3).join(', ') : ''}` : `${conv.diffs.total || conv.diffs.length} path(s) differ · ` + conv.diffs.slice(0, 4).join(' | '));
    rep.ok(lost.length === 0, `${name}: no lost edit`, lost.length ? `${lost.length} lost: ${lost.slice(0, 5).join(', ')}` : `${tokens.size} tokens accounted for`);
    if (!conv.ok && conv.trees) { // keep later phases meaningful: stop comparing paths that already diverged
      const names = Object.keys(conv.trees); const all = new Set(); for (const n of names) for (const k of conv.trees[n].keys()) all.add(k);
      for (const rel of all) if (new Set(names.map((n) => (conv.trees[n].get(rel) || {}).hash)).size > 1) quarantine.add(rel);
    }
    phaseStats.push({ name, ms: conv.ms, ok: conv.ok });
    void hook0;
    bg.pause = false;
    return { conv, hubFiles, have };
  }
  const want = (n) => !ONLY || ONLY.has(n);
  const everywhere = (rel, pred) => people.every((p) => { const b = p.readBuf(rel); return pred(b, p); });
  const session = (p) => `${p.name}-x`;
  const editVia = async (p, rel, lineNo, token) => {
    const next = appendToLine(p.read(rel), lineNo, token);
    if (next == null) return false;
    fs.writeFileSync(p.abs(rel), next);
    await p.hook('PostToolUse', session(p), { tool_name: 'Edit', tool_input: { file_path: p.abs(rel) }, tool_response: {} });
    return true;
  };
  const edit = (p, rel, lineNo, token) => { const next = appendToLine(p.read(rel), lineNo, token); if (next == null) return false; fs.writeFileSync(p.abs(rel), next); return true; };

  await L.sleep(500); // let sync-state.json of every daemon reach disk before the chaos starts

  // =====================================================================================================
  if (want('agentkill')) {
    const ph = 'agent kill -9 mid-write + restart';
    for (let i = 0; i < 40; i++) anna.write(`k1/f${i}.txt`, lines(8, `k1-${i}-v2`) + tok('anna', 'kill', `k1/f${i}.txt`) + '\n');
    await L.sleep(rnd.int(5, 45));
    await janis.kill9(); // janis is in the middle of receiving / writing those 40 files
    for (let i = 0; i < 5; i++) { edit(janis, `k1/shared${i}.txt`, 5, tok('janis', 'kill', `k1/shared${i}.txt`)); edit(anna, `k1/shared${i}.txt`, 25, tok('anna', 'kill', `k1/shared${i}.txt`)); }
    fs.unlinkSync(anna.abs('k1/del0.txt')); fs.unlinkSync(anna.abs('k1/del1.txt')); fs.unlinkSync(janis.abs('k1/del2.txt'));
    janis.write('k1/new-j.txt', `made while the agent was dead ${tok('janis', 'kill', 'k1/new-j.txt')}\n`);
    await L.sleep(800);
    const tR = Date.now();
    await janis.start();
    const cp = await checkpoint(ph);
    const gone = ['k1/del0.txt', 'k1/del1.txt', 'k1/del2.txt'].filter((r) => people.some((p) => p.exists(r)));
    rep.ok(gone.length === 0 && anna.exists('k1/new-j.txt'), `${ph}: deletes made on both sides while the agent was dead are applied`, gone.length ? `still present: ${gone.join(', ')}` : `back in sync ${Date.now() - tR} ms after restart (${cp.conv.ms} ms converge)`);
  }

  // =====================================================================================================
  if (want('hubrestart')) {
    const ph = 'hub restart (graceful, same data dir) mid-traffic';
    await hub.close();
    for (let i = 0; i < 3; i++) { edit(anna, `hubr/a${i}.txt`, 4, tok('anna', 'hubr', `hubr/a${i}.txt`)); edit(janis, `hubr/j${i}.txt`, 4, tok('janis', 'hubr', `hubr/j${i}.txt`)); }
    edit(anna, 'hubr/shared.txt', 3, tok('anna', 'hubr', 'hubr/shared.txt')); edit(janis, 'hubr/shared.txt', 20, tok('janis', 'hubr', 'hubr/shared.txt')); edit(marta, 'hubr/shared.txt', 28, tok('marta', 'hubr', 'hubr/shared.txt'));
    const hk = await anna.hook('PreToolUse', session(anna), { tool_name: 'Edit', tool_input: { file_path: anna.abs('hubr/a0.txt') } });
    await L.sleep(800);
    const tR = Date.now();
    hub = await startHub(); hubs.push(hub);
    const back = await L.waitFor(async () => (await Promise.all(people.map((p) => p.stats()))).every((s) => s && s.welcomed), 8000, 30);
    rep.ok(!!back && hk.status === 200 && hk.ms < 50 && L.decisionOf(hk) == null, `${ph}: hooks fail open while the hub is down, agents reconnect by themselves`, `hook ${hk.ms.toFixed(1)} ms; all 3 agents back ${Date.now() - tR} ms after the hub`);
    await checkpoint(ph);
  }

  // =====================================================================================================
  if (want('hubkill')) {
    const ph = 'hub kill -9 + restart';
    await quiesce(); await settle(); await L.sleep(800); // nothing pending on the hub: its debounced persist timer is idle
    const toks = [];
    for (let i = 0; i < 5; i++) { const t = tok('anna', 'hubkill', `hubk/f${i}.txt`, true); toks.push(t); await editVia(anna, `hubk/f${i}.txt`, 5, t); }
    const tW = Date.now();
    const reached = await L.waitFor(() => toks.every((t, i) => [janis, marta].every((p) => (p.read(`hubk/f${i}.txt`) || '').includes(t))), 3000, 2);
    const reachMs = Date.now() - tW;
    await hub.kill9(); // host machine dies: the edits are already on all three disks and were acked by the hub
    await L.sleep(300);
    hub = await startHub(); hubs.push(hub);
    await checkpoint(ph);
    const survive = toks.map((t, i) => people.filter((p) => (p.read(`hubk/f${i}.txt`) || '').includes(t)).length);
    rep.ok(!!reached && survive.every((n) => n === 3), `${ph}: edits that had already reached every disk survive a hub crash`,
      `${toks.length} edits were on all 3 disks ${reachMs} ms after saving, hub killed right after; afterwards on [${survive.join(',')}] of 3 disks (0 = reverted everywhere, including the author's own file)`);
  }

  // =====================================================================================================
  if (want('offline')) {
    const ph = 'janis offline 5 s, both sides edit';
    await settle();
    const v0 = (probe.manifest.get('off/r35.txt') || {}).version || 0;
    proxyJ.cut();
    const tCut = Date.now();
    mock.failFor = (p) => p === 'off/r35.txt'; // for this one file the AI is "overloaded": shows what the 3-way merge alone does
    for (let i = 0; i < 3; i++) { edit(janis, `off/own-j${i}.txt`, 2, tok('janis', 'off', `off/own-j${i}.txt`)); await editVia(anna, `off/own-a${i}.txt`, 2, tok('anna', 'off', `off/own-a${i}.txt`)); }
    edit(janis, 'off/x.txt', 3, tok('janis', 'off', 'off/x.txt')); await editVia(anna, 'off/x.txt', 20, tok('anna', 'off', 'off/x.txt')); // same file, different lines
    edit(janis, 'off/y.txt', 8, tok('janis', 'off', 'off/y.txt')); await editVia(anna, 'off/y.txt', 8, tok('anna', 'off', 'off/y.txt')); // same line
    fs.unlinkSync(janis.abs('off/d1.txt')); const tD1 = tok('anna', 'off', 'off/d1.txt'); await editVia(anna, 'off/d1.txt', 4, tD1); // janis deletes, anna edits
    const tD2 = tok('janis', 'off', 'off/d2.txt'); edit(janis, 'off/d2.txt', 4, tD2); fs.unlinkSync(anna.abs('off/d2.txt')); // anna deletes, janis edits
    const tN1j = tok('janis', 'offn1', 'off/n1.txt', true); const tN1a = tok('anna', 'offn1', 'off/n1.txt', true);
    janis.write('off/n1.txt', `created offline by janis ${tN1j}\n`); anna.write('off/n1.txt', `created online by anna ${tN1a}\n`);
    const r35 = [tok('janis', 'off35', 'off/r35.txt', true)];
    edit(janis, 'off/r35.txt', 3, r35[0]);
    for (let i = 0; i < 35; i++) { // 35 separate saves = 35 hub versions: wait for each one to be accepted
      const t = tok('anna', 'off35', 'off/r35.txt', true); r35.push(t);
      const vb = (probe.manifest.get('off/r35.txt') || {}).version || 0;
      await editVia(anna, 'off/r35.txt', 25, t);
      await L.waitFor(() => ((probe.manifest.get('off/r35.txt') || {}).version || 0) > vb, 400, 3);
    }
    const hk = await janis.hook('PreToolUse', session(janis), { tool_name: 'Edit', tool_input: { file_path: janis.abs('off/x.txt') } });
    await L.sleep(Math.max(0, 5000 - (Date.now() - tCut)));
    const v1 = (probe.manifest.get('off/r35.txt') || {}).version || 0;
    proxyJ.resume();
    const tR = Date.now();
    const back = await L.waitFor(async () => { const s = await janis.stats(); return s && s.welcomed; }, 8000, 20);
    const backMs = Date.now() - tR;
    const cp = await checkpoint(ph, { timeout: 10000 });
    mock.failFor = null;
    rep.ok(!!back && hk.status === 200 && hk.ms < 50, `${ph}: hooks answer while offline, agent reconnects`, `hook ${hk.ms.toFixed(1)} ms offline; reconnected ${backMs} ms after the link came back; everything merged after ${cp.conv.ms} ms`);
    rep.ok(everywhere('off/d1.txt', (b) => b && b.includes(tD1)) && everywhere('off/d2.txt', (b) => b && b.includes(tD2)), `${ph}: delete vs edit across the offline gap → the edit wins on every disk`,
      `d1 (janis deleted, anna edited): ${people.map((p) => (p.exists('off/d1.txt') ? 'kept' : 'gone')).join('/')} · d2 (anna deleted, janis edited): ${people.map((p) => (p.exists('off/d2.txt') ? 'kept' : 'gone')).join('/')}`);
    const n1 = (cp.hubFiles.get('off/n1.txt') || '').toString();
    const n1Backup = [...L.walkTree(path.join(janis.root, '.kopa'), { skip: null, withBuf: true })].some(([k, v]) => k.startsWith('backup/') && v.buf.includes(tN1j));
    rep.ok(n1.includes(tN1j) && n1.includes(tN1a), `${ph}: a new file created with the same name on both sides during the gap keeps both contents`, `hub version contains anna's text: ${n1.includes(tN1a)}, janis's text: ${n1.includes(tN1j)}; janis's version ${n1Backup ? 'was moved to his .kopa/backup/ (not merged, nobody is told)' : 'is in no backup either'}`);
    const final35 = L.tokensIn((cp.hubFiles.get('off/r35.txt') || '').toString());
    const lost35 = r35.filter((t) => !final35.has(t));
    const ev35 = probe.events.filter((e) => e.path === 'off/r35.txt' && ['ai_merge', 'merge_lost', 'merge'].includes(e.kind)).map((e) => e.kind);
    rep.ok(lost35.length === 0 && !ev35.includes('merge_lost'), `${ph}: an offline edit still merges cleanly after the file moved on ${v1 - v0} versions (different lines, AI unavailable)`,
      `1 offline edit on line 3 + 35 online edits on line 25: ${lost35.length} of 36 lost; hub events for the file: ${ev35.join(',') || 'none'}; mock AI merge calls refused: ${mock.calls.failed || 0}`);
  }

  // =====================================================================================================
  if (want('delvsedit')) {
    const ph = 'delete vs edit races (online)';
    const tk = [];
    for (let i = 0; i < 20; i++) {
      const rel = `dve/f${i}.txt`; const [del, ed] = i % 2 ? [janis, anna] : [anna, janis];
      const t = tok(ed.name, 'dve', rel); tk.push(t);
      fs.unlinkSync(del.abs(rel));
      if (i % 4 >= 2) await L.sleep(rnd.int(10, 60)); // delete already on its way / already applied
      const text = ed.read(rel);
      if (text == null) { ed.write(rel, lines(10, `dve${i}`)); } // the delete got there first: the "editor" re-creates the file it had open
      edit(ed, rel, 5, t);
      if (i % 3 === 0) await ed.hook('PostToolUse', session(ed), { tool_name: 'Edit', tool_input: { file_path: ed.abs(rel) }, tool_response: {} });
    }
    await checkpoint(ph);
    const missing = []; for (let i = 0; i < 20; i++) if (!everywhere(`dve/f${i}.txt`, (b) => b && b.includes(tk[i]))) missing.push(i);
    rep.ok(missing.length === 0, `${ph}: the edited file exists with the edit on every disk`, missing.length ? `not everywhere: f${missing.join(', f')}` : '20 of 20');
  }

  // =====================================================================================================
  if (want('rename')) {
    const ph = 'rename a 100-file directory while the other side edits inside';
    const tk = [];
    fs.renameSync(anna.abs('bulk/dirA'), anna.abs('bulk/dirB'));
    for (let i = 0; i < 10; i++) { const rel = `bulk/dirA/f${String(i).padStart(3, '0')}.txt`; const t = tok('janis', 'rename', rel); if (edit(janis, rel, 3, t)) tk.push(t); else tokens.delete(t); }
    await L.sleep(150);
    for (let i = 10; i < 15; i++) { const rel = `bulk/dirA/f${String(i).padStart(3, '0')}.txt`; const t = tok('janis', 'rename', rel); if (edit(janis, rel, 3, t)) tk.push(t); else tokens.delete(t); }
    const cp = await checkpoint(ph, { timeout: 10000 });
    const inB = people.map((p) => L.walkTree(path.join(p.root, 'bulk', 'dirB')).size);
    const inA = [...cp.hubFiles.keys()].filter((p) => p.startsWith('bulk/dirA/')).length;
    const tokInB = tk.filter((t) => [...cp.hubFiles].some(([p, b]) => p.startsWith('bulk/dirB/') && b.includes(t))).length;
    rep.ok(inB.every((n) => n === 100), `${ph}: the renamed directory is complete everywhere`, `files in bulk/dirB per machine: ${inB.join('/')}`);
    rep.info(`${ph}: where the ${tk.length} concurrent edits ended up`, `${tokInB} followed the rename into dirB; ${inA} file(s) re-appeared under the old name bulk/dirA (kopa has no rename: delete + add)`);
  }

  // =====================================================================================================
  if (want('rapid')) {
    const ph = 'rapid saves (10 writes 3 ms apart)';
    let content = '';
    for (let k = 0; k < 10; k++) { content = `rapid save ${k}\n` + content + tok('anna', 'rapid', 'rapid/q.txt') + '\n'; fs.writeFileSync(anna.abs('rapid/q.txt'), content); await L.sleep(3); }
    const tL = Date.now();
    const got = await L.waitFor(() => [janis, marta].every((p) => p.read('rapid/q.txt') === content), 5000, 2);
    const lat = Date.now() - tL;
    for (let k = 0; k < 10; k++) { edit(anna, 'rapid/both.txt', 3, tok('anna', 'rapid', 'rapid/both.txt')); edit(janis, 'rapid/both.txt', 20, tok('janis', 'rapid', 'rapid/both.txt')); await L.sleep(3); }
    await checkpoint(ph);
    rep.ok(!!got && everywhere('rapid/q.txt', (b) => b && b.toString() === content), `${ph}: the last save wins everywhere`, got ? `final content on the other two disks ${lat} ms after the last write` : 'final content never arrived');
  }

  // =====================================================================================================
  if (want('big')) {
    const ph = 'big file (4 MB) + binary';
    const bigLines = []; for (let i = 0; i < 50000; i++) bigLines.push(`L${String(i).padStart(5, '0')} ${'abcdefghij'.repeat(7)}`);
    const big = bigLines.join('\n') + '\n';
    await hub.stats();
    let t = Date.now();
    anna.write('big/big.txt', big);
    const h = L.sha1(Buffer.from(big));
    const pings = []; let pinging = true;
    (async () => { while (pinging) { const r = await janis.hook('PreToolUse', session(janis), { tool_name: 'Read', tool_input: { file_path: janis.abs('rapid/q.txt') } }); pings.push(r.ms); await L.sleep(15); } })();
    const arrived = await L.waitFor(() => [janis, marta].every((p) => { const b = p.readBuf('big/big.txt'); return b && b.length === big.length && L.sha1(b) === h; }), 15000, 25);
    const bigMs = Date.now() - t;
    await settle(6000);
    // concurrent edits far apart in the 4 MB file -> 3-way merge of 50,000 lines on the hub
    const ta = tok('anna', 'big', 'big/big.txt'); const tj = tok('janis', 'big', 'big/big.txt');
    const put = (p, lineIdx, token) => { const ls = p.read('big/big.txt').split('\n'); ls[lineIdx] += ' ' + token; fs.writeFileSync(p.abs('big/big.txt'), ls.join('\n')); };
    t = Date.now();
    put(anna, 40000, ta); put(janis, 100, tj);
    const merged = await L.waitFor(() => { const s = marta.read('big/big.txt') || ''; return s.includes(ta) && s.includes(tj); }, 20000, 25);
    const mergeMs = Date.now() - t;
    pinging = false;
    const hs = await hub.stats();
    rep.ok(!!arrived && !!merged, `${ph}: 4 MB text file syncs and merges`, `first sync to 2 peers ${bigMs} ms; two edits 40,000 lines apart merged on the third disk after ${mergeMs} ms; hub event loop blocked up to ${hs ? hs.lagMax : '?'} ms; hook replies on the receiving machine meanwhile ${L.latLine(pings, 1)}`);
    // binary: last writer wins, must still converge
    const bin = (seed) => { const b = Buffer.alloc(1024 * 1024); const r = L.makeRng(seed); for (let i = 0; i < b.length; i += 4) b.writeUInt32LE((r() * 4294967296) >>> 0, i); b[10] = 0; b[5000] = 0; return b; };
    anna.write('big/blob.bin', bin(L.SEED + 1));
    await L.waitFor(() => janis.exists('big/blob.bin'), 5000, 10);
    await L.sleep(150);
    fs.writeFileSync(anna.abs('big/blob.bin'), bin(L.SEED + 2)); fs.writeFileSync(janis.abs('big/blob.bin'), bin(L.SEED + 3));
    // a synced file that outgrows the 5 MB limit on one machine, then is edited on another
    const tg = tok('anna', 'grow', 'big/grow.txt', true); const tgj = tok('janis', 'grow', 'big/grow.txt', true);
    fs.appendFileSync(anna.abs('big/grow.txt'), ('x'.repeat(99) + '\n').repeat(56000) + `anna's unsynced work ${tg}\n`);
    await L.sleep(400);
    edit(janis, 'big/grow.txt', 5, tgj);
    await L.sleep(1000);
    const annaGrow = anna.readBuf('big/grow.txt');
    const kept = annaGrow && annaGrow.includes(tg);
    const backups = L.walkTree(path.join(anna.root, '.kopa'), { skip: null }); const hasBackup = [...backups.keys()].some((k) => k.includes('grow.txt'));
    rep.ok(kept || hasBackup, `${ph}: a file that outgrew the 5 MB sync limit is not silently overwritten by a remote edit`,
      `anna's copy grew past the 5 MB limit (so it is no longer synced), then janis changed one line: anna's file is now ${(annaGrow ? annaGrow.length / 1048576 : 0).toFixed(1)} MB, her additions ${kept ? 'kept' : 'GONE'}, backup under .kopa/: ${hasBackup ? 'yes' : 'none'}`);
    quarantine.add('big/grow.txt');
    for (const p of people) { try { fs.unlinkSync(p.abs('big/grow.txt')); } catch (_) {} }
    await checkpoint(ph, { timeout: 9000 });
  }

  // =====================================================================================================
  if (want('crossed')) {
    const ph = 'crossed conflicting saves, no AI (last writer wins)';
    for (let i = 0; i < 4; i++) anna.write(`crossed/t${i}.txt`, lines(12, `cr${i}`));
    const blob = (seed) => { const b = Buffer.alloc(200 * 1024); const r = L.makeRng(seed); for (let i = 0; i < b.length; i += 4) b.writeUInt32LE((r() * 4294967296) >>> 0, i); b[3] = 0; return b; };
    anna.write('crossed/logo.bin', blob(L.SEED + 10));
    await settle();
    mock.failFor = (p) => p.startsWith('crossed/'); // AI unavailable -> the hub falls back to "last writer wins"
    for (let i = 0; i < 4; i++) { // both change the SAME line in the same instant; the two saves cross on the network
      fs.writeFileSync(anna.abs(`crossed/t${i}.txt`), anna.read(`crossed/t${i}.txt`).replace(/^L06 .*$/m, `L06 anna's wording ${i}`));
      fs.writeFileSync(janis.abs(`crossed/t${i}.txt`), janis.read(`crossed/t${i}.txt`).replace(/^L06 .*$/m, `L06 janis's wording ${i}`));
    }
    fs.writeFileSync(anna.abs('crossed/logo.bin'), blob(L.SEED + 11)); fs.writeFileSync(janis.abs('crossed/logo.bin'), blob(L.SEED + 12));
    await L.sleep(1500);
    const st = await Promise.all(people.map((p) => p.stats()));
    const names = ['crossed/t0.txt', 'crossed/t1.txt', 'crossed/t2.txt', 'crossed/t3.txt', 'crossed/logo.bin'];
    const hubNow = (await probe.fetchAll()) || new Map();
    const bad = names.map((rel) => { const hh = L.sha1(hubNow.get(rel) || Buffer.alloc(0)); const off = people.filter((p) => L.sha1(p.readBuf(rel) || Buffer.alloc(0)) !== hh).map((p) => p.name); return off.length ? `${rel.split('/').pop()}: ${off.join('+')} differ from the hub` : null; }).filter(Boolean);
    rep.ok(bad.length === 0, `${ph}: every disk ends with the hub's version`, bad.length ? `${bad.length}/5 files stay different with every agent idle (${st.every((x) => x && x.idle)}), ${probe.count('merge_lost')} merge_lost so far · ${bad.join(' | ')}` : '4 text files + 1 binary identical everywhere');
    mock.failFor = null;
    for (const rel of names) quarantine.add(rel);
    await checkpoint(ph);
  }

  // =====================================================================================================
  if (want('samename')) {
    const ph = 'same new file name on two machines at once';
    const ai0 = mock.calls.merge; const pairs = [];
    for (let i = 0; i < 5; i++) {
      const rel = `clash/c${i}.txt`; const a = tok('anna', 'clash', rel); const j = tok('janis', 'clash', rel); pairs.push([rel, a, j]);
      anna.write(rel, `anna's version of file ${i}\nalpha ${a}\n`); janis.write(rel, `janis's version of file ${i}\nbeta ${j}\n`);
    }
    await checkpoint(ph);
    const both = pairs.filter(([rel, a, j]) => everywhere(rel, (b) => b && b.includes(a) && b.includes(j))).length;
    rep.ok(both === 5, `${ph}: both contents survive (AI merge, no common base)`, `${both}/5 files contain both sides; AI merge calls ${mock.calls.merge - ai0}; merge_lost so far ${probe.count('merge_lost')}`);
  }

  // =====================================================================================================
  if (want('crlf')) {
    const ph = 'CRLF vs LF';
    await settle();
    const a1 = tok('anna', 'eol', 'eol/e1.txt'); const j1 = tok('janis', 'eol', 'eol/e1.txt');
    edit(anna, 'eol/e1.txt', 3, a1); edit(janis, 'eol/e1.txt', 15, j1); // CRLF file, different lines, both keep CRLF
    const a2 = tok('anna', 'eol', 'eol/e2.txt'); const j2 = tok('janis', 'eol', 'eol/e2.txt');
    edit(anna, 'eol/e2.txt', 8, a2); edit(janis, 'eol/e2.txt', 8, j2); // CRLF file, same line -> AI merge
    const a3 = tok('anna', 'eol', 'eol/e3.txt'); const j3 = tok('janis', 'eol', 'eol/e3.txt');
    fs.writeFileSync(anna.abs('eol/e3.txt'), appendToLine(anna.read('eol/e3.txt'), 3, a3).replace(/\n/g, '\r\n')); // anna's editor saves the LF file as CRLF
    edit(janis, 'eol/e3.txt', 15, j3); // janis keeps LF and edits another line
    const cp = await checkpoint(ph);
    const s1 = eolStyle(cp.hubFiles.get('eol/e1.txt') || Buffer.alloc(0)); const s2 = eolStyle(cp.hubFiles.get('eol/e2.txt') || Buffer.alloc(0)); const s3 = eolStyle(cp.hubFiles.get('eol/e3.txt') || Buffer.alloc(0));
    const has = (rel, ...t) => t.every((x) => (cp.hubFiles.get(rel) || '').includes(x));
    rep.ok(s1 === 'CRLF' && has('eol/e1.txt', a1, j1), `${ph}: CRLF file, edits on different lines → merged, still CRLF`, `result ${s1}`);
    rep.ok(s2 === 'CRLF' && has('eol/e2.txt', a2, j2), `${ph}: CRLF file, same-line conflict (AI merge) → still CRLF, not converted`, `result ${s2}; both edits present: ${has('eol/e2.txt', a2, j2)} (the mock AI answers with LF only, as LLM output normally does)`);
    const ev3 = probe.events.filter((e) => e.path === 'eol/e3.txt' && ['ai_merge', 'merge', 'merge_lost'].includes(e.kind)).map((e) => e.kind);
    rep.ok(has('eol/e3.txt', a3, j3) && !ev3.includes('ai_merge') && !ev3.includes('merge_lost'), `${ph}: one side re-saves the file as CRLF, the other edits a different line → plain 3-way merge`, `both edits present: ${has('eol/e3.txt', a3, j3)}; result ${s3}; hub needed: ${ev3.join(',') || 'nothing'} (every line differs by its line ending, so the 3-way merge sees a whole-file conflict)`);
    // each side's editor keeps normalising on save: kopa itself must not add any version of its own
    const n0 = probe.updates.filter((u) => u.path === 'eol/e3.txt').length;
    for (let k = 0; k < 3; k++) {
      const cur = anna.read('eol/e3.txt').replace(/\r\n/g, '\n');
      fs.writeFileSync(anna.abs('eol/e3.txt'), cur.replace(/\n/g, '\r\n')); await L.waitFor(() => (janis.read('eol/e3.txt') || '').includes('\r\n'), 3000, 5);
      fs.writeFileSync(janis.abs('eol/e3.txt'), cur); await L.waitFor(() => !(anna.read('eol/e3.txt') || '\r\n').includes('\r\n'), 3000, 5);
    }
    await L.sleep(1200);
    const bumps = probe.updates.filter((u) => u.path === 'eol/e3.txt').length - n0;
    rep.ok(bumps <= 6 && everywhere('eol/e3.txt', (b) => b && !b.includes('\r\n')), `${ph}: no flip-flop — 6 alternating CRLF/LF saves give at most 6 versions and then silence`, `${bumps} version bumps, final style ${eolStyle(anna.readBuf('eol/e3.txt') || Buffer.alloc(0))}`);
  }

  // =====================================================================================================
  if (want('ignored')) {
    const ph = 'ignored files';
    const secret = `SECRET_${L.SEED}_dontleak`;
    const priv = ['.env', '.env.local', 'apps/web/.env', 'node_modules/pkg/index.js', 'apps/web/node_modules/x/y.js', '.git/HEAD', '.git/objects/ab/cdef', 'dist/out.js', 'debug.log'];
    for (const rel of priv) anna.write(rel, `${secret} ${rel}\n`);
    janis.write('.env', 'JANIS_OWN=1\n');
    for (const rel of priv.slice(0, 4)) { // Claude edits them through the hook path too
      await anna.hook('PreToolUse', session(anna), { tool_name: 'Write', tool_input: { file_path: anna.abs(rel) } });
      anna.write(rel, `${secret} ${rel} v2\n`);
      await anna.hook('PostToolUse', session(anna), { tool_name: 'Write', tool_input: { file_path: anna.abs(rel) }, tool_response: {} });
    }
    // a rule added to .kopaignore while everything is running
    fs.appendFileSync(anna.abs('.kopaignore'), 'private/\n*.pem\n');
    await L.waitFor(() => (marta.read('.kopaignore') || '').includes('*.pem'), 3000, 10);
    await L.sleep(300);
    anna.write('private/notes.txt', `${secret} private notes\n`); anna.write('server.pem', `${secret} pem\n`);
    await L.sleep(1000);
    const hubFiles = (await probe.fetchAll()) || new Map();
    const leak = (rels) => {
      const out = [];
      for (const rel of rels) {
        if (hubFiles.has(rel)) out.push(`${rel}@hub`);
        if (fs.existsSync(path.join(hubData, 'files', ...rel.split('/')))) out.push(`${rel}@hub-disk`);
        for (const p of [janis, marta]) { const b = p.read(rel); if (b && b.includes(secret)) out.push(`${rel}@${p.name}`); }
      }
      return out;
    };
    const l1 = leak(priv);
    const inEvents = probe.events.some((e) => JSON.stringify(e).includes(secret));
    rep.ok(l1.length === 0 && !inEvents && janis.read('.env') === 'JANIS_OWN=1\n', `${ph}: .env / node_modules / .git / dist / *.log never leave the machine`, l1.length ? 'LEAKED: ' + l1.join(', ') : `${priv.length} paths checked on hub memory, hub disk and both other machines`);
    const l2 = leak(['private/notes.txt', 'server.pem']);
    rep.ok(l2.length === 0, `${ph}: a rule added to .kopaignore applies to files created afterwards`, l2.length ? 'synced anyway: ' + l2.join(', ') + ' (the ignore list is read once, when the daemon starts)' : 'not synced');
    quarantine.add('private/notes.txt'); quarantine.add('server.pem');
    for (const p of people) for (const rel of ['private/notes.txt', 'server.pem']) { try { fs.unlinkSync(p.abs(rel)); } catch (_) {} }
  }

  // =====================================================================================================
  if (want('torn')) {
    const ph = 'slow writer (file saved in two chunks 120 ms apart)';
    await settle();
    const full = lines(60, 'torn-v2') + `end of file ${tok('anna', 'torn', 'torn/w.txt')}\n`;
    const cut = Math.floor(full.length * 0.4);
    let seenTrunc = 0; let watching = true; const seenBy = new Set();
    (async () => { while (watching) { for (const p of [janis, marta]) { const s = p.read('torn/w.txt'); if (s != null && s.length > 0 && !s.includes('L60 ')) { seenTrunc++; seenBy.add(p.name); } } await L.sleep(2); } })();
    const fd = fs.openSync(anna.abs('torn/w.txt'), 'w');
    fs.writeSync(fd, full.slice(0, cut));
    await L.sleep(60);
    const tj = tok('janis', 'torn', 'torn/w.txt');
    const janisEdited = edit(janis, 'torn/w.txt', 50, tj); // janis edits line 50 of the copy he has right now
    if (!janisEdited) tokens.delete(tj);
    await L.sleep(60);
    fs.writeSync(fd, full.slice(cut)); fs.closeSync(fd);
    await L.sleep(800); watching = false;
    const v = probe.updates.filter((u) => u.path === 'torn/w.txt').slice(-6).map((u) => `v${u.version}${u.merged ? 'm' : ''}`);
    const ev = probe.events.filter((e) => e.path === 'torn/w.txt' && ['ai_merge', 'merge_lost'].includes(e.kind)).map((e) => e.kind);
    await checkpoint(ph);
    rep.ok(seenTrunc === 0 && janisEdited, `${ph}: a half-written file is never published to the other machines`,
      seenTrunc ? `truncated content was on ${[...seenBy].join(' + ')}'s disk (${seenTrunc} polls); janis's concurrent Edit of line 50 ${janisEdited ? 'still worked' : 'failed: line 50 was gone from his copy'}; versions ${v.join(' ')}; hub: ${ev.join(',') || 'no AI needed'}` : 'peers only ever saw complete versions');
  }

  // =====================================================================================================
  if (want('swap')) {
    const ph = 'file ↔ directory with the same name';
    await settle();
    const tx = tok('anna', 'swap', 'swap/x'); const ty = tok('anna', 'swap', 'swap/y/b.txt');
    fs.unlinkSync(anna.abs('swap/x/a.txt')); fs.rmdirSync(anna.abs('swap/x')); fs.writeFileSync(anna.abs('swap/x'), `x is a file now ${tx}\n`);
    fs.unlinkSync(anna.abs('swap/y')); fs.mkdirSync(anna.abs('swap/y')); fs.writeFileSync(anna.abs('swap/y/b.txt'), `y is a directory now ${ty}\n`);
    await L.sleep(3000); // includes one pass of the daemons' 2.5 s "missing file" sweep
    await checkpoint(ph, { timeout: 6000 });
    const okX = people.map((p) => (p.read('swap/x') || '').includes(tx)); const okY = people.map((p) => (p.read('swap/y/b.txt') || '').includes(ty));
    rep.ok(okX.every(Boolean) && okY.every(Boolean), `${ph}: both new shapes arrive everywhere`, `dir→file swap/x on anna/janis/marta: ${okX.map((b) => (b ? 'ok' : 'MISSING')).join('/')} · file→dir swap/y/b.txt: ${okY.map((b) => (b ? 'ok' : 'MISSING')).join('/')}`);
  }

  // ---------- end ----------
  bg.stop = true; bg.pause = false;
  await Promise.all(bgLoops);
  const fin = await checkpoint('final (writers stopped)', { timeout: 8000 });
  const pp = await L.pingPong(probe, 2500);
  rep.ok(pp.bumps === 0, 'final: no ping-pong, versions stop growing', pp.bumps ? `${pp.bumps} bumps in 2.5 s: ${pp.sample.join(', ')}` : 'silent for 2.5 s');
  const crashed = [...hubs.filter((h) => h.crashes.length), ...people.map((p) => p.child).filter((c) => c.crashes.length)];
  rep.ok(crashed.length === 0, 'hub and daemons never crashed on their own', crashed.map((c) => `${c.kind}: ${c.crashes[0].split('\n')[0]}`).join(' | '));
  const allHook = people.flatMap((p) => p.hookMs);
  rep.ok(L.pct(allHook, 0.95) < 20, 'hook replies stay fast through all phases', `${L.latLine(allHook, 2)}; refused while a daemon was dead: ${people.reduce((a, p) => a + p.hookErrors, 0)}`);
  const allWrite = people.flatMap((p) => p.writeMs);
  rep.ok(!allWrite.length || Math.max(...allWrite) < 11000, 'a write never waits for the coordinator longer than the cap (10 s)', allWrite.length ? L.latLine(allWrite, 2) : 'no writes');
  const hs = await hub.stats();
  rep.info('totals', `${bg.n} background edits, ${tokens.size} tracked edits, ${[...tokens.values()].filter((e) => e.lost).length} lost in total; hub merges ${probe.count('merge')}, AI merges ${probe.count('ai_merge')}, merge_lost ${probe.count('merge_lost')}; mock AI merge calls ${mock.calls.merge}; hub RSS ${hs ? (hs.rss / 1048576).toFixed(0) : '?'} MB; quarantined paths ${quarantine.size}; hub files ${fin.hubFiles.size}`);

  probe.close();
  await Promise.all(people.map((p) => p.stop()));
  await hub.close(); await proxyJ.close(); mock.close();
  L.rmTmp(tmp);
}

console.log(`sim-chaos · seed ${L.SEED}${ONLY ? ' · only ' + [...ONLY].join(',') : ''}`);
main().then(() => { const code = rep.finish(); L.killAllChildren(); process.exit(code); }, (e) => { console.error(e); rep.finish(); L.killAllChildren(); process.exit(1); });
