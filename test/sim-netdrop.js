'use strict';
// sim-netdrop (extra): an established agent↔hub connection dies SILENTLY — no FIN, no RST, packets just vanish,
// as after a NAT rebinding, a Wi-Fi / VPN change, laptop sleep or a stateful firewall dropping the flow.
// New connections would work at once. How long until the agent notices and syncs again?
// Run: node test/sim-netdrop.js      SIM_SEED=n   SIM_WAIT_MS=30000 (how long to wait for the agent to notice)
const fs = require('fs');
const path = require('path');
const L = require('./sim-lib');

const rep = new L.Report('sim-netdrop');
const WAIT = Number(process.env.SIM_WAIT_MS) || 30000;

async function main() {
  const tmp = L.mkTmp('kopa-sim-netdrop-');
  const hub = await L.startHub({ data: path.join(tmp, 'hubdata'), token: 'droptok', project: 'netdrop', env: { KOPA_AI: 'off' } });
  const px = await new L.Proxy({ target: hub.port }).listen();
  const mk = async (name, port) => { const root = path.join(tmp, name); fs.mkdirSync(root, { recursive: true }); return new L.Person({ name, root, hubUrl: `http://127.0.0.1:${port}`, token: 'droptok', hookPort: await L.freePort() }); };
  const anna = await mk('anna', hub.port); const janis = await mk('janis', px.port);
  const people = [anna, janis];
  const probe = new L.Probe(hub.port, 'droptok');
  for (let i = 0; i < 5; i++) anna.write(`src/f${i}.txt`, `file ${i}\nline 2\nline 3\n`);
  await anna.start(); await janis.start();
  const c0 = await L.converge({ people, probe, timeout: 10000 });
  await janis.hook('SessionStart', 'j-1', { source: 'startup' });
  rep.ok(c0.ok, 'setup: two folders in sync, janis behind the link that is about to die', '');

  const n = px.silenceExisting();
  const t0 = Date.now();
  const ta = `tk_adrop_00001`; const tj = `tk_jdrop_00002`;
  fs.appendFileSync(anna.abs('src/f1.txt'), `anna during the drop ${ta}\n`);
  fs.appendFileSync(janis.abs('src/f2.txt'), `janis during the drop ${tj}\n`);
  await janis.hook('PostToolUse', 'j-1', { tool_name: 'Edit', tool_input: { file_path: janis.abs('src/f2.txt') }, tool_response: {} });
  let noticedAt = null; let syncedAt = null; let hubDroppedAt = null; let saidOffline = false; let lastStats = null;
  while (Date.now() - t0 < WAIT) {
    await L.sleep(250);
    lastStats = await janis.stats();
    if (noticedAt == null && lastStats && !lastStats.welcomed) noticedAt = Date.now() - t0;
    if (hubDroppedAt == null && probe.events.some((e) => e.kind === 'offline' && e.user === 'janis')) hubDroppedAt = Date.now() - t0;
    const crossed = (janis.read('src/f1.txt') || '').includes(ta) && (anna.read('src/f2.txt') || '').includes(tj);
    if (crossed) { syncedAt = Date.now() - t0; break; }
    if (!saidOffline && Date.now() - t0 > 6000) {
      const r = await janis.hook('UserPromptSubmit', 'j-1', { prompt: 'turpini darbu' });
      if (/nav savienots|nav savienojuma|nav sasniedzams/i.test(JSON.stringify(r.json || {}))) saidOffline = true;
    }
  }
  const waited = Date.now() - t0;
  rep.ok(syncedAt != null, `a connection that dies silently is noticed and replaced within ${WAIT / 1000} s`,
    syncedAt != null ? `back in sync after ${syncedAt} ms (agent noticed after ${noticedAt} ms)`
      : `${n} connection(s) silenced; after ${(waited / 1000).toFixed(0)} s janis's agent still believes it is connected (welcomed=${lastStats && lastStats.welcomed}, uploads "in flight" ${lastStats ? lastStats.inflight : '?'}); the two edits made meanwhile have not crossed; the hub ${hubDroppedAt != null ? `dropped janis after ${(hubDroppedAt / 1000).toFixed(0)} s (its own ping/pong check)` : 'has not dropped him yet either'}; janis's session was ${saidOffline ? '' : 'NOT '}told that sync is down`);
  // the kernel finally gives up (or the user restarts): the socket is reset
  px.resetAll();
  const t1 = Date.now();
  const conv = await L.converge({ people, probe, timeout: 12000 });
  const both = (anna.read('src/f2.txt') || '').includes(tj) && (janis.read('src/f1.txt') || '').includes(ta);
  rep.ok(conv.ok && both, 'once the dead socket is finally reset, both sides converge and no edit is lost', `converged ${Date.now() - t1} ms after the reset; both edits present: ${both}`);
  probe.close();
  await Promise.all(people.map((p) => p.stop()));
  await hub.close(); await px.close();
  L.rmTmp(tmp);
}

console.log(`sim-netdrop · seed ${L.SEED}`);
main().then(() => { const code = rep.finish(); L.killAllChildren(); process.exit(code); }, (e) => { console.error(e); rep.finish(); L.killAllChildren(); process.exit(1); });
