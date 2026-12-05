'use strict';
const { t } = require('../shared/lang');
// nogit log [--n 20] [--json]   the change sets of this project, newest first: who, which prompt, which files
// nogit undo [number] [--json]  take one change set back out (no number: your own newest one)
// A change set is everything one session wrote during one prompt. See src/hub/changesets.js.
const path = require('path');
const home = require('./home');

function target(args) {
  const cwd = path.resolve(args.cwd && args.cwd !== true ? String(args.cwd) : process.cwd());
  const found = home.findProject(cwd);
  if (!found) return { error: t('šī mape nav pieslēgta kopa (ieraksti /nogit:start vai /nogit:join)', 'this folder is not connected to nogit (type /nogit:start or /nogit:join)') };
  const st = home.readState();
  const proj = (st.projects || []).find((x) => x && x.root && path.resolve(x.root) === path.resolve(found.root)) || {};
  const hub = found.cfg.hub || proj.hub;
  if (!hub) return { error: t('nav zināma hub adrese', 'hub address unknown') };
  return { hub: String(hub).replace(/\/$/, ''), token: found.cfg.token || proj.token || '', user: found.cfg.user || st.name || 'cli' };
}
async function call(tgt, method, p, body) {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), 15000);
  try {
    const r = await fetch(tgt.hub + p, { method, signal: ac.signal, headers: { 'x-kopa-token': tgt.token, 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
    let j = {};
    try { j = await r.json(); } catch (_) {}
    if (r.status === 404 && !j.error) j.error = t('hub ir vecāks par šo komandu: hostam jāatjaunina kopa (/nogit:update)', 'the hub is older than this command: the host needs to update nogit (/nogit:update)');
    return { status: r.status, json: j };
  } catch (e) { return { status: 0, json: { error: t('hub nav sasniedzams: ', 'hub is not reachable: ') + ((e.cause && e.cause.code) || e.name) } }; }
  finally { clearTimeout(timer); }
}
const hm = (ts) => { const d = new Date(ts); const p = (x) => String(x).padStart(2, '0'); return `${p(d.getHours())}:${p(d.getMinutes())}`; };
function title(c) {
  if (c.kind === 'undo') return t(`atcelta kopa #${c.undoOf}`, `undo of change set #${c.undoOf}`);
  if (c.kind === 'manual') return t('labots ar roku', 'edited by hand');
  const s = String(c.prompt || '').replace(/\s+/g, ' ').trim();
  if (!s || s.startsWith('<')) return t('bez prompta', 'no prompt');
  return `"${s.length > 70 ? s.slice(0, 69) + '…' : s}"`;
}
function fileList(c, max = 4) {
  const names = c.files.map((f) => f.path + (f.deleted ? t(' (dzēsts)', ' (deleted)') : f.created ? t(' (jauns)', ' (new)') : ''));
  return names.length <= max ? names.join(', ') : `${names.slice(0, max).join(', ')} ${t(`un vēl ${names.length - max}`, `and ${names.length - max} more`)}`;
}

async function log(args = {}) {
  const tgt = target(args);
  if (tgt.error) { process.stderr.write(tgt.error + '\n'); process.exitCode = 1; return; }
  const n = Math.max(1, Math.min(300, Number(args.n) || 20));
  const r = await call(tgt, 'GET', '/api/changesets?n=' + n);
  if (r.status !== 200) { process.stderr.write((r.json.error || t('kļūda ', 'error ') + r.status) + '\n'); process.exitCode = 1; return; }
  if (args.json) { process.stdout.write(JSON.stringify(r.json, null, 2) + '\n'); return; }
  const out = [];
  const list = r.json.changesets || [];
  out.push(t(`nogit log · ${list.length} izmaiņu kopas${r.json.git ? ` · git zars ${r.json.git.branch}` : ''}`, `nogit log · ${list.length} change sets${r.json.git ? ` · git branch ${r.json.git.branch}` : ''}`));
  if (!list.length) out.push(t('(vēl nav nevienas: kopa rodas, kad sesija pabeidz gājienu, kurā mainīja failus)', '(none yet: a change set appears when a session finishes a turn in which it changed files)'));
  for (const c of list) {
    const state = c.status === 'open' ? t(' · vēl top', ' · in progress') : c.undone ? ` · ${t('ATCELTA', 'UNDONE')}${c.undoneBy ? ' (' + c.undoneBy + ')' : ''}` : '';
    out.push(`#${String(c.seq).padEnd(4)} ${hm(c.startedAt)}  ${(c.label || c.user || '?').padEnd(12)} ${title(c)}${state}`);
    out.push(`      ${fileList(c)}${c.commit ? `  · ${c.commit.slice(0, 8)}` : ''}`);
  }
  out.push('');
  out.push(t('Atcelt vienu kopu: /nogit:undo <numurs>', 'Undo one change set: /nogit:undo <number>'));
  process.stdout.write(out.join('\n') + '\n');
}

async function undo(args = {}) {
  const tgt = target(args);
  if (tgt.error) { process.stderr.write(tgt.error + '\n'); process.exitCode = 1; return; }
  // bin/kopa.js strips the command name, so the number is the first positional (`nogit undo 12`)
  const raw = (args._ && args._.find((x) => x !== 'undo')) || args.seq || args.id || '';
  const seq = Number(String(raw).replace(/^#/, '')) || 0;
  if (raw && !seq) { process.stderr.write(t(`"${raw}" nav kopas numurs. Numurus rāda /nogit:log\n`, `"${raw}" is not a change set number. /nogit:log shows the numbers\n`)); process.exitCode = 1; return; }
  const r = await call(tgt, 'POST', '/api/changesets/undo', { seq: seq || undefined, from: tgt.user });
  if (args.json) { process.stdout.write(JSON.stringify(r.json, null, 2) + '\n'); if (r.status !== 200) process.exitCode = 1; return; }
  if (r.status !== 200) { process.stderr.write((r.json.error || t('kļūda ', 'error ') + r.status) + '\n'); process.exitCode = 1; return; }
  try { require('./telemetry').track('undo', { token: tgt.token }); } catch (_) {}
  const j = r.json;
  const out = [];
  if (j.done.length) out.push(t(`Atcelta kopa #${j.seq} (${j.by}): ${j.done.join(', ')}`, `Undid change set #${j.seq} (${j.by}): ${j.done.join(', ')}`));
  else out.push(t(`Kopa #${j.seq} (${j.by}): nekas nav atcelts.`, `Change set #${j.seq} (${j.by}): nothing was undone.`));
  for (const k of j.kept || []) out.push(t(`  palika kā ir: ${k.path} (${k.why})`, `  kept as is: ${k.path} (${k.why})`));
  if (j.done.length) out.push(t('Faili visiem jau ir atjaunoti. Atcelšana pati ir jauna kopa, to var atcelt tāpat.', 'Everyone already has the restored files. The undo is a change set itself and can be undone the same way.'));
  process.stdout.write(out.join('\n') + '\n');
}

module.exports = { log, undo };
