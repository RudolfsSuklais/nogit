'use strict';
// sim-scale: N people x 5 Claude sessions each, 300 files, real hub + real daemons (one process each),
// sessions simulated by hook calls + direct file writes. Run: node test/sim-scale.js
//   SIM_SEED=n       reproduce randomness (timing is still real)
//   SIM_PEOPLE=2,3,4 which team sizes to run (default all three)
//   SIM_SECS=30      writer phase per team size (default 30 for a single size, 17 when running all three: < 90 s total)
//   SIM_AI=off       run the hub with KOPA_AI=off instead of the mock AI (same-line edits are then expected to lose)
//   SIM_AI_MERGE_MS=lo,hi  mock merge-model latency (default 250,600)
//   SIM_TORN=retry   control experiment: when a session reads a half-written file, re-read instead of editing it
//   SIM_STRESS=n     n busy-loop processes competing for CPU (a busy developer machine)
//   SIM_NET_MS=25    one-way latency between every guest daemon and the hub (the first person is the host: direct)
const fs = require('fs');
const path = require('path');
const L = require('./sim-lib');

const PEOPLE = (process.env.SIM_PEOPLE || '2,3,4').split(',').map(Number).filter((n) => n >= 2 && n <= 4);
const SECS = Number(process.env.SIM_SECS) || (PEOPLE.length === 1 ? 30 : 17);
const SESSIONS = 5;
const AI_OFF = process.env.SIM_AI === 'off';
const MERGE_MS = (process.env.SIM_AI_MERGE_MS || '250,600').split(',').map(Number);
const NET_MS = process.env.SIM_NET_MS != null ? Number(process.env.SIM_NET_MS) : 25;
const NAMES = ['anna', 'janis', 'marta', 'karlis'];
const rep = new L.Report('sim-scale');
const summary = [];

