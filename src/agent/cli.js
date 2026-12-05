'use strict';
const { t } = require('../shared/lang');
// nogit status | say | open | conflicts
const { spawn } = require('child_process');
const { readConfig, findRoot, httpBase, userError } = require('./config');
const ui = require('./ui');
const versionMod = require('./version');
const upgrade = require('./upgrade');

function loadCfg(args) {
  const root = findRoot(args && args.root ? args.root : process.cwd());
  const cfg = root ? readConfig(root) : null;
  if (!cfg) throw userError(t('Šī mape nav pieslēgta kopa. Claude Code ieraksti /nogit:start (jauns projekts) vai /nogit:join <saite>.', 'This folder is not connected to nogit. In Claude Code type /nogit:start (new project) or /nogit:join <link>.'));
  return cfg;
}

async function api(cfg, p, opts = {}) {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), 5000);
  try {
    const sep = p.includes('?') ? '&' : '?';
    const r = await fetch(`${httpBase(cfg.hub)}${p}${sep}token=${encodeURIComponent(cfg.token)}`, {
      method: opts.method || 'GET',
      headers: { 'content-type': 'application/json', 'x-kopa-token': cfg.token },
      body: opts.body ? JSON.stringify(opts.body) : undefined,
      signal: ac.signal,
    });
    const txt = await r.text();
    let j = {};
    try { j = txt ? JSON.parse(txt) : {}; } catch (_) { j = {}; }
    if (r.status === 401) throw userError(t('hub atteica: nepareizs token', 'hub refused: wrong token'));
    if (!r.ok) throw userError(t('hub atbildēja HTTP ', 'hub answered HTTP ') + `${r.status}${j && j.error ? ': ' + j.error : ''}`);
    return j;
  } catch (e) {
    if (e.userFacing) throw e;
    if (e.name === 'AbortError') throw userError(t('hub neatbild (', 'hub does not answer (') + cfg.hub + ')');
    if (e.cause && e.cause.code) throw userError(t('hub nav sasniedzams', 'hub is not reachable') + ` (${e.cause.code}): ${cfg.hub}`);
    throw e;
  } finally {
    clearTimeout(timer);
  }
}

