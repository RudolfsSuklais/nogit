'use strict';
const { t } = require('../shared/lang');
// kopa trace [--n 120] [--json] — the coordinator's decisions as one timeline: every prompt, how long the
// analysis took, whether a conflict was raised or why not, who was told, which write waited and for how long.
// Hub lines come from the hub (/api/trace), "es" lines from this machine's own hooks (~/.kopa/trace.log).
const fs = require('fs');
const path = require('path');
const home = require('./home');
const versionMod = require('./version');

async function getJson(url, headers, ms = 5000) {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), ms);
  try { const r = await fetch(url, { signal: ac.signal, headers }); return r.status === 200 ? await r.json() : { error: 'HTTP ' + r.status }; }
  catch (e) { return { error: (e.cause && e.cause.code) || e.name || String(e) }; }
  finally { clearTimeout(timer); }
}
function tailLines(file, n) {
  try { return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).slice(-n).map((l) => { try { return JSON.parse(l); } catch (_) { return null; } }).filter(Boolean); }
  catch (_) { return []; }
}
const hms = (ts) => { const d = new Date(ts); const p = (x, n = 2) => String(x).padStart(n, '0'); return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}.${p(d.getMilliseconds(), 3)}`; };
const WHY = {
  'other-is-newer': t('otra sesija deva jaunāku norādi (to izšķir viņas analīze)', 'the other session got a newer instruction (its analysis decides)'),
  'question-open': t('šim pārim jau ir atvērts jautājums', 'this pair already has an open question'),
  'already-known': t('šī sesija par otras darbu jau zina, un otra neko jaunu nav prasījusi', 'this session already knows about the other one\'s work, and the other has asked nothing new'),
  repeat: t('tas pats prompts atkārtoti', 'the same prompt again'), 'same-family': t('tā pati sesija', 'the same session'),
};
function line(r) {
  switch (r.kind) {
    case 'prompt': return `${r.session}  ${t('prompts', 'prompt')}${r.seq ? ' #' + r.seq : ''}: "${r.text || ''}"${r.skipped ? `  [${t('nav analizēts', 'not analysed')}: ${r.skipped}]` : ''}${r.mode ? `  [${r.mode}]` : ''}`;
    case 'analysis': return `${r.session}  ${t('analīze sākta', 'analysis started')} (${r.ai}) ${t('pret', 'against')}: ${(r.others || []).join(', ') || t('nevienu', 'none')}${r.gate ? t('  · rakstīšana gaida spriedumu', '  · writes wait for the verdict') : ''}`;
    case 'verdict': return `${r.session}  ${t('spriedums pēc', 'verdict after')} ${r.ms} ms (${r.source}): ${r.conflictWith ? t('KONFLIKTS ar ', 'CONFLICT with ') + r.conflictWith : t('nav konflikta', 'no conflict')}${r.stale ? t('  [novecojis: ir jaunāks prompts]', '  [stale: there is a newer prompt]') : ''}`;
    case 'raise': return `${r.session} ↔ ${r.with}  ${r.mode === 'latest' ? t('JAUNĀKAIS UZVAR: uzvar ', 'NEWEST WINS: winner ') + r.session : t('JAUTĀJUMS sesijai ', 'QUESTION for session ') + r.session}${r.provisional ? t(' (pagaidu, heuristika)', ' (provisional, heuristic)') : ''}  ${r.reason || ''}`;
    case 'skip': return `${r.session} ↔ ${r.with || '?'}  ${t('konflikts NAV pacelts', 'conflict NOT raised')}: ${WHY[r.why] || r.why}`;
    case 'notify': return `→ ${r.to}  ${t('paziņojums', 'notice')} (${r.as === 'latest' ? t('jaunāka norāde uzvar', 'newer instruction wins') : 'FYI'}${r.quiet ? t(', kluss', ', quiet') : t(', modina', ', wakes')})`;
    case 'gate': return `${r.session}  ${t('rakstīšana', 'writes')} ${r.closed ? t('AIZTURĒTA', 'HELD') + (r.why ? ` (${r.why === 'own' ? t('sava analīze', 'own analysis') : r.why})` : '') : t('atļauta', 'allowed')}`;
    case 'ack': return `${r.session}  ${t('atbilde', 'answer')}: ${r.decision === 'dismiss' ? t('jautājums atcelts (jauns uzdevums)', 'question dismissed (new task)') : r.decision === 'proceed' ? t('turpināt tāpat', 'go ahead anyway') : t('atcelt', 'cancel')}`;
    case 'cancel': return `${r.session} ↔ ${r.with}  ${t('brīdinājums atsaukts', 'warning withdrawn')} (${r.why})`;
    case 'mode': return `${t('režīms', 'mode')}: ${r.mode}${r.by ? ' (' + r.by + ')' : ''}`;
    case 'changeset': return `${t('kopa', 'change set')} #${r.seq}  ${r.by}: ${r.n === 1 ? (r.files || [])[0] : r.n + t(' faili', ' files')}${r.kind !== 'session' ? ' (' + (r.kind === 'undo' ? t('atcelšana', 'undo') : t('ar roku', 'by hand')) + ')' : ''}`;
    case 'commit': return `${t('kopa', 'change set')} #${r.seq}  git: ${r.commit ? r.commit + ' → ' + r.branch : r.error ? t('KĻŪDA ', 'ERROR ') + r.error : t('nav ko komitēt (', 'nothing to commit (') + r.skipped + ')'}`;
    case 'undo': return `${t('kopa', 'change set')} #${r.seq}  ${t('ATCELTA', 'UNDONE')} (${r.by || '?'}): ${(r.done || []).join(', ') || t('nekas', 'nothing')}${(r.kept || []).length ? t(' · palika: ', ' · kept: ') + r.kept.join(', ') : ''}`;
    case 'lead': return `${r.session} ↔ ${r.with}  ${t('KOMANDAS VADĪTĀJS', 'TEAM LEAD')}: ${r.decision === 'new' ? t('uzvar ', 'winner ') + r.session : r.decision === 'old' ? t('paliek ', 'keeps ') + r.with : r.decision === 'both' ? t('abi var', 'both go ahead') : t('jautā cilvēkam', 'asks a person')} (${r.basis}) ${r.reason || ''}`;
    case 'gate-wait': return `${r.session}  ${r.tool} ${t('gaidīja', 'waited')} ${r.ms} ms (${r.why === 'own' ? t('sava analīze', 'own analysis') : r.why || '?'}) → ${r.result}`;
    case 'deny': return `${r.session}  ${r.tool} ${t('APTURĒTS', 'STOPPED')}: ${r.why === 'lost' ? t('jaunāka norāde no ', 'newer instruction from ') + (r.from || '?') : t('konflikta jautājums (', 'conflict question (') + (r.with || '?') + ')'}`;
    case 'answer': return `${r.session}  ${t('lietotāja atbilde', 'user answer')}: ${r.decision}${r.menu ? t(' (izvēlne)', ' (menu)') : ''}`;
    default: return `${r.kind} ${JSON.stringify(r)}`;
  }
}

