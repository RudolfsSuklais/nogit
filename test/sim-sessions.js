'use strict';
// sim-sessions: session lifecycle and coordination at volume. Real hub + two real daemons (anna, janis),
// mock AI that reports a conflict when two active sessions share a "[topic:x]" tag in their prompts.
// Run: node test/sim-sessions.js      SIM_SEED=n   SIM_ONLY=lifecycle,leak,crash,conflicts,burst,messages
const fs = require('fs');
const http = require('http');
const path = require('path');
const L = require('./sim-lib');

const rep = new L.Report('sim-sessions');
const rnd = L.makeRng(L.SEED);
const ONLY = process.env.SIM_ONLY ? new Set(process.env.SIM_ONLY.split(',')) : null;
const want = (n) => !ONLY || ONLY.has(n);
const TOKEN = 'sesstok';

async function main() {
  const tmp = L.mkTmp('kopa-sim-sessions-');
  const mock = await L.startMockAI({ rnd: rnd.fork(3), analyzeMs: [30, 90], mergeMs: [100, 200] });
  const hub = await L.startHub({ data: path.join(tmp, 'hubdata'), token: TOKEN, project: 'sessions', env: mock.env });
  const probe = new L.Probe(hub.port, TOKEN);
  const mk = async (name) => {
    const root = path.join(tmp, name); fs.mkdirSync(root, { recursive: true });
    // KOPA_WAIT_GONE_MS: how long the agent waits after a `kopa wait` long-poll died before it ends the session (default 5 s)
    const p = new L.Person({ name, root, hubUrl: `http://127.0.0.1:${hub.port}`, token: TOKEN, hookPort: await L.freePort(), env: { KOPA_WAIT_GONE_MS: '700' } });
    p.gcOnStats = true;
    return p;
  };
  const anna = await mk('anna'); const janis = await mk('janis');
  const people = [anna, janis];
  for (let i = 0; i < 12; i++) anna.write(`src/f${i}.js`, `// file ${i}\nexport const v = ${i};\n`);
  await anna.start(); await janis.start();
  await L.converge({ people, probe, timeout: 10000 });

  const hubState = async () => { const r = await L.get(hub.port, `/api/state?token=${TOKEN}`); return (r.json && r.json.state) || { sessions: [], claims: [] }; };
  const setMode = (mode) => L.post(hub.port, `/api/settings?token=${TOKEN}`, { conflictMode: mode, from: 'sim' });
  const say = (to, text, from = 'sim') => L.post(hub.port, `/api/message?token=${TOKEN}`, { to, text, from });
  const read = (p, sid, extra) => p.hook('PreToolUse', sid, Object.assign({ tool_name: 'Read', tool_input: { file_path: p.abs('src/f0.js') } }, extra));
  const replyText = (r) => JSON.stringify((r && r.json) || {});
  const eventsOf = (kind) => probe.events.filter((e) => e.kind === kind);
  const waitEvent = (kind, pred, timeout = 3000) => L.waitFor(() => probe.events.find((e) => e.kind === kind && pred(e)), timeout, 10);
  const endAll = async (p, sids) => { for (const s of sids) await p.hook('SessionEnd', s, { reason: 'exit' }); };

  // ===================================================================================== lifecycle
  if (want('lifecycle')) {
    const model = new Map(); // key -> {user, parent}
    const slots = [];
    for (const p of people) for (let i = 0; i < 6; i++) slots.push({ p, i, gen: 0, sid: null, subs: new Map() });
    const labels = new Map(); // key -> label first seen
    const problems = { dupLabels: [], changed: [], format: [], mismatch: [], wrongUser: [] };
    let subSeq = 0; let ops = 0; let checks = 0;
    const TYPES = ['Explore', 'general-purpose', 'Plan'];
    async function check(why) {
      checks++;
      let last = null;
      const ok = await L.waitFor(async () => {
        const st = await hubState(); last = st;
        const keys = new Set(st.sessions.map((s) => s.key));
        return keys.size === model.size && [...model.keys()].every((k) => keys.has(k));
      }, 2000, 25);
      if (!ok) {
        const keys = new Set(last.sessions.map((s) => s.key));
        const extra = [...keys].filter((k) => !model.has(k)); const missing = [...model.keys()].filter((k) => !keys.has(k));
        problems.mismatch.push(`after ${why} (op ${ops}): hub has extra [${extra.slice(0, 3).join(', ')}] missing [${missing.slice(0, 3).join(', ')}]`);
      }
      const seen = new Map();
      for (const s of last.sessions) {
        if (seen.has(s.label)) problems.dupLabels.push(`${s.label}: ${seen.get(s.label)} and ${s.key}`);
        seen.set(s.label, s.key);
        const m = model.get(s.key);
        if (m && s.user !== m.user) problems.wrongUser.push(`${s.key} is ${s.user}, expected ${m.user}`);
        if (labels.has(s.key) && labels.get(s.key) !== s.label) problems.changed.push(`${s.key}: ${labels.get(s.key)} → ${s.label}`);
        labels.set(s.key, s.label);
        const parent = s.parentKey && last.sessions.find((x) => x.key === s.parentKey);
        const fine = s.parentKey ? !!parent && s.label.startsWith(parent.label + '/') : new RegExp(`^${s.user}#\\d+$`).test(s.label);
        if (!fine) problems.format.push(`${s.key} → "${s.label}"`);
      }
    }
    for (let step = 0; step < 260; step++) {
      const sl = rnd.pick(slots); const p = sl.p; ops++;
      let why;
      if (!sl.sid) {
        sl.sid = `${p.name}-L${sl.i}-g${++sl.gen}`;
        if (rnd.chance(0.7)) await p.hook('SessionStart', sl.sid, { source: 'startup' }); else await p.hook('UserPromptSubmit', sl.sid, { prompt: `sāku darbu ${step}` });
        model.set(sl.sid, { user: p.name }); why = 'start';
      } else {
        const r = rnd();
        if (r < 0.22) { await p.hook('UserPromptSubmit', sl.sid, { prompt: `darbs ${step}` }); why = 'prompt'; }
        else if (r < 0.48) { await read(p, sl.sid); await p.hook('PostToolUse', sl.sid, { tool_name: 'Read', tool_input: { file_path: p.abs('src/f0.js') }, tool_response: {} }); why = 'tool'; }
        else if (r < 0.58) { await p.hook('Stop', sl.sid, {}); why = 'stop'; }
        else if (r < 0.74) {
          const ag = `ag${++subSeq}`; const type = rnd.pick(TYPES); sl.subs.set(ag, type);
          await read(p, sl.sid, { agent_id: ag, agent_type: type });
          model.set(`${sl.sid}:${ag}`, { user: p.name, parent: sl.sid }); why = 'subagent start';
        } else if (r < 0.82 && sl.subs.size) {
          const ag = rnd.pick([...sl.subs.keys()]);
          await read(p, sl.sid, { agent_id: ag, agent_type: sl.subs.get(ag) }); why = 'subagent tool';
        } else if (r < 0.92 && sl.subs.size) {
          const ag = rnd.pick([...sl.subs.keys()]);
          await p.hook('SubagentStop', sl.sid, { agent_id: ag, agent_type: sl.subs.get(ag) });
          sl.subs.delete(ag); model.delete(`${sl.sid}:${ag}`); why = 'subagent stop';
        } else if (r >= 0.92) {
          await p.hook('SessionEnd', sl.sid, { reason: 'exit' });
          for (const ag of sl.subs.keys()) model.delete(`${sl.sid}:${ag}`);
          model.delete(sl.sid); sl.subs.clear(); sl.sid = null; why = 'end';
        } else { await read(p, sl.sid); why = 'tool'; }
      }
      if (step % 3 === 0 || why === 'end' || why === 'subagent stop') await check(why);
    }
    const peak = Math.max(0, ...[...labels.values()].filter((l) => /#\d+$/.test(l)).map((l) => Number(l.split('#')[1])));
    rep.ok(problems.dupLabels.length === 0, 'lifecycle: labels unique at every moment (12 sessions + subagents, random order)', problems.dupLabels.slice(0, 3).join(' | ') || `${checks} snapshots, ${labels.size} sessions seen, highest number #${peak}`);
    rep.ok(problems.changed.length === 0 && problems.format.length === 0, 'lifecycle: a session keeps its label for life; subagents are <parent label>/<type>', [...problems.changed, ...problems.format].slice(0, 3).join(' | '));
    rep.ok(problems.mismatch.length === 0 && problems.wrongUser.length === 0, 'lifecycle: hub session list always equals what was started and not yet ended', problems.mismatch.length ? `${problems.mismatch.length} mismatches · ${problems.mismatch.slice(0, 2).join(' | ')}` : `${ops} operations`);
    for (const sl of slots) if (sl.sid) { await sl.p.hook('SessionEnd', sl.sid, { reason: 'exit' }); sl.sid = null; }
    const empty = await L.waitFor(async () => { const st = await hubState(); return st.sessions.length === 0 && st.claims.length === 0; }, 3000, 30);
    const st = await hubState();
    rep.ok(!!empty, 'lifecycle: SessionEnd removes sessions, their subagents and claims', empty ? 'hub empty after ending everything' : `left: ${st.sessions.map((s) => s.label).join(', ')} · claims ${st.claims.length}`);
  }

  // ===================================================================================== leak
  if (want('leak')) {
    const snap = async () => {
      await L.sleep(400);
      const h = await hub.stats(); const a = await anna.stats(); const j = await janis.stats();
      return { h, a, j };
    };
    const cycle = async (p, n) => {
      const sid = `${p.name}-cyc-${n}`; const rel = `src/f${n % 12}.js`;
      await p.hook('SessionStart', sid, { source: 'startup' });
      await p.hook('UserPromptSubmit', sid, { prompt: `cikls ${n}: salabo ${rel}` });
      await p.hook('PreToolUse', sid, { tool_name: 'Edit', tool_input: { file_path: p.abs(rel) } });
      fs.writeFileSync(p.abs(rel), `// file ${n % 12}\nexport const v = ${n};\n// by ${sid}\n`);
      await p.hook('PostToolUse', sid, { tool_name: 'Edit', tool_input: { file_path: p.abs(rel) }, tool_response: {} });
      if (n % 4 === 0) { await read(p, sid, { agent_id: `c${n}`, agent_type: 'Explore' }); await p.hook('SubagentStop', sid, { agent_id: `c${n}`, agent_type: 'Explore' }); }
      await p.hook('Stop', sid, {});
      await p.hook('SessionEnd', sid, { reason: 'exit' });
    };
    for (let n = 0; n < 30; n++) await cycle(n % 2 ? janis : anna, n);
    const s0 = await snap();
    for (let n = 30; n < 230; n++) await cycle(n % 2 ? janis : anna, n);
    const s1 = await snap();
    const st = await hubState();
    const mb = (x) => (x / 1048576).toFixed(1);
    const dHub = s1.h.heapUsed - s0.h.heapUsed; const dA = s1.a.heapUsed - s0.a.heapUsed; const dJ = s1.j.heapUsed - s0.j.heapUsed;
    rep.ok(st.sessions.length === 0 && s1.a.sessions === 0 && s1.j.sessions === 0 && s1.a.tails === 0 && s1.j.tails === 0, 'leak: after 200 start/stop cycles nothing is left registered', `hub sessions ${st.sessions.length}, claims ${st.claims.length}; agent session maps ${s1.a.sessions}/${s1.j.sessions}, transcript tails ${s1.a.tails}/${s1.j.tails}, lastPathTouch ${s1.a.lastPathTouch}/${s1.j.lastPathTouch}`);
    rep.ok(dHub < 4 * 1048576 && dA < 4 * 1048576 && dJ < 4 * 1048576, 'leak: hub + agent memory roughly flat over 200 cycles (heap after GC)', `hub heap ${mb(s0.h.heapUsed)}→${mb(s1.h.heapUsed)} MB (RSS ${mb(s0.h.rss)}→${mb(s1.h.rss)}), anna agent ${mb(s0.a.heapUsed)}→${mb(s1.a.heapUsed)} MB (RSS ${mb(s0.a.rss)}→${mb(s1.a.rss)}), janis agent ${mb(s0.j.heapUsed)}→${mb(s1.j.heapUsed)} MB`);
  }

  // ===================================================================================== crashed sessions
  if (want('crash')) {
    // (1) Claude closed while idle: its `kopa wait` long-poll (asyncRewake Stop hook) dies with it
    const sid = 'anna-crash-idle';
    await anna.hook('SessionStart', sid, { source: 'startup' });
    await anna.hook('UserPromptSubmit', sid, { prompt: 'kaut kas' });
    await anna.hook('Stop', sid, {});
    const body = Buffer.from(JSON.stringify(anna.payload(sid, { waitId: 'w1', first: true })));
    const rq = http.request({ host: '127.0.0.1', port: anna.hookPort, path: '/kopa-wait', method: 'POST', agent: false, headers: { 'content-type': 'application/json', 'content-length': body.length } });
    rq.on('error', () => {}); rq.end(body);
    await L.sleep(400);
    rq.destroy(); // the waiting process is gone
    const t0 = Date.now();
    const gone = await L.waitFor(async () => !(await hubState()).sessions.some((s) => s.key === sid), 4000, 40);
    rep.ok(!!gone, 'crash: a session closed while idle (its `kopa wait` died) is removed', gone ? `removed ${Date.now() - t0} ms later (grace set to 700 ms for the test, default 5 s)` : 'still listed after 4 s');
    // (2) Claude killed in the middle of a turn: no Stop, no SessionEnd, no waiter
    const sid2 = 'anna-crash-midturn';
    await anna.hook('UserPromptSubmit', sid2, { prompt: '[topic:ghost] pārtaisi galveni' });
    await read(anna, sid2);
    await L.sleep(1500);
    const g = (await hubState()).sessions.find((s) => s.key === sid2);
    await janis.hook('UserPromptSubmit', 'janis-vs-ghost', { prompt: '[topic:ghost] pārtaisi galveni citādi' });
    const cf = await waitEvent('conflict', (e) => e.sessionKey === 'janis-vs-ghost', 2000);
    rep.info('crash: a session killed mid-turn (no Stop/SessionEnd)', `still listed as "${g ? g.status : 'gone'}"; the agent only marks it idle after 10 min and removes it after 30 min (hooks.js sweepStale). Meanwhile a new prompt on the same topic ${cf ? 'IS stopped by a conflict with the dead session' : 'is not flagged'}`);
    await anna.hook('SessionEnd', sid2, {}); await janis.hook('SessionEnd', 'janis-vs-ghost', {});
    // (3) a hook that arrives after SessionEnd (late PostToolUse of a tool that was still running)
    const sid3 = 'anna-late-hook';
    await anna.hook('SessionStart', sid3, {}); await anna.hook('SessionEnd', sid3, { reason: 'exit' });
    await anna.hook('PostToolUse', sid3, { tool_name: 'Read', tool_input: {}, tool_response: {} });
    await L.sleep(400);
    const z = (await hubState()).sessions.find((s) => s.key === sid3);
    rep.info('crash: a hook arriving after SessionEnd', z ? `re-creates the session as ${z.label} with nothing to end it later (simulation may be unrealistic: depends on Claude Code hook ordering)` : 'does not resurrect the session');
    await anna.hook('SessionEnd', sid3, {});
    await L.sleep(200);
  }

  // ===================================================================================== conflicts
  if (want('conflicts')) {
    await setMode('ask');
    const started = async (p, sid, prompt) => { // an active session that already works on its topic
      const n0 = mock.calls.analyze;
      await p.hook('SessionStart', sid, { source: 'startup' });
      await p.hook('UserPromptSubmit', sid, { prompt });
      await L.waitFor(() => mock.calls.analyze > n0 && mock.calls.inFlight === 0, 2000, 10);
      await read(p, sid); await L.sleep(60);
    };
    const denials = async (p, sid, n = 4) => { let d = 0; let first = null; for (let i = 0; i < n; i++) { const r = await read(p, sid); if (L.decisionOf(r) === 'deny') { d++; if (!first) first = r; } } return { d, first }; };
    const promptAndWait = async (p, sid, prompt, expectConflict = true) => {
      const n0 = eventsOf('conflict').length; const a0 = mock.calls.analyze;
      await p.hook('UserPromptSubmit', sid, { prompt });
      if (expectConflict) await L.waitFor(() => eventsOf('conflict').length > n0, 2500, 10);
      else await L.waitFor(() => mock.calls.analyze > a0 && mock.calls.inFlight === 0, 2000, 10);
      await L.sleep(80); // conflict frame hub -> agent
    };

    // D1: two people
    await started(anna, 'a-d1', '[topic:d1] uztaisi pogu sarkanu');
    await janis.hook('SessionStart', 'j-d1', {});
    await promptAndWait(janis, 'j-d1', '[topic:d1] pogai jābūt dzeltenai');
    const d1 = await denials(janis, 'j-d1');
    const a1 = await denials(anna, 'a-d1', 2);
    const a1ctx = replyText(await anna.hook('PostToolUse', 'a-d1', { tool_name: 'Read', tool_input: {}, tool_response: {} })) + replyText(a1.first);
    const told = /j-d1|janis/.test(a1ctx) || probe.events.some((e) => e.kind === 'conflict' && e.sessionKey === 'j-d1');
    rep.ok(d1.d === 1 && a1.d === 0 && /KONFLIKTS/.test(replyText(d1.first)), 'ask: intent overlap between two people → only the newer session is stopped, exactly once', `janis's session denied ${d1.d}× in 4 tool calls, anna's (older) ${a1.d}×; conflict event seen: ${told}`);
    await janis.hook('UserPromptSubmit', 'j-d1', { prompt: 'jā, tomēr turpini' });
    const acked = await waitEvent('conflict_ack', (e) => e.sessionKey === 'j-d1', 2000);
    // D4: the OLDER session continues its own work with a follow-up prompt
    await L.sleep(5200); // hub ignores prompts for 5 s after an ack (treats them as the answer)
    await promptAndWait(anna, 'a-d1', '[topic:d1] pabeidz to pašu darbu, pievieno hover', false);
    await L.sleep(250);
    const a1b = await denials(anna, 'a-d1', 3);
    rep.ok(!!acked && a1b.d === 0, 'ask: after the newer session was allowed to proceed, the OLDER session is not stopped for continuing its own task', `conflict_ack recorded: ${!!acked}; anna's follow-up prompt on her own topic → denied ${a1b.d}× ${a1b.d ? '(the pair cooldown only covers newer→older, hub raiseConflict pairKey)' : ''}`);

    // D2: two sessions of the same person
    await started(anna, 'a-d2a', '[topic:d2] pārraksti footer');
    await anna.hook('SessionStart', 'a-d2b', {});
    await promptAndWait(anna, 'a-d2b', '[topic:d2] footer vajag citādu');
    const d2b = await denials(anna, 'a-d2b'); const d2a = await denials(anna, 'a-d2a', 2);
    rep.ok(d2b.d === 1 && d2a.d === 0, 'ask: overlap between two sessions of the SAME person → newer one stopped once', `newer denied ${d2b.d}×, older ${d2a.d}×`);

    // D3: three-way
    await started(anna, 'a-d3', '[topic:d3] maini cenu tabulu');
    await janis.hook('SessionStart', 'j-d3', {});
    await promptAndWait(janis, 'j-d3', '[topic:d3] cenu tabulai cits izkārtojums');
    const j3 = await denials(janis, 'j-d3');
    await anna.hook('SessionStart', 'a-d3c', {});
    await promptAndWait(anna, 'a-d3c', '[topic:d3] cenu tabula jāpārtaisa');
    const c3 = await denials(anna, 'a-d3c'); const a3 = await denials(anna, 'a-d3', 2); const j3b = await denials(janis, 'j-d3', 2);
    rep.ok(j3.d === 1 && c3.d === 1 && a3.d === 0 && j3b.d === 0, 'ask: three-way overlap → each newcomer stopped exactly once, earlier sessions never', `2nd session denied ${j3.d}×, 3rd ${c3.d}×, 1st ${a3.d}×, 2nd again ${j3b.d}×`);

    // D5: the conflict has not been shown yet and the user sends another prompt
    await started(anna, 'a-d5', '[topic:d5] pārsauc funkciju');
    await janis.hook('SessionStart', 'j-d5', {});
    await promptAndWait(janis, 'j-d5', '[topic:d5] funkcijai cits nosaukums');
    await janis.hook('UserPromptSubmit', 'j-d5', { prompt: '[topic:d5] un pievieno testus' }); // Claude answered with text only, no tool call yet
    await L.sleep(400);
    const d5 = await denials(janis, 'j-d5');
    rep.ok(d5.d === 1, 'ask: a conflict that was never shown survives a second prompt and still stops the session once', `denied ${d5.d}× (0 = the pending conflict was dropped silently by the next UserPromptSubmit and the session edits unwarned)`);

    // D8: mode switched to off while a conflict is pending
    await started(anna, 'a-d8', '[topic:d8] maini krāsu shēmu');
    await janis.hook('SessionStart', 'j-d8', {});
    await promptAndWait(janis, 'j-d8', '[topic:d8] krāsu shēma tumšāka');
    await setMode('off'); await L.sleep(250);
    const d8 = await denials(janis, 'j-d8');
    rep.ok(d8.d === 0, 'off: switching to "off" also withdraws a conflict that is still pending', `denied ${d8.d}× after the team switched conflicts off`);

    // D7: off never blocks
    let offDenied = 0; const cf0 = eventsOf('conflict').length;
    for (let i = 0; i < 5; i++) {
      await started(anna, `a-off${i}`, `[topic:off${i}] uzdevums A`);
      await janis.hook('SessionStart', `j-off${i}`, {});
      await promptAndWait(janis, `j-off${i}`, `[topic:off${i}] uzdevums B`, false);
      await L.sleep(120);
      offDenied += (await denials(janis, `j-off${i}`, 3)).d + (await denials(anna, `a-off${i}`, 2)).d;
    }
    rep.ok(offDenied === 0 && eventsOf('conflict').length === cf0, 'off: never blocks, raises no conflicts', `denied ${offDenied}× across 5 overlapping pairs, conflict events ${eventsOf('conflict').length - cf0}`);

    // D6: latest never blocks and tells the older session
    await setMode('latest'); await L.sleep(150);
    let latestDenied = 0; let olderTold = 0; let newerTold = 0;
    for (let i = 0; i < 5; i++) {
      await started(anna, `a-lat${i}`, `[topic:lat${i}] uzdevums A`);
      await janis.hook('SessionStart', `j-lat${i}`, {});
      await promptAndWait(janis, `j-lat${i}`, `[topic:lat${i}] uzdevums B`);
      const r = await read(janis, `j-lat${i}`);
      if (L.decisionOf(r)) latestDenied++;
      if (/uzvar/.test(replyText(r))) newerTold++;
      latestDenied += (await denials(janis, `j-lat${i}`, 2)).d;
      const ra = await read(anna, `a-lat${i}`);
      if (L.decisionOf(ra)) latestDenied++;
      if (/jaunāku norādi/.test(replyText(ra))) olderTold++;
    }
    rep.ok(latestDenied === 0 && olderTold === 5 && newerTold === 5, 'latest: never blocks; the older session is notified, the newer one is told it wins', `blocked ${latestDenied}×, older session notified ${olderTold}/5, newer session informed ${newerTold}/5`);
    await setMode('ask');
    const ids = (await hubState()).sessions.filter((s) => !s.parentKey);
    for (const s of ids) await (s.user === 'anna' ? anna : janis).hook('SessionEnd', s.key, {});
    await L.sleep(200);
  }

  // ===================================================================================== burst
  if (want('burst')) {
    const sids = []; for (const p of people) for (let i = 0; i < 6; i++) sids.push([p, `${p.name}-b${i}`]);
    for (const [p, sid] of sids) await p.hook('SessionStart', sid, {});
    const syncLat = async (n, tag) => {
      const out = [];
      for (let i = 0; i < n; i++) {
        const mark = `${tag}-${i}-${L.SEED}`; const rel = `src/f${i % 12}.js`;
        fs.writeFileSync(anna.abs(rel), `// file\nexport const v = "${mark}";\n`);
        const t = Date.now();
        const got = await L.waitFor(() => (janis.read(rel) || '').includes(mark), 5000, 2);
        out.push(got ? Date.now() - t : 5000);
        await L.sleep(60);
      }
      return out;
    };
    const base = await syncLat(15, 'base');
    const a0 = mock.calls.analyze; const hookMs = []; let sent = 0;
    const burst = (async () => {
      const t0 = Date.now(); const jobs = [];
      for (let i = 0; i < 40; i++) {
        const [p, sid] = sids[i % sids.length];
        jobs.push(p.hook('UserPromptSubmit', sid, { prompt: `[topic:burst${i}] steidzams uzdevums numur ${i} ar garāku aprakstu par to, kas jādara failā src/f${i % 12}.js` }).then((r) => { hookMs.push(r.ms); sent++; }));
        jobs.push(p.hook('PreToolUse', sid, { tool_name: 'Read', tool_input: { file_path: p.abs(`src/f${i % 12}.js`) } }).then((r) => hookMs.push(r.ms)));
        await L.sleep(Math.max(0, t0 + (i + 1) * 50 - Date.now()));
      }
      await Promise.all(jobs);
      return Date.now() - t0;
    })();
    const during = await syncLat(25, 'burst');
    const burstMs = await burst;
    await L.waitFor(() => mock.calls.inFlight === 0, 5000, 20);
    const hs = await hub.stats();
    rep.ok(L.pct(hookMs, 0.95) < 20, 'burst: 40 prompts in 2 s do not delay hook replies (p95 < 20 ms)', `${sent} prompts in ${burstMs} ms; hook replies ${L.latLine(hookMs, 2)}`);
    rep.ok(L.pct(during, 0.95) < Math.max(150, 3 * L.pct(base, 0.95)), 'burst: file sync keeps its pace during the burst', `save→other disk before ${L.latLine(base)} · during ${L.latLine(during)}; AI analyses ${mock.calls.analyze - a0}, max parallel AI calls ${mock.calls.maxInFlight}; hub event-loop lag max ${hs ? hs.lagMax : '?'} ms`);
    for (const [p, sid] of sids) await p.hook('SessionEnd', sid, {});
    await L.sleep(200);
  }

  // ===================================================================================== messages
  if (want('messages')) {
    await setMode('off'); // prompts below must not trigger conflict notices
    const S = { a1: [anna, 'a-m1'], a2: [anna, 'a-m2'], j1: [janis, 'j-m1'], j2: [janis, 'j-m2'] };
    for (const [p, sid] of Object.values(S)) { await p.hook('SessionStart', sid, {}); await p.hook('UserPromptSubmit', sid, { prompt: 'strādāju' }); }
    await read(anna, 'a-m1', { agent_id: 'sub1', agent_type: 'Explore' });
    await L.sleep(300);
    const drain = async (who, extra) => { const [p, sid] = S[who] || who; let txt = ''; for (let i = 0; i < 2; i++) txt += replyText(await read(p, sid, extra)); return txt; };
    const count = (txt, m) => txt.split(m).length - 1;
    const round = async (to, marker) => {
      const r = await say(to, `ziņa ${marker}`);
      await L.sleep(250);
      const got = {};
      for (const k of Object.keys(S)) got[k] = count(await drain(k), marker);
      got.sub = count(await drain(S.a1, { agent_id: 'sub1', agent_type: 'Explore' }), marker);
      for (const k of Object.keys(S)) got[k] += count(await drain(k), marker); // must not come a second time
      return { got, delivered: r.json && r.json.delivered };
    };
    const show = (g) => Object.entries(g).map(([k, v]) => `${k}:${v}`).join(' ');
    const m1 = await round('janis', `M1x${L.SEED}`);
    rep.ok(m1.got.j1 === 1 && m1.got.j2 === 1 && m1.got.a1 === 0 && m1.got.a2 === 0 && m1.got.sub === 0, 'say → user: every main session of that user gets it exactly once, nobody else', show(m1.got));
    const label = ((await hubState()).sessions.find((s) => s.key === 'j-m2') || {}).label;
    const m2 = await round(label, `M2x${L.SEED}`);
    rep.ok(m2.got.j2 === 1 && m2.got.j1 === 0 && m2.got.a1 === 0 && m2.got.a2 === 0 && m2.got.sub === 0, `say → one session (${label}): only that session, exactly once`, show(m2.got));
    const m3 = await round('all', `M3x${L.SEED}`);
    rep.ok(['a1', 'a2', 'j1', 'j2'].every((k) => m3.got[k] === 1) && m3.got.sub === 0, 'say → all: every main session exactly once (subagents excluded)', show(m3.got));
    // idle session: delivered through the `kopa wait` long-poll (asyncRewake Stop hook), not again afterwards
    await janis.hook('Stop', 'j-m1', {});
    const waitReply = new Promise((resolve) => {
      const body = Buffer.from(JSON.stringify(janis.payload('j-m1', { waitId: 'wm1', first: true })));
      const rq = http.request({ host: '127.0.0.1', port: janis.hookPort, path: '/kopa-wait', method: 'POST', agent: false, headers: { 'content-type': 'application/json', 'content-length': body.length } }, (res) => { let b = ''; res.on('data', (c) => (b += c)); res.on('end', () => { try { resolve(JSON.parse(b)); } catch (_) { resolve({}); } }); });
      rq.on('error', () => resolve({})); rq.end(body); setTimeout(() => { rq.destroy(); resolve({ timeout: true }); }, 6000);
    });
    await L.sleep(150);
    const tW = Date.now();
    await say('janis', `ziņa M5x${L.SEED}`);
    const wr = await waitReply; const wakeMs = Date.now() - tW;
    const again = count(await drain('j1'), `M5x${L.SEED}`);
    const other = count(await drain('j2'), `M5x${L.SEED}`);
    rep.ok(wr.wake === true && count(wr.text || '', `M5x${L.SEED}`) === 1 && again === 0 && other === 1, 'say → an idle session is woken with the message, and does not get it a second time', `woken after ${wakeMs} ms: ${wr.wake === true}; repeated at its next hook ${again}×; the user's other (active) session got it ${other}×`);
    // nobody of that user is in a session right now: the first session that starts later gets it
    await endAll(janis, ['j-m1', 'j-m2']); await L.sleep(200);
    const r4 = await say('janis', `ziņa M4x${L.SEED}`);
    await L.sleep(200);
    const n1 = replyText(await janis.hook('SessionStart', 'j-late1', {})) + (await drain([janis, 'j-late1']));
    const n2 = replyText(await janis.hook('SessionStart', 'j-late2', {})) + (await drain([janis, 'j-late2']));
    const tot4 = count(n1, `M4x${L.SEED}`) + count(n2, `M4x${L.SEED}`);
    rep.ok(tot4 === 1, 'say → user with no open session: delivered exactly once when a session starts later', `first later session ${count(n1, `M4x${L.SEED}`)}×, second ${count(n2, `M4x${L.SEED}`)}× (hub said delivered to ${r4.json && r4.json.delivered} agent(s))`);
    // the recipient's agent is not connected for a moment (restart, network blip)
    await janis.stop();
    const r6 = await say('janis', `ziņa M6x${L.SEED}`);
    await janis.start();
    await L.waitFor(async () => { const s = await janis.stats(); return s && s.welcomed; }, 5000, 30);
    const n6 = replyText(await janis.hook('SessionStart', 'j-back', {})) + (await drain([janis, 'j-back']));
    rep.ok(count(n6, `M6x${L.SEED}`) === 1, 'say → user whose agent is offline for a moment: delivered once it is back', `delivered ${count(n6, `M6x${L.SEED}`)}× (hub answered "delivered: ${r6.json && r6.json.delivered}" — it keeps no inbox for agents that are not connected)`);
    // the real CLI
    const c = await L.cli(['say', '--to', 'anna', `CLIx${L.SEED}`], Object.assign({}, process.env), { cwd: janis.root });
    await L.sleep(250);
    const viaCli = count(await drain('a1'), `CLIx${L.SEED}`);
    rep.ok(c.code === 0 && viaCli === 1, '`kopa say --to anna …` from janis\'s folder reaches anna\'s session once', `exit ${c.code}, "${c.out.trim().slice(0, 60)}", delivered ${viaCli}×`);
    await setMode('ask');
  }

  const crashed = [hub, anna.child, janis.child].filter((c) => c && c.crashes.length);
  rep.ok(crashed.length === 0, 'hub and agents did not crash', crashed.map((c) => `${c.kind}: ${c.crashes[0].split('\n')[0]}`).join(' | '));
  const allHook = people.flatMap((p) => p.hookMs);
  rep.info('hook replies over the whole run', `${L.latLine(allHook, 2)}; mock AI: ${mock.calls.analyze} analyses, ${mock.calls.merge} merges`);
  probe.close();
  await Promise.all(people.map((p) => p.stop()));
  await hub.close(); mock.close();
  L.rmTmp(tmp);
}

console.log(`sim-sessions · seed ${L.SEED}${ONLY ? ' · only ' + [...ONLY].join(',') : ''}`);
main().then(() => { const code = rep.finish(); L.killAllChildren(); process.exit(code); }, (e) => { console.error(e); rep.finish(); L.killAllChildren(); process.exit(1); });