// Sessions of one person, compact enough for 6+ sessions each: working ones in full, idle ones collapsed.
function personBlock(u, name, mine, online, now) {
  const { c, G } = u;
  const mains = mine.filter((s) => !s.agentId).sort((a, b) => num(a.label) - num(b.label));
  const subsOf = (s) => mine.filter((x) => x.agentId && (x.parentKey === s.key || String(x.key).startsWith(s.key + ':')));
  const working = mains.filter((s) => s.status === 'working');
  const idle = mains.filter((s) => s.status !== 'working');
  const bits = [online ? c.ok(G.on) + t(' tiešsaistē', ' online') : c.dim(G.off + t(' nav tiešsaistē', ' offline'))];
  if (mains.length) bits.push(`${ui.sessionsWord(mains.length)}${working.length ? ` (${working.length} ${t('strādā', 'working')})` : ''}`);
  u.line(`${u.person(name)} ${bits.join(c.dim(u.sep))}`);
  if (!mains.length) return;
  const labelW = Math.max(...mains.map((s) => sid(s).length));
  const rows = working.map((s) => {
    const subs = subsOf(s);
    const right = [];
    const what = [ui.verb(s.currentTool), ui.base(s.currentFile)].filter(Boolean).join(' ');
    if (what) right.push(what);
    right.push(ui.ago(s.lastActivityAt, now));
    if (subs.length) right.push(`+${subs.length} ${subs.length === 1 ? t('palīgs', 'helper') : t('palīgi', 'helpers')}`);
    return { s, tail: right.join(u.sep) };
  });
  // one task column per person, so the right-hand side lines up however long the titles are
  const maxTail = Math.max(0, ...rows.map((r) => u.vlen(r.tail)));
  const taskW = Math.max(16, Math.min(44, u.width - 6 - labelW - 2 - maxTail - 2));
  for (const { s, tail } of rows) {
    u.line(`  ${c.ok(G.run)} ${u.pad(sid(s), labelW)}  ${u.pad(u.trunc(s.task || s.lastPrompt || t('strādā', 'working'), taskW), taskW)}  ${c.dim(tail)}`);
  }
  if (idle.length) {
    const head = `  ${c.dim(G.idle)} ${idle.length === mains.length ? '' : '+'}${idle.length} ${t('gaida', 'idle')}: `;
    const room = Math.max(10, u.width - 2 - u.vlen(head));
    const parts = [];
    let used = 0;
    for (const s of idle) {
      const item = `${sid(s)}${s.task ? ' ' + u.trunc(s.task, 24) : ''}`;
      if (parts.length && used + item.length + 3 > room) { parts.push(G.ell); break; }
      parts.push(item); used += item.length + 3;
    }
    u.line(head + c.dim(parts.join(u.sep)));
  }
}
const num = (label) => { const m = /#(\d+)/.exec(label || ''); return m ? Number(m[1]) : 0; };
const sid = (s) => { const m = /#\d+.*$/.exec(s.label || ''); return m ? m[0] : String(s.label || s.key || '?'); };

// Plugin mode: which code is really running. The hooks and the hub are answered by the machine agent, so ITS
// version is the one that matters, not the version of this CLI process. An agent older than this CLI is
// replaced on the way (same as start / join); what still differs afterwards becomes a one-line warning.
// Never throws.
async function versions(cfg, root) {
  const cli = upgrade.pick(versionMod.info());
  const v = { cli, agent: null, hub: null, running: null, upgraded: null, warnings: [] };
  if (!cfg || cfg.mode !== 'plugin') return v;
  const num = (x, y) => upgrade.cmp({ version: x }, { version: y });
  const name = (x, other) => (x.version === other.version ? versionMod.label(x) : x.version);
  try {
    const ctl = require('./ctl');
    const fa = await ctl.freshAgent({ spawn: false });
    v.running = !!fa.running;
    if (fa.replaced) v.upgraded = ctl.upgradeLine();
    let st = null;
    if (fa.running) { try { st = await ctl.call('GET', 'status?cwd=' + encodeURIComponent(root || process.cwd()), null, { spawn: false, timeoutMs: 4000 }); } catch (_) { st = null; } }
    const a = st || fa.agent;
    if (a && a.version) v.agent = upgrade.pick(a);
    if (!v.running) {
      v.warnings.push(t('Fona process nedarbojas: faili šobrīd netiek sinhronizēti. Tas palaižas pats, kad projekta mapē atver Claude.', 'The background process is not running: files are not syncing right now. It starts by itself when you open Claude in the project folder.'));
    } else if (v.agent) {
      const d = upgrade.cmp(cli, v.agent);
      if (d > 0) v.warnings.push(t(`Fona process vēl darbojas ar veco kopa ${name(v.agent, cli)} (spraudnis ir ${name(cli, v.agent)}): ieraksti /nogit:stop un atver Claude no jauna.`, `The background process still runs the old nogit ${name(v.agent, cli)} (the plugin is ${name(cli, v.agent)}): type /nogit:stop and open Claude again.`));
      else if (d < 0) v.warnings.push(t(`Šī Claude sesija lieto vecāku kopa ${name(cli, v.agent)}, fona process ir ${name(v.agent, cli)}: ieraksti /nogit:update un atver Claude no jauna.`, `This Claude session uses an older nogit ${name(cli, v.agent)}, the background process is ${name(v.agent, cli)}: type /nogit:update and open Claude again.`));
    }
    const p = st && st.project;
    if (p && p.hubVersion) {
      v.hub = String(p.hubVersion);
      const mine = (v.agent || cli).version;
      // the host's hub runs inside this very agent; only a guest can meet a hub of another version
      if (p.role !== 'host' && num(v.hub, mine) < 0) v.warnings.push(t(`Projekta hub darbojas ar vecāku kopa ${v.hub} (tev ir ${mine}): /nogit:update jāpalaiž tam, kurš hostē projektu.`, `The project hub runs an older nogit ${v.hub} (you have ${mine}): the person hosting the project needs to run /nogit:update.`));
      else if (p.role !== 'host' && num(v.hub, mine) > 0) v.warnings.push(t(`Projekta hub darbojas ar jaunāku kopa ${v.hub} (tev ir ${mine}): tev jāpalaiž /nogit:update.`, `The project hub runs a newer nogit ${v.hub} (you have ${mine}): run /nogit:update.`));
    }
  } catch (_) { /* status must work without the agent */ }
  return v;
}

async function status(args = {}) {
  const cfg = loadCfg(args);
  const ver = await versions(cfg, findRoot(args && args.root ? args.root : process.cwd()));
  let data;
  try {
    data = await api(cfg, '/api/state');
  } catch (e) {
    if (!e.userFacing) throw e;
    if (args.json) { process.stdout.write(JSON.stringify({ ok: false, hub: cfg.hub, error: e.message, versions: ver }, null, 2) + '\n'); return null; }
    const u = ui.make();
    if (ver.upgraded) u.raw(ver.upgraded);
    u.head(t('nav savienojuma', 'no connection'))
      .bad(e.message)
      .line(cfg.mode === 'plugin'
        ? t('Ja projektu hostē cits cilvēks, viņa saite var būt mainījusies: palūdz jaunu un ieraksti /nogit:join <saite>.', 'If someone else hosts the project, their link may have changed: ask for a new one and type /nogit:join <link>.')
        : t('Pārbaudi, vai hub darbojas (kopa hub) un vai adrese ir pareiza.', 'Check that the hub is running (kopa hub) and that the address is right.'));
    for (const w of ver.warnings) u.warn(w);
    u.print();
    process.exitCode = 1;
    return null;
  }
  if (args.json) { data.versions = ver; process.stdout.write(JSON.stringify(data, null, 2) + '\n'); return data; }
  const st = data.state || data;
  const sessions = st.sessions || [];
  const claims = st.claims || [];
  const online = st.online || [];
  const mode = (data.settings && data.settings.conflictMode) || (st.settings && st.settings.conflictMode) || st.conflictMode;
  const u = ui.make();
  const { c } = u;
  if (ver.upgraded) u.raw(ver.upgraded);
  // the version shown is the one of the running agent (plugin mode), not of this CLI process
  u.head(c.bold(data.project || t('projekts', 'project')), mode ? `${t('ja abi grib vienu', 'on overlap')}: ${ui.MODE_NAMES[mode] || mode}` : null, c.dim('v' + (ver.agent || ver.cli).version));
  const users = [...new Set([...online.filter((o) => o.role === 'agent').map((o) => o.user), ...sessions.map((s) => s.user)])].sort();
  if (!users.length) u.line(c.dim(t('Neviens vēl nav pieslēdzies.', 'Nobody has connected yet.')));
  const now = Date.now();
  for (const name of users) {
    u.blank();
    personBlock(u, name, sessions.filter((s) => s.user === name), online.some((o) => o.user === name && o.role === 'agent'), now);
  }
  if (!sessions.length && users.length) u.blank().line(c.dim(t('Neviena Claude sesija nav atvērta. Projekta mapē palaid: claude', 'No Claude session is open. In the project folder run: claude')));
  if (claims.length) {
    const shown = claims.slice(0, 4).map((x) => `${ui.base(x.path)} (${x.label || x.user})`);
    u.blank().line(`${c.dim(t('Šobrīd rediģē', 'Being edited'))}  ${u.trunc(shown.join(', ') + (claims.length > 4 ? ` +${claims.length - 4}` : ''), u.width - 18)}`);
  }
  if (ver.warnings.length) {
    u.blank();
    for (const w of ver.warnings) u.warn(w);
  }
  u.print();
  return data;
}

// to: "all" | "visi" | user name | session label (anna#2) — the hub resolves it
const isAll = (to) => /^(all|visi|\*)$/i.test(to);

// Who gets the message and when: an idle session is woken, a working one sees it at its next step, a person with
// no open session sees it when they open Claude, a person who is offline gets it when they connect.
function recipients(st, to, me) {
  const sessions = (st && st.sessions) || [];
  const online = new Set(((st && st.online) || []).filter((o) => o.role === 'agent').map((o) => o.user));
  const mains = sessions.filter((s) => !s.agentId && !s.parentKey);
  const one = (user, list) => ({
    user, online: online.has(user),
    idle: list.filter((s) => s.status !== 'working').length,
    working: list.filter((s) => s.status === 'working').length,
  });
  if (isAll(to)) {
    const users = [...new Set([...online, ...mains.map((s) => s.user)])].filter((u) => u !== me).sort();
    return users.map((u) => one(u, mains.filter((s) => s.user === u)));
  }
  const byLabel = mains.find((s) => String(s.label || '').toLowerCase() === to.toLowerCase());
  if (byLabel) return [Object.assign(one(byLabel.user, [byLabel]), { label: byLabel.label })];
  const user = [...online, ...mains.map((s) => s.user)].find((u) => String(u).toLowerCase() === to.toLowerCase()) || to;
  return [one(user, mains.filter((s) => s.user === user))];
}

function when(u, r, queued) {
  const n = (k, a, b) => `${k} ${k === 1 ? a : b}`;
  if (!r.online) return queued ? t('nav tiešsaistē: saņems, kad pieslēgsies', 'offline: gets it when they connect') : t('nav tiešsaistē', 'offline');
  if (!r.idle && !r.working) return t('tiešsaistē, bet neviena Claude sesija nav atvērta: ieraudzīs, kad atvērs', 'online, but no Claude session is open: sees it when one opens');
  const bits = [];
  if (r.idle) bits.push(`${n(r.idle, t('sesija gaida un tiek pamodināta', 'idle session is woken up'), t('sesijas gaida un tiek pamodinātas', 'idle sessions are woken up'))}`);
  if (r.working) bits.push(`${n(r.working, t('sesija strādā un ieraudzīs nākamajā solī', 'working session sees it at its next step'), t('sesijas strādā un ieraudzīs nākamajā solī', 'working sessions see it at their next step'))}`);
  return bits.join(', ');
}

async function say(args = {}) {
  const cfg = loadCfg(args);
  const text = (args._ || []).join(' ').trim();
  if (!text) throw userError(t('Lietošana: nogit say [--to <vārds|anna#2|all>] <teksts>', 'Usage: nogit say [--to <name|anna#2|all>] <text>'));
  const to = args.to && args.to !== true ? String(args.to).trim().replace(/^@/, '') : 'all';
  // who is there right now (before sending, so "idle" means idle when the message arrived); never fatal
  let st = null;
  try { const d = await api(cfg, '/api/state'); st = (d && d.state) || d; } catch (_) { st = null; }
  const r = await api(cfg, '/api/message', { method: 'POST', body: { to, text, from: cfg.user } });
  const n = r && typeof r.delivered === 'number' ? r.delivered : null;
  const queued = r && typeof r.queued === 'number' ? r.queued : 0;
  const rec = st ? recipients(st, to, cfg.user) : [];
  if (args.json) {
    process.stdout.write(JSON.stringify({ ok: true, to, text, delivered: n, queued, recipients: rec }, null, 2) + '\n');
    return { to, text, result: r, recipients: rec };
  }
  const u = ui.make();
  const whom = isAll(to) ? t('visiem', 'everyone') : u.person(to);
  u.head(t('ziņa', 'message'));
  const reached = rec.filter((x) => x.online);
  if (n === 0 && !queued && !reached.length) {
    u.warn(t(`Nosūtīts ${whom}, bet šobrīd neviens nav pieslēdzies, kam to piegādāt.`, `Sent to ${whom}, but nobody is connected right now to deliver it to.`));
  } else if (n === 0 && queued) {
    u.ok(t(`Nosūtīts ${whom}`, `Sent to ${whom}`)).line(u.c.dim(isAll(to) ? t('Neviens nav tiešsaistē: saņems, kad pieslēgsies.', 'Nobody is online: they get it when they connect.') : `${rec[0] ? rec[0].user : to} ${t('nav tiešsaistē: saņems, kad pieslēgsies.', 'is offline: gets it when they connect.')}`));
  } else {
    if (rec.length === 1) u.ok(`${t(`Nosūtīts ${whom}`, `Sent to ${whom}`)} ${u.c.dim(u.G.dot + ' ' + when(u, rec[0], queued))}`);
    else u.ok(t(`Nosūtīts ${whom}`, `Sent to ${whom}`));
    if (rec.length > 1) for (const x of rec.slice(0, 4)) u.line(`${u.person(x.label || x.user)}  ${u.c.dim(when(u, x, queued))}`);
    if (rec.length > 4) u.line(u.c.dim(t(`… un vēl ${rec.length - 4}`, `… and ${rec.length - 4} more`)));
    if (!rec.length && n) u.line(u.c.dim(t(`saņem ${n} ${n === 1 ? 'dators' : 'datori'}`, `received by ${n} ${n === 1 ? 'computer' : 'computers'}`)));
  }
  u.print();
  return { to, text, result: r, recipients: rec };
}

const MODES = {
  auto: t('AI komandas vadītājs pats izlemj pēc projekta mērķiem (NOGIT.md) un pasaka abiem, kāpēc', 'the AI team lead decides by the project goals (NOGIT.md) and tells both sessions why'),
  ask: t('jaunākā sesija apstājas un pajautā cilvēkam', 'the newer session stops and asks a person'),
  latest: t('jaunākā norāde turpina bez jautāšanas, otrai sesijai paziņo', 'the newest instruction goes ahead without asking, the other session is told'),
  off: t('konfliktus nemeklē (failu apvienošana paliek automātiska)', 'no overlap checks (file merging stays automatic)'),
};

async function conflicts(args = {}) {
  const cfg = loadCfg(args);
  const mode = String((args._ || [])[0] || '').toLowerCase();
  const u = ui.make();
  const row = (m, cur) => `${m === cur ? u.c.ok(u.G.on) : u.c.dim(u.G.off)} ${u.pad(m, 6)}  ${u.pad(ui.MODE_NAMES[m], 15)}  ${u.c.dim(MODES[m])}`;
  if (!mode) {
    const data = await api(cfg, '/api/state');
    const cur = (data.settings && data.settings.conflictMode) || (data.state && data.state.settings && data.state.settings.conflictMode) || (data.state && data.state.conflictMode) || '?';
    if (args.json) { process.stdout.write(JSON.stringify({ mode: cur }, null, 2) + '\n'); return { mode: cur }; }
    u.head(t('ja abi grib vienu un to pašu', 'when two sessions want the same thing'));
    for (const m of Object.keys(MODES)) u.line(row(m, cur));
    u.blank().line(u.c.dim(t('Mainīt: /nogit:mode <auto|ask|latest|off>', 'Change: /nogit:mode <auto|ask|latest|off>'))).print();
    return { mode: cur };
  }
  if (!MODES[mode]) throw userError(t('Lietošana: nogit conflicts <auto|ask|latest|off>', 'Usage: nogit conflicts <auto|ask|latest|off>'));
  const r = await api(cfg, '/api/settings', { method: 'POST', body: { conflictMode: mode, from: cfg.user } });
  const now = (r && (r.conflictMode || (r.settings && r.settings.conflictMode))) || mode;
  if (args.json) { process.stdout.write(JSON.stringify({ mode: now }, null, 2) + '\n'); return { mode: now, result: r }; }
  u.head(t('ja abi grib vienu un to pašu', 'when two sessions want the same thing'))
    .ok(`${t('Visai komandai tagad', 'For the whole team now')}: ${u.c.bold(ui.MODE_NAMES[now] || now)} (${now})`)
    .line(u.c.dim(MODES[now] || ''))
    .print();
  return { mode: now, result: r };
}

// nogit agents — every person's agents on one screen (the terminal version of the team view):
// label, state (working / needs you / broke / idle / offline), task, current file.
async function agents(args = {}) {
  const cfg = loadCfg(args);
  let data; let csList = [];
  try { data = await api(cfg, '/api/state'); } catch (e) { if (!e.userFacing) throw e; if (args.json) { process.stdout.write(JSON.stringify({ ok: false, error: e.message }, null, 2) + '\n'); return null; } ui.make().head(t('aģenti', 'agents')).bad(e.message).print(); process.exitCode = 1; return null; }
  try { const d = await api(cfg, '/api/changesets?n=100'); csList = (d && d.changesets) || []; } catch (_) { csList = []; }
  const st = data.state || data;
  const sessions = (st.sessions || []).filter((s) => !s.agentId && !s.parentKey);
  const online = new Set((st.online || []).filter((o) => o.role === 'agent').map((o) => String(o.user).toLowerCase()));
  // newest closed change set per session -> did it leave the app broken?
  const brokeBy = new Map();
  for (const c of csList) {
    if (c.status !== 'closed' || c.kind === 'undo' || c.undone || !c.sessionKey || !c.check) continue;
    const prev = brokeBy.get(c.sessionKey);
    if (!prev || c.seq > prev.seq) brokeBy.set(c.sessionKey, c);
  }
  const stateOf = (s) => {
    if (!online.has(String(s.user).toLowerCase())) return { key: 'off', label: t('bezsaistē', 'offline') };
    if (s.status === 'working') return { key: 'work', label: t('strādā', 'working') };
    const b = brokeBy.get(s.key);
    if (b && b.check && b.check.ok === false) return { key: 'broke', label: t('salūza', 'broke something') };
    return { key: 'idle', label: t('gaida', 'idle') };
  };
  const rows = sessions.map((s) => ({ s, state: stateOf(s) }));
  if (args.json) { process.stdout.write(JSON.stringify({ ok: true, agents: rows.map((r) => ({ label: r.s.label, user: r.s.user, state: r.state.key, task: r.s.task || r.s.lastPrompt || null, file: r.s.currentFile || null })) }, null, 2) + '\n'); return rows; }
  const u = ui.make();
  const { c } = u;
  u.head(c.bold(data.project || t('projekts', 'project')), `${rows.length} ${rows.length === 1 ? t('aģents', 'agent') : t('aģenti', 'agents')}`);
  const users = [...new Set(sessions.map((s) => s.user))].sort(userSort);
  const glyph = { work: c.ok(u.G.run), broke: c.bad ? c.bad('✗') : '✗', idle: c.dim(u.G.idle), off: c.dim(u.G.off) };
  for (const name of users) {
    u.blank().line(u.person(cap(name)));
    for (const { s, state } of rows.filter((r) => r.s.user === name).sort((a, b) => num(a.s.label) - num(b.s.label))) {
      const tail = [state.label, s.currentFile ? ui.base(s.currentFile) : ''].filter(Boolean).join(c.dim(u.sep));
      u.line(`  ${glyph[state.key] || u.G.idle} ${u.pad(sid(s), 10)}  ${u.pad(u.trunc(s.task || s.lastPrompt || '', 40), 40)}  ${c.dim(tail)}`);
    }
  }
  if (!rows.length) u.blank().line(c.dim(t('Neviena sesija nav atvērta.', 'No session is open.')));
  u.print();
  return rows;
}

// nogit lang [en|lv] — the language of everything people see. English by default; Latvian when turned on.
// Saved on this computer (~/.kopa); new sessions and the panel use it. Claude-facing text stays English.
async function lang(args = {}) {
  const home = require('./home');
  const L = require('../shared/lang');
  const want = String((args._ || [])[0] || '').toLowerCase();
  const cur = (process.env.NOGIT_LANG || process.env.KOPA_LANG || home.readLang() || 'en').toLowerCase();
  const name = (v) => (v === 'lv' ? t('latviešu', 'Latvian') : t('angļu', 'English'));
  if (!want) {
    if (args.json) { process.stdout.write(JSON.stringify({ lang: cur }, null, 2) + '\n'); return { lang: cur }; }
    ui.make().head(t('valoda', 'language'))
      .line(`${t('Pašlaik', 'Currently')}: ${ui.make().c.bold(name(cur))} (${cur})`)
      .line(ui.make().c.dim(t('Mainīt: nogit lang en  vai  nogit lang lv', 'Change: nogit lang en  or  nogit lang lv')))
      .print();
    return { lang: cur };
  }
  if (want !== 'lv' && want !== 'en') throw userError(t('Lietošana: nogit lang <en|lv>', 'Usage: nogit lang <en|lv>'));
  home.writeLang(want);
  L.applyLang(want); // so the confirmation below prints in the new language
  if (args.json) { process.stdout.write(JSON.stringify({ ok: true, lang: want }, null, 2) + '\n'); return { lang: want }; }
  const u = ui.make();
  u.head(t('valoda', 'language'))
    .ok(`${t('Valoda tagad', 'Language is now')}: ${u.c.bold(name(want))}`)
    .line(u.c.dim(t('Attiecas uz jaunām Claude sesijām un paneli. Ja fona process jau darbojas, ieraksti /nogit:stop un atver Claude no jauna.', 'Applies to new Claude sessions and the panel. If the background process is already running, type /nogit:stop and open Claude again.')))
    .print();
  return { lang: want };
}

async function open(args = {}) {
  const cfg = loadCfg(args);
  const url = `${httpBase(cfg.hub)}/?token=${encodeURIComponent(cfg.token)}`;
  process.stdout.write(url + '\n');
  if (args['no-browser']) return url;
  try {
    let cmd; let argv;
    if (process.platform === 'win32') { cmd = 'cmd'; argv = ['/c', 'start', '', url]; }
    else if (process.platform === 'darwin') { cmd = 'open'; argv = [url]; }
    else { cmd = 'xdg-open'; argv = [url]; }
    const ch = spawn(cmd, argv, { detached: true, stdio: 'ignore' });
    ch.on('error', () => {});
    ch.unref();
  } catch (_) {}
  return url;
}

module.exports = { status, say, open, conflicts, lang, agents };