async function run(args = {}) {
  const cwd = path.resolve(args.cwd && args.cwd !== true ? String(args.cwd) : process.cwd());
  const n = Math.max(10, Math.min(2000, Number(args.n) || 120));
  const v = versionMod.info();
  const found = home.findProject(cwd);
  const st = home.readState();
  let agent = null;
  try {
    const port = home.agentPort();
    if (await home.ping(port, 700)) agent = (await home.request(port, 'GET', '/kopa-ctl/status?cwd=' + encodeURIComponent(cwd), null, { timeoutMs: 4000, headers: { 'x-kopa-ctl': st.ctlToken || '' } })).json;
  } catch (_) { agent = null; }
  let hub = { error: t('šī mape nav pieslēgta kopa', 'this folder is not connected to nogit') };
  const proj = found ? (st.projects || []).find((x) => x && x.root && path.resolve(x.root) === path.resolve(found.root)) : null;
  const hubUrl = (found && found.cfg.hub) || (proj && proj.hub);
  const token = (found && found.cfg.token) || (proj && proj.token) || '';
  if (hubUrl) hub = await getJson(`${String(hubUrl).replace(/\/$/, '')}/api/trace?n=${n}`, { 'x-kopa-token': token });
  const mine = tailLines(path.join(home.kopaHome(), 'trace.log'), n).map((r) => ({ ...r, src: t('es ', 'me ') }));
  const theirs = (hub.trace || []).map((r) => ({ ...r, src: 'hub' }));
  const all = [...theirs, ...mine].sort((a, b) => a.ts - b.ts).slice(-n);
  if (args.json) { process.stdout.write(JSON.stringify({ cli: v, agent: agent && { version: agent.version, built: agent.built }, hub: { version: hub.version, mode: hub.mode, ai: hub.ai, error: hub.error }, trace: all }, null, 2) + '\n'); return; }
  const out = [];
  out.push(`${t('kopa trace · komanda', 'nogit trace · command')} ${versionMod.label(v)} · ${t('fona process', 'background process')} ${agent ? (agent.version || '?') + (agent.built ? ' (' + String(agent.built).replace('T', ' ').slice(0, 16) + ')' : '') : t('NEDARBOJAS', 'NOT RUNNING')} · hub ${hub.version || (hub.error ? t('nav sasniedzams: ', 'not reachable: ') + hub.error : t('vecāks par 0.2.5', 'older than 0.2.5'))}`);
  if (hub.mode) out.push(`${t('režīms', 'mode')}: ${hub.mode} · AI: ${hub.ai}`);
  if (agent && agent.built && v.built && agent.built !== v.built) out.push(t('⚠ fona process ir citā versijā nekā spraudnis: aizver Claude un atver no jauna.', '⚠ the background process runs a different version than the plugin: close Claude and open it again.'));
  if (hub.version && agent && agent.version && hub.version !== agent.version) out.push(t(`⚠ hub ir ${hub.version}, šis dators ${agent.version}: abiem jābūt vienā versijā (/nogit:update).`, `⚠ the hub is ${hub.version}, this computer ${agent.version}: both must run the same version (/nogit:update).`));
  out.push('');
  if (!all.length) out.push(t('(vēl nav neviena ieraksta)', '(no entries yet)'));
  for (const r of all) out.push(`${hms(r.ts)}  ${r.src}  ${line(r)}`);
  process.stdout.write(out.join('\n') + '\n');
}

module.exports = { run, line };