async function runConfig(n) {
  const tag = `[${n}p x ${SESSIONS}s]`;
  const rnd = L.makeRng(L.SEED + n * 1000);
  const tmp = L.mkTmp(`kopa-sim-scale-${n}-`);
  const mock = await L.startMockAI({ rnd: rnd.fork(99), mergeMs: MERGE_MS });
  const hubEnv = AI_OFF ? { KOPA_AI: 'off' } : mock.env;
  const hub = await L.startHub({ data: path.join(tmp, 'hubdata'), token: 'simtok', project: 'scale', env: hubEnv });
  const hubUrl = `http://127.0.0.1:${hub.port}`;
  const probe = new L.Probe(hub.port, 'simtok');
  const people = []; const proxies = [];
  for (let i = 0; i < n; i++) {
    const root = path.join(tmp, NAMES[i]);
    fs.mkdirSync(root, { recursive: true });
    let url = hubUrl;
    if (i > 0 && NET_MS > 0) { const px = await new L.Proxy({ target: hub.port, delayMs: NET_MS }).listen(); proxies.push(px); url = `http://127.0.0.1:${px.port}`; }
    people.push(new L.Person({ name: NAMES[i], root, hubUrl: url, token: 'simtok', hookPort: await L.freePort() }));
  }
  const total = n * SESSIONS;
  const layout = L.makeProject(people[0].root, { files: 300, sessions: total, regionFiles: 8, lineFiles: 8 });

  // ---- initial sync: first person seeds, the others start empty ----
  let t0 = Date.now();
  await people[0].start();
  const seeded = await L.waitFor(() => probe.live().size >= 300, 20000, 20);
  const seedMs = Date.now() - t0;
  t0 = Date.now();
  await Promise.all(people.slice(1).map((p) => p.start()));
  const c0 = await L.converge({ people, probe, timeout: 20000 });
  rep.ok(seeded && c0.ok && c0.hubFiles.size === 300, `${tag} initial sync of 300 files to ${n - 1} empty folder(s)`, `seed→hub ${seedMs} ms, all folders identical after ${Date.now() - t0} ms${c0.ok ? '' : ' · ' + c0.diffs.slice(0, 3).join(' | ')}`);

  // ---- writers ----
  const ctx = { stop: false, edits: new Map(), editRetries: 0, editGiveUps: 0, hookDenied: 0, emptyReads: 0, torn: [] };
  // A read is "torn" when the file is non-empty but its last line is missing: the session caught kopa in the middle of
  // rewriting the file in place. A real tool cannot know that, so by default the session edits what it read.
  const tails = { own: '// @end\n', line: '// pad d\n', region: `// pad S${total - 1} c\n` };
  const readForEdit = (person, rel, kind, sid) => {
    const text = person.read(rel);
    if (text === '') { ctx.emptyReads++; return null; }
    if (text != null && !text.endsWith(tails[kind])) {
      ctx.torn.push({ rel, who: sid, t: Date.now(), bytes: text.length });
      if (process.env.SIM_TORN === 'retry') return null;
    }
    return text;
  };
  const tracker = await L.startLatencyTracker({ pingPorts: people.map((p) => p.hookPort), pingEveryMs: 40 });
  let tracked = 0;
  const track = (token, rel, kind, t, person) => { tracked++; tracker.track(token, kind, t, people.filter((p) => p !== person).map((p) => p.abs(rel)), kind === 'own' ? null : person.abs(rel)); };

  async function session(person, pi, si) {
    const g = pi * SESSIONS + si; // global session index = region owner
    const r = rnd.fork(g + 1);
    const sid = `${person.name}-s${si + 1}`;
    const own = layout.own.filter((_, i) => i % total === g);
    let seq = 0;
    await person.hook('SessionStart', sid, { source: 'startup' });
    await L.sleep(r.int(0, 400));
    while (!ctx.stop) {
      const roll = r();
      const kind = roll < 0.65 ? 'own' : roll < 0.92 ? 'region' : 'line';
      const rel = kind === 'own' ? r.pick(own) : kind === 'region' ? r.pick(layout.region) : r.pick(layout.line);
      const abs = person.abs(rel);
      await person.hook('UserPromptSubmit', sid, { prompt: `Labo ${rel} (${kind}) solis ${seq}` });
      const nEdits = r.int(1, 3);
      for (let e = 0; e < nEdits && !ctx.stop; e++) {
        const viaHooks = r.chance(0.8); // 20 % = edits by another tool/editor: only the file watcher sees them
        if (viaHooks) {
          const pr = await person.hook('PreToolUse', sid, { tool_name: 'Edit', tool_input: { file_path: abs } });
          if (L.decisionOf(pr) === 'deny' || L.decisionOf(pr) === 'ask') ctx.hookDenied++;
        }
        await L.sleep(r.int(2, 30));
        const token = `tk_${person.name[0]}${si + 1}_${String(++seq).padStart(5, '0')}`;
        let done = false;
        for (let attempt = 0; attempt < 6 && !done; attempt++) {
          // Claude's Edit: read, replace, write back (fails when the anchor text is not there -> re-read and retry)
          const text = readForEdit(person, rel, kind, sid);
          const next = kind === 'own' ? L.edits.own(text, token, r) : kind === 'region' ? L.edits.region(text, token, g) : L.edits.line(text, token);
          if (next == null) { ctx.editRetries++; await L.sleep(15); continue; }
          fs.writeFileSync(abs, next);
          done = true;
        }
        if (!done) { ctx.editGiveUps++; continue; }
        const t = Date.now();
        ctx.edits.set(token, { kind, rel, who: sid, t });
        if (r.chance(0.5)) track(token, rel, kind, t, person);
        if (viaHooks) await person.hook('PostToolUse', sid, { tool_name: 'Edit', tool_input: { file_path: abs }, tool_response: { filePath: abs } });
        await L.sleep(r.int(20, 150));
      }
      await person.hook('Stop', sid, {});
      await L.sleep(r.int(300, 1500));
    }
    await person.hook('SessionEnd', sid, { reason: 'exit' });
  }

  // Collider: every few hundred ms one session of EVERY person edits the same shared file in the same tick
  // (region file: each in its own region; line file: all on the same line). Guarantees real concurrency.
  async function collider() {
    const r = rnd.fork(7777); let seq = 0;
    while (!ctx.stop) {
      await L.sleep(r.int(250, 700));
      if (ctx.stop) break;
      const relR = r.pick(layout.region); const relL = r.pick(layout.line); const doLine = r.chance(0.35);
      const posts = [];
      people.forEach((person, pi) => {
        const si = r.int(0, SESSIONS - 1); const g = pi * SESSIONS + si; const sid = `${person.name}-s${si + 1}`;
        for (const [kind, rel] of doLine ? [['region', relR], ['line', relL]] : [['region', relR]]) {
          const token = `tk_${person.name[0]}c${kind[0]}_${String(++seq).padStart(5, '0')}`;
          const text = readForEdit(person, rel, kind, sid);
          const next = kind === 'region' ? L.edits.region(text, token, g) : L.edits.line(text, token);
          if (next == null) { ctx.editRetries++; continue; }
          fs.writeFileSync(person.abs(rel), next);
          const t = Date.now();
          ctx.edits.set(token, { kind, rel, who: sid + '(collider)', t });
          track(token, rel, kind, t, person);
          if (r.chance(0.5)) posts.push(person.hook('PostToolUse', sid, { tool_name: 'Edit', tool_input: { file_path: person.abs(rel) }, tool_response: {} }));
        }
      });
      await Promise.all(posts);
    }
  }

  const stress = [];
  for (let i = 0; i < (Number(process.env.SIM_STRESS) || 0); i++) stress.push(require('child_process').spawn(process.execPath, ['-e', 'for(;;){}'], { stdio: 'ignore' }));
  L.selfLag.max = 0; L.selfLag.samples.length = 0;
  const sysCpu = () => { try { const f = fs.readFileSync('/proc/stat', 'utf8').split('\n')[0].trim().split(/\s+/).slice(1).map(Number); const idle = f[3] + (f[4] || 0); return { idle, total: f.reduce((a, b) => a + b, 0) }; } catch (_) { return null; } };
  const sys0 = sysCpu();
  const dcpu0 = (await Promise.all(people.map((p) => p.stats()))).map((d) => (d ? d.cpuMs : 0));
  const sc0 = process.cpuUsage(); const simCpu0 = (sc0.user + sc0.system) / 1000;
  const hub0 = await hub.stats();
  const updates0 = probe.updates.length;
  const bytes0 = Object.assign({}, probe.bytesBy); const msgs0 = Object.assign({}, probe.msgsBy);
  let hubRssMax = hub0.rss; let hubLagMax = 0; const daemonLag = people.map(() => 0); const daemonRss = people.map(() => 0);
  const sampler = setInterval(async () => {
    const s = await hub.stats(); if (s) { hubRssMax = Math.max(hubRssMax, s.rss); hubLagMax = Math.max(hubLagMax, s.lagMax); }
    const ds = await Promise.all(people.map((p) => p.stats()));
    ds.forEach((d, i) => { if (d) { daemonLag[i] = Math.max(daemonLag[i], d.lagMax); daemonRss[i] = Math.max(daemonRss[i], d.rss); } });
  }, 1500);
  const wall0 = Date.now();
  const loops = [];
  people.forEach((p, pi) => { for (let si = 0; si < SESSIONS; si++) loops.push(session(p, pi, si)); });
  loops.push(collider());
  await L.sleep(SECS * 1000);
  ctx.stop = true;
  await Promise.all(loops);
  for (const c of stress) c.kill('SIGKILL');
  const writeMs = Date.now() - wall0;
  const stoppedAt = Date.now();

  // ---- quiescence + convergence ----
  const conv = await L.converge({ people, probe, timeout: Number(process.env.SIM_DRAIN_MS) || 25000, hubDataDir: hub.data, mock: AI_OFF ? null : mock });
  const quiesceMs = conv.ok ? Math.max(0, probe.lastChangeAt - stoppedAt) : conv.ms;
  await L.sleep(300);
  clearInterval(sampler);
  const tr = await tracker.result(); await tracker.close();
  const lat = Object.assign({ own: [], region: [], line: [] }, tr.lat); const latTimeouts = tr.timeouts + tr.pending;
  const hub1 = await hub.stats();
  const pp = await L.pingPong(probe, 3000);

  rep.ok(conv.ok, `${tag} all folders byte-identical to each other and to the hub`, conv.ok ? `${conv.hubFiles.size} files, quiet ${quiesceMs} ms after the last write` : `${conv.diffs.total} file(s) differ · ` + conv.diffs.slice(0, 4).join(' | '));
  rep.ok(conv.ok && conv.diskOk, `${tag} hub data dir (persisted copy) equals hub memory`, conv.diskOk ? '' : (conv.diskDiffs || []).slice(0, 3).join(' | '));
  const hubFiles = conv.hubFiles || (await probe.fetchAll()) || new Map();
  const withMarkers = [...hubFiles].filter(([, b]) => L.MARKER_RE.test(b.toString('utf8'))).map(([p]) => p);
  rep.ok(withMarkers.length === 0, `${tag} no conflict markers in any file`, withMarkers.slice(0, 3).join(', '));

  // token accounting (hub copy; folders are identical when converged)
  const have = L.allTokens(hubFiles);
  const lost = { own: [], region: [], line: [] }; const made = { own: 0, region: 0, line: 0 };
  for (const [tok, e] of ctx.edits) { made[e.kind]++; if (!have.has(tok)) lost[e.kind].push(tok); }
  let dups = 0;
  for (const [, b] of hubFiles) { const m = b.toString('utf8').match(L.TOKEN_RE) || []; dups += m.length - new Set(m).size; }
  const describe = (tok) => {
    const e = ctx.edits.get(tok);
    const ev = probe.events.filter((x) => x.path === e.rel && Math.abs(x.ts - e.t) < 3000 && ['merge', 'ai_merge', 'merge_lost'].includes(x.kind)).map((x) => `${x.kind}@${x.ts - e.t}ms`);
    const up = probe.updates.filter((u) => u.path === e.rel && u.ts - e.t > -200 && u.ts - e.t < 3000).map((u) => `v${u.version}${u.merged ? 'm' : ''}/${(u.origin && u.origin.user) || '?'}@${u.ts - e.t}`);
    return `${tok} ${e.who} ${e.rel.split('/').pop()} [${up.slice(0, 6).join(' ')}] ${ev.slice(0, 4).join(' ')}`;
  };
  const cleanLost = lost.own.length + lost.region.length;
  rep.ok(cleanLost === 0, `${tag} no lost edit in distinct regions (own-area + shared-file regions)`, `lost ${lost.own.length}/${made.own} own, ${lost.region.length}/${made.region} region` + (cleanLost ? ' · ' + [...lost.own, ...lost.region].slice(0, 3).map(describe).join(' ;; ') : ''));
  if (AI_OFF) rep.info(`${tag} same-line edits with KOPA_AI=off (last writer wins by design)`, `lost ${lost.line.length}/${made.line}`);
  else rep.ok(lost.line.length === 0, `${tag} no lost same-line edit (mock AI keeps both sides)`, `lost ${lost.line.length}/${made.line}` + (lost.line.length ? ' · ' + lost.line.slice(0, 3).map(describe).join(' ;; ') : ''));
  rep.ok(dups === 0, `${tag} no edit duplicated by a merge`, `${dups} duplicate token occurrence(s)`);
  rep.ok(pp.bumps === 0, `${tag} no ping-pong: versions stop growing when writers stop`, pp.bumps ? `${pp.bumps} version bumps in 3 s of silence: ${pp.sample.join(', ')}` : 'no version bump in 3 s of silence');

  const nEdits = ctx.edits.size;
  const bumps = probe.updates.length - updates0;
  const merges = probe.count('merge'); const aiMerges = probe.count('ai_merge'); const lostMerges = probe.count('merge_lost');
  const cleanFiles = new Set([...layout.own, ...layout.region]);
  const aiOnClean = probe.events.filter((e) => e.kind === 'ai_merge' && cleanFiles.has(e.path)).length;
  const lostOnClean = probe.events.filter((e) => e.kind === 'merge_lost' && cleanFiles.has(e.path)).length;
  rep.ok(aiOnClean === 0 && lostOnClean === 0, `${tag} distinct-region edits never needed AI / never hit "merge lost"`, `ai_merge on clean files ${aiOnClean}, merge_lost on clean files ${lostOnClean}`);
  if (!AI_OFF) rep.ok(lostMerges === 0, `${tag} no merge_lost events`, `${lostMerges}`);
  const allHook = people.flatMap((p) => p.hookMs); const hookErr = people.reduce((a, p) => a + p.hookErrors, 0);
  rep.ok(L.pct(tr.pings || [], 0.95) < 20 && hookErr === 0, `${tag} hook replies fast (p95 < 20 ms)`, `daemon answering a no-op hook from an independent process: ${L.latLine(tr.pings || [], 2)} · the sessions' real hooks as timed inside this busy simulator: ${L.latLine(allHook, 2)} (simulator's own event-loop lag p95 ${L.fmt(L.pct(L.selfLag.samples, 0.95))} / max ${L.selfLag.max} ms), errors ${hookErr}, denied/asked ${ctx.hookDenied}`);
  L.selfLag.max = 0; L.selfLag.samples.length = 0;
  const allLat = [...lat.own, ...lat.region, ...lat.line];
  const clean = [...lat.own, ...lat.region];
  // with KOPA_AI=off a same-line edit may legitimately never arrive (last writer wins): not counted as late
  const late = AI_OFF ? 0 : latTimeouts;
  rep.ok(L.pct(clean, 0.95) < 300 + 2 * NET_MS && late === 0, `${tag} save → other disk latency (incl. ${NET_MS} ms/hop simulated network)`, `own ${L.latLine(lat.own)} · shared-file regions ${L.latLine(lat.region)} · same-line (${AI_OFF ? 'no AI' : 'AI'}) ${L.latLine(lat.line)} · not on a peer disk within 12 s: ${latTimeouts}${AI_OFF ? ' (same-line edits that lost, by design)' : ''}`);
  const van = (tr.vanish || []).filter((v) => !(AI_OFF && v.kind === 'line')); const vanMs = van.map((v) => v.ms);
  rep.ok(van.length === 0, `${tag} a saved edit never disappears from its author's own disk`, van.length
    ? `${new Set(van.map((v) => v.token)).size} of ${tr.selfWatched} watched shared-file edits vanished from the author's file and came back later: absent ${L.latLine(vanMs)}${tr.vanishOpen ? `, ${tr.vanishOpen} still absent after 12 s` : ''} (region ${van.filter((v) => v.kind === 'region').length}, same-line ${van.filter((v) => v.kind === 'line').length})`
    : `${tr.selfWatched} shared-file edits watched`);
  const tornFiles = new Set(ctx.torn.map((x) => x.rel));
  const lostInTorn = [...lost.own, ...lost.region, ...lost.line].filter((tok) => tornFiles.has(ctx.edits.get(tok).rel)).length;
  rep.ok(ctx.torn.length === 0, `${tag} a session never reads a half-written file`, `${ctx.torn.length} edit(s) started from a truncated read (${ctx.torn.slice(0, 3).map((x) => `${x.who} ${x.rel.split('/').pop()} ${x.bytes} B`).join(', ')}${process.env.SIM_TORN === 'retry' ? '; control mode: re-read instead of editing' : ''}); ${ctx.emptyReads} read(s) returned 0 bytes; an outside watcher saw a 0-byte file ${tr.emptyReads || 0} times (includes the simulated editors' own in-place saves); lost tokens located in files with a torn read: ${lostInTorn}`);
  const crashes = [hub, ...people.map((p) => p.child)].filter((c) => c.crashes.length || (c.exited && c.exitCode !== 0));
  rep.ok(crashes.length === 0, `${tag} hub and daemons did not crash`, crashes.map((c) => `${c.kind}: ${(c.crashes[0] || c.stderr).split('\n')[0]}`).join(' | '));
  const cpuPct = ((hub1.cpuMs - hub0.cpuMs) / (writeMs + conv.ms)) * 100;
  rep.info(`${tag} load`, `${nEdits} edits in ${(writeMs / 1000).toFixed(1)} s (${(nEdits / (writeMs / 1000)).toFixed(1)}/s; own ${made.own}, region ${made.region}, same-line ${made.line}); edit retries ${ctx.editRetries}, gave up ${ctx.editGiveUps}`);
  rep.info(`${tag} hub`, `version bumps ${bumps} (${(bumps / Math.max(1, nEdits)).toFixed(2)} per edit), merges ${merges}, AI merges ${aiMerges} (mock calls ${mock.calls.merge}), lost merges ${lostMerges}; RSS ${(hub0.rss / 1048576).toFixed(0)}→${(hub1.rss / 1048576).toFixed(0)} MB (max ${(hubRssMax / 1048576).toFixed(0)}), heap ${(hub1.heapUsed / 1048576).toFixed(0)} MB, CPU ${cpuPct.toFixed(0)} % of one core, max event-loop lag ${hubLagMax} ms`);
  const kb = (t) => ((probe.bytesBy[t] || 0) - (bytes0[t] || 0)) / 1024; const secs = writeMs / 1000;
  const totalKb = Object.keys(probe.bytesBy).reduce((a, t) => a + kb(t), 0);
  rep.info(`${tag} hub → each agent traffic`, `${(totalKb / secs).toFixed(0)} KB/s per connection: state snapshots ${(kb('state') / secs).toFixed(0)} KB/s (${(((probe.msgsBy.state || 0) - (msgs0.state || 0)) / secs).toFixed(0)} msgs/s, ${(kb('state') * 1024 / Math.max(1, (probe.msgsBy.state || 0) - (msgs0.state || 0)) / 1024).toFixed(1)} KB each), events ${(kb('event') / secs).toFixed(0)} KB/s, file updates ${(kb('file.update') / secs).toFixed(0)} KB/s`);
  if (lostMerges || aiOnClean || cleanLost || lost.line.length) {
    const lg = await hub.ask('logs');
    const lines = ((lg && lg.logs) || []).filter((l) => /AI|merge|kļūda/i.test(l)).slice(-6).map((l) => l.replace(/^\d+ /, '').slice(0, 160));
    if (lines.length) rep.info(`${tag} hub log (last AI/merge lines)`, lines.join(' ;; '));
  }
  const dstats = await Promise.all(people.map((p) => p.stats()));
  const simCpu = process.cpuUsage(); const simPct = ((simCpu.user + simCpu.system) / 1000 - simCpu0) / (writeMs + conv.ms) * 100;
  const sys1 = sysCpu(); const nCpu = require('os').cpus().length;
  const sysBusy = sys0 && sys1 && sys1.total > sys0.total ? (1 - (sys1.idle - sys0.idle) / (sys1.total - sys0.total)) * 100 * nCpu : NaN;
  rep.info(`${tag} whole machine CPU during this size`, `${L.fmt(sysBusy)} % busy of ${nCpu * 100} % (everything on the box, including other people's processes)`);
  rep.info(`${tag} CPU while writing (2 vCPUs = 200 %)`, `hub ${cpuPct.toFixed(0)} %, daemons ${dstats.map((d, i) => (d ? ((d.cpuMs - dcpu0[i]) / (writeMs + conv.ms) * 100).toFixed(0) : '?')).join('/')} %, simulator (sessions + proxies + mock AI) ${simPct.toFixed(0)} %, the simulator's disk watcher ${tr.cpuMs ? (tr.cpuMs / (writeMs + conv.ms) * 100).toFixed(0) : '?'} %`);
  rep.info(`${tag} daemons`, `max RSS ${daemonRss.map((x) => (x / 1048576).toFixed(0)).join('/')} MB, max event-loop lag ${daemonLag.join('/')} ms`);
  summary.push({ n, edits: nEdits, lat: allLat, hook: allHook });

  probe.close();
  await Promise.all(people.map((p) => p.stop()));
  await Promise.all(proxies.map((p) => p.close()));
  await hub.close();
  mock.close();
  L.rmTmp(tmp);
}

(async () => {
  console.log(`sim-scale · seed ${L.SEED} · people ${PEOPLE.join(',')} · ${SECS} s per size · AI ${AI_OFF ? 'off' : 'mock'} · guest↔hub latency ${NET_MS} ms one-way · ${require('os').cpus().length} CPU(s)`);
  for (const n of PEOPLE) await runConfig(n);
  const code = rep.finish();
  L.killAllChildren();
  process.exit(code);
})().catch((e) => { console.error(e); L.killAllChildren(); process.exit(1); });
