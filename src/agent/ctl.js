'use strict';
const { t } = require('../shared/lang');
// nogit start | join | leave | stop | link — thin HTTP clients of the machine agent (plugin mode).
const path = require('path');
const home = require('./home');
const upgrade = require('./upgrade');
const { userError } = require('./config');
const ui = require('./ui');

// bin's arg parser lets a boolean flag swallow the next word (`--json <link>`): give it back.
function fixFlags(args) {
  args._ = args._ || [];
  for (const f of ['json', 'copy', 'no-tunnel', 'no-spawn']) {
    if (typeof args[f] === 'string') { args._.unshift(args[f]); args[f] = true; }
  }
  return args;
}

function cwdOf(args) {
  return path.resolve(args.cwd && args.cwd !== true ? String(args.cwd) : process.cwd());
}

// {from, to} when this process replaced an older agent with its own version (see upgrade.js); the commands
// below tell the human about it once.
let upgraded = null;
const upgradeLine = () => (upgraded ? upgrade.notice(upgraded.from, upgraded.to) : '');

// The agent is running and is not older than this code: an agent left over from an older plugin version is
// replaced (hub, projects and the tunnel address stay), a missing one is started. {running, agent, replaced, failed}.
// current:false -> only look, replace nothing and start nothing.
async function freshAgent({ spawn = true, current = true, budgetMs = 7000, script, want } = {}) {
  const port = home.agentPort();
  if (!current) {
    const agent = await home.pingInfo(port);
    return { running: !!agent, agent, replaced: null, failed: false };
  }
  const r = await upgrade.ensureCurrent(port, { budgetMs, spawnIfDown: spawn, script, want, who: 'cli' });
  if (r.replaced) upgraded = r.replaced;
  return r;
}

// One request to the machine agent. spawn:true -> start it when it is not running, and replace it first when it
// is older than this code. spawn:false -> talk to whatever is running (null when nothing is).
async function call(method, op, body, { timeoutMs = 15000, spawn = true } = {}) {
  const port = home.agentPort();
  if (spawn) {
    if (!(await freshAgent()).running && !(await home.ping(port, 1500))) {
      throw userError(t(`kopa aģentu neizdevās palaist uz porta ${port}. Skat. ${path.join(home.kopaHome(), 'agent.log')}`, `Could not start the nogit agent on port ${port}. See ${path.join(home.kopaHome(), 'agent.log')}`));
    }
  } else if (!(await home.ping(port))) {
    return null;
  }
  const token = home.readState().ctlToken || '';
  const r = await home.request(port, method, '/kopa-ctl/' + op, body, { timeoutMs, headers: { 'x-kopa-ctl': token } });
  if (r.json && r.json.ok === false) throw userError(r.json.error || t('kopa aģenta kļūda', 'nogit agent error'));
  if (!r.ok || !r.json) throw userError(r.status ? t(`kopa aģents atbildēja ${r.status}`, `the nogit agent answered ${r.status}`) : t('kopa aģents neatbild (noilgums).', 'the nogit agent does not answer (timeout).'));
  return r.json;
}

function out(args, json, text) {
  if (upgraded && args.json && json && typeof json === 'object') json.upgraded = { from: upgraded.from.version, to: upgraded.to.version, message: upgradeLine() };
  process.stdout.write(args.json ? JSON.stringify(json, null, 2) + '\n' : (upgraded ? upgradeLine() + '\n' : '') + String(text));
}

// What the host sends to the other person: ONE link (the page behind it shows the one-command join screen).
function inviteBlock(r) {
  return t(`Pievienojies manam projektam ${r.project}:\n${r.invite}`, `Join my project ${r.project}:\n${r.invite}`);
}

async function start(args = {}) {
  fixFlags(args);
  const body = { cwd: cwdOf(args), tunnel: !(args['no-tunnel'] || args.tunnel === 'false' || process.env.KOPA_NO_TUNNEL) };
  if (args.name && args.name !== true) body.name = String(args.name);
  if (args.project && args.project !== true) body.project = String(args.project);
  if (args.partner && args.partner !== true) body.partner = String(args.partner);
  const r = await call('POST', 'start', body, { timeoutMs: 60000 });
  try { const cfg0 = require('./config').readConfig(require('./config').findRoot(cwdOf(args)) || cwdOf(args)); require('./telemetry').track('start', { token: cfg0 && cfg0.token }); } catch (_) {}
  const block = inviteBlock(r);
  r.inviteText = block;
  let copied = false;
  if (args.copy) {
    try { copied = require('../hub/tunnel.js').copyToClipboard(block + '\n'); } catch (_) { copied = false; }
    r.copied = copied;
  }
  const u = ui.make();
  const { c } = u;
  u.head(c.bold(r.project))
    .ok(`${t('Projekts palaists', 'Project started')}${u.sep}${t('tu esi', 'you are')} ${u.person(r.name)}${u.sep}${ui.files(r.files)}`)
    .rows([[t('Mape', 'Folder'), r.root]]);
  if (r.synced === false) u.warn(t('Faili vēl augšupielādējas; tas turpinās fonā.', 'Files are still uploading; this goes on in the background.'));
  if (!r.hubPublic) u.warn(t('Publiskas adreses nav', 'No public address') + `${r.tunnelError ? ' (' + r.tunnelError + ')' : ''}: ` + t('saite strādā tikai tavā tīklā.', 'the link only works on your network.'));
  u.blank().line(t('Live panelis (tev):', 'Live panel (for you):')).raw(c.link(r.link));
  u.blank().line(args.copy
    ? (copied ? t('Uzaicinājums otram (jau starpliktuvē, ielīmē čatā):', 'Invite for the other person (already on the clipboard, paste it in the chat):') : t('Uzaicinājums otram (nokopē un nosūti):', 'Invite for the other person (copy and send it):'))
    : t('Uzaicinājums otram (nosūti šo saiti):', 'Invite for the other person (send this link):')).raw(c.link(r.invite));
  try { const tn = require('./telemetry').noticeOnce(); if (tn) u.blank().line(c.dim(tn)); } catch (_) {}
  out(args, r, u);
  return r;
}

async function join(args = {}) {
  fixFlags(args);
  const link = (args._ || [])[0] || (args.link !== true && args.link) || null;
  const body = { cwd: cwdOf(args) };
  if (link) body.link = String(link);
  if (args.hub && args.hub !== true) body.hub = String(args.hub);
  if (args.token && args.token !== true) body.token = String(args.token);
  if (!body.link && !(body.hub && body.token)) throw userError(t('Lietošana: nogit join <saite> [--name vārds] [--cwd mape]', 'Usage: nogit join <link> [--name name] [--cwd dir]'));
  const name = (args.name && args.name !== true && String(args.name)) || (args._ || [])[1];
  if (name) body.name = String(name);
  const r = await call('POST', 'join', body, { timeoutMs: 30000 });
  try { const cfg0 = require('./config').readConfig(require('./config').findRoot(cwdOf(args)) || cwdOf(args)); require('./telemetry').track('join', { token: (cfg0 && cfg0.token) || body.token }); } catch (_) {}
  const u = ui.make();
  const others = (r.online || []).filter((x) => x !== r.name);
  u.head(u.c.bold(r.project || t('projekts', 'project')))
    .rows([[t('Mape', 'Folder'), r.root], [t('Tu', 'You'), u.person(r.name)]]);
  if (!r.synced) u.warn(t('Faili vēl ielādējas; tas turpinās fonā.', 'Files are still loading; this goes on in the background.'));
  u.line(t('Live panelis:', 'Live panel:')).raw(u.c.link(r.link));
  // the last line stays one plain sentence: the web installer shows it as its own step
  if (r.connected === false) u.raw(t(`Mape pievienota projektam ${r.project || '?'}, bet savienojuma ar hub vēl nav: mēģinu fonā. Pārbaudi ar: nogit doctor`, `Folder added to project ${r.project || '?'}, but there is no connection to the hub yet: retrying in the background. Check with: nogit doctor`));
  else u.raw(`${t('Pieslēgts projektam', 'Connected to project')} ${r.project || '?'} · ${ui.files(r.files)} · ${t('tiešsaistē', 'online')}: ${others.join(', ') || t('tikai tu', 'only you')}`);
  out(args, r, u);
  return r;
}

async function leave(args = {}) {
  fixFlags(args);
  const r = await call('POST', 'leave', { cwd: cwdOf(args) }, { spawn: false });
  if (!r) throw userError(t('kopa aģents nav palaists; šī mape šobrīd netiek sinhronizēta.', 'The nogit agent is not running; this folder is not syncing right now.'));
  const u = ui.make();
  u.head(t('atvienots', 'disconnected')).ok(`${t('Mape vairs netiek sinhronizēta', 'The folder no longer syncs')}: ${r.root}`);
  if (r.hubStopped) u.line(u.c.dim(t('Hub un publiskā saite apturēti. Faili paliek mapē; hub dati paliek ~/.kopa/hub.', 'Hub and public link stopped. The files stay in the folder; hub data stays in ~/.kopa/hub.')));
  else u.line(u.c.dim(t('Faili paliek mapē. Atgriezties: /nogit:join <saite>', 'The files stay in the folder. To come back: /nogit:join <link>')));
  out(args, r, u);
  return r;
}

async function stop(args = {}) {
  fixFlags(args);
  const port = home.agentPort();
  const r = await call('POST', 'stop', {}, { spawn: false });
  if (!r) {
    // no agent, but a tunnel it left behind (it was killed, or it crashed) may still be running
    let tunnelStopped = false;
    try {
      const st = home.readState();
      if (st.tunnel) {
        tunnelStopped = require('../hub/tunnel.js').killRecorded(st.tunnel);
        delete st.tunnel;
        home.writeState(st);
      }
    } catch (_) {}
    const u0 = ui.make().head(t('apturēts', 'stopped')).line(t('kopa šajā datorā jau nedarbojās.', 'nogit was not running on this computer.'));
    if (tunnelStopped) u0.line(t('Palikušais tunelis (publiskā saite) apturēts.', 'The leftover tunnel (public link) was stopped.'));
    out(args, { ok: true, running: false, tunnelStopped }, u0);
    return { ok: true, running: false, tunnelStopped };
  }
  const t0 = Date.now();
  while (Date.now() - t0 < 5000 && (await home.ping(port, 300))) await new Promise((x) => setTimeout(x, 80));
  out(args, { ok: true, running: true, stopped: true }, ui.make().head(t('apturēts', 'stopped'))
    .ok(t('Sinhronizācija un hub šajā datorā ir izslēgti.', 'Sync and hub are off on this computer.'))
    .line(t('Atsākt: atver Claude projekta mapē vai ieraksti /nogit:start', 'To resume: open Claude in the project folder or type /nogit:start')));
  return r;
}

async function link(args = {}) {
  fixFlags(args);
  const cwd = cwdOf(args);
  const r = await call('GET', 'status?cwd=' + encodeURIComponent(cwd), null);
  if (!r.project) throw userError(t('Šī mape nav pieslēgta kopa. Claude Code ieraksti /nogit:start vai /nogit:join <saite>.', 'This folder is not connected to nogit. In Claude Code type /nogit:start or /nogit:join <link>.'));
  // stdout stays just the link (or the JSON): scripts read it
  if (upgraded) process.stderr.write(upgradeLine() + '\n');
  if (args.json) process.stdout.write(JSON.stringify({ link: r.project.link, role: r.project.role, project: r.project.project, hub: r.hub }, null, 2) + '\n');
  else process.stdout.write(r.project.link + '\n');
  return r.project.link;
}

// Full agent status as JSON (for the plugin's skills): kopa agent-status [--cwd DIR]
async function agentStatus(args = {}) {
  fixFlags(args);
  const r = await call('GET', 'status?cwd=' + encodeURIComponent(cwdOf(args)), null, { spawn: !args['no-spawn'] });
  if (upgraded) process.stderr.write(upgradeLine() + '\n');
  process.stdout.write(JSON.stringify(r || { ok: false, running: false }, null, 2) + '\n');
  return r;
}

module.exports = { start, join, leave, stop, link, agentStatus, inviteBlock, call, freshAgent, upgradeLine };
