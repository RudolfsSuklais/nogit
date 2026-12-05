'use strict';
const { t } = require('../shared/lang');
// nogit doctor — one screen that says what works and what does not (agent, project, hub, link, plugin, AI).
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const home = require('./home');
const ui = require('./ui');
const versionMod = require('./version');
const upgrade = require('./upgrade');
const { keyFile } = require('./keycli');

async function getJson(url, ms = 4000) {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), ms);
  try {
    const r = await fetch(url, { signal: ac.signal });
    let j = null;
    try { j = await r.json(); } catch (_) { j = null; }
    return { status: r.status, json: j };
  } catch (e) {
    return { status: 0, json: null, error: (e.cause && e.cause.code) || e.name };
  } finally { clearTimeout(timer); }
}

function has(cmd) {
  try {
    const r = spawnSync(cmd, ['--version'], { shell: process.platform === 'win32', stdio: 'ignore', timeout: 8000, windowsHide: true });
    return r.status === 0;
  } catch (_) { return false; }
}

const dur = (ms) => {
  const s = Math.round((ms || 0) / 1000);
  if (s < 90) return `${s} s`;
  if (s < 5400) return `${Math.round(s / 60)} min`;
  return `${Math.round(s / 3600)} h`;
};

async function run(args = {}) {
  const cwd = path.resolve(args.cwd && args.cwd !== true ? String(args.cwd) : process.cwd());
  const v = versionMod.info();
  const port = home.agentPort();
  const st = home.readState();
  const rep = {
    ok: true, version: v.version, built: v.built, node: process.version, platform: process.platform, home: home.kopaHome(),
    agent: { running: false, port }, project: null, hub: null, ai: { keySaved: fs.existsSync(keyFile()) },
    plugin: { installedCopy: fs.existsSync(path.join(home.kopaHome(), 'plugin', 'dist', 'kopa.cjs')) },
    tools: {}, problems: [],
  };
  const found = home.findProject(cwd);
  let agent = null;
  if (await home.ping(port, 700)) {
    const r = await home.request(port, 'GET', '/kopa-ctl/status?cwd=' + encodeURIComponent(cwd), null, { timeoutMs: 4000, headers: { 'x-kopa-ctl': st.ctlToken || '' } });
    agent = r.json;
    rep.agent = { running: true, port, pid: agent && agent.pid, version: agent && agent.version, built: agent && agent.built, uptimeMs: agent && agent.uptimeMs };
    // (start / join / status / update and a new Claude session replace an older agent by themselves)
    const d = agent && agent.version ? upgrade.cmp(v, agent) : 0;
    if (d > 0) rep.problems.push(t('Fona process darbojas ar vecāku versiju: ieraksti /nogit:stop un atver Claude no jauna.', 'The background process runs an older version: type /nogit:stop and open Claude again.'));
    else if (d < 0) rep.problems.push(t('Šī Claude sesija lieto vecāku kopa versiju nekā fona process: ieraksti /nogit:update un atver Claude no jauna.', 'This Claude session uses an older nogit version than the background process: type /nogit:update and open Claude again.'));
  } else if (found && found.cfg.mode === 'plugin') {
    rep.problems.push(t('Fona process nedarbojas. Tas palaižas pats, kad projekta mapē atver Claude; vari arī ierakstīt /nogit:start.', 'The background process is not running. It starts by itself when you open Claude in the project folder; you can also type /nogit:start.'));
  }
  if (!found) {
    rep.problems.push(t('Šī mape nav pieslēgta kopa (/nogit:start vai /nogit:join <saite>).', 'This folder is not connected to nogit (/nogit:start or /nogit:join <link>).'));
  } else {
    const p = agent && agent.project;
    rep.project = {
      root: found.root, mode: found.cfg.mode || 'klasiskais', user: found.cfg.user, hub: found.cfg.hub,
      role: p ? p.role : null, connected: p ? !!p.connected : null, files: p ? p.files : null, project: p ? p.project : null,
      sessions: p ? (p.sessions || []).length : null, online: p ? p.online : null, downForMs: p ? p.downForMs : null,
      skipped: p ? (p.skipped || []).length : 0, link: p ? p.link : null,
    };
    if (p && !p.connected) {
      rep.problems.push(p.badToken ? t('Hub noraida saiti (token vairs neder): palūdz jaunu saiti un ieraksti /nogit:join <saite>.', 'The hub rejects the link (the token is no longer valid): ask for a new link and type /nogit:join <link>.')
        : (p.role === 'host' ? t('Nav savienojuma ar paša hub: ieraksti /nogit:stop un tad /nogit:start.', 'No connection to your own hub: type /nogit:stop and then /nogit:start.')
          : t('Nav savienojuma ar hub. Otra cilvēka dators var būt izslēgts vai saite mainījusies: palūdz jaunu un ieraksti /nogit:join <saite>.', 'No connection to the hub. The other person\'s computer may be off or the link may have changed: ask for a new one and type /nogit:join <link>.')));
    }
    if (p && (p.skipped || []).length) rep.problems.push(t(`${p.skipped.length} faili nav ielādēti šajā datorā (nosaukums te nav derīgs)`, `${p.skipped.length} files were not loaded on this computer (the name is not valid here)`) + `: ${p.skipped.slice(0, 3).map((x) => x.rel).join(', ')}`);
    // hub's own view, when it offers one
    const d = await getJson(`${String(found.cfg.hub).replace(/\/+$/, '')}/api/doctor?token=${encodeURIComponent(found.cfg.token)}`);
    if (d.status === 200 && d.json) {
      rep.hub = d.json;
      if (d.json.ai) rep.ai = Object.assign(rep.ai, { mode: d.json.ai.mode, describe: d.json.ai.describe, lastMs: d.json.ai.lastMs != null ? d.json.ai.lastMs : d.json.ai.lastLatencyMs });
    } else {
      const h = await getJson(`${String(found.cfg.hub).replace(/\/+$/, '')}/health`);
      rep.hub = { reachable: h.status === 200, version: h.json && h.json.version, project: h.json && h.json.project };
    }
  }
  if (agent && agent.hub) {
    rep.hosting = { project: agent.hub.project, port: agent.hub.port, public: agent.hub.hubPublic, tunnel: agent.hub.tunnel, tunnelError: agent.hub.tunnelError, link: agent.hub.link };
    if (!agent.hub.hubPublic) rep.problems.push(t('Publiskas saites nav', 'No public link') + `${agent.hub.tunnelError ? ' (' + agent.hub.tunnelError + ')' : ''}: ` + t('otrs var pieslēgties tikai tavā tīklā.', 'others can only connect from your network.'));
  }
  rep.tools = { claude: has('claude'), cloudflared: !!(require('../hub/tunnel.js').findCloudflared()), tar: has('tar') };
  if (!rep.tools.claude) rep.problems.push(t('Komanda claude nav atrodama (PATH).', 'The claude command was not found (PATH).'));
  rep.ok = rep.problems.length === 0;

  if (args.json) { process.stdout.write(JSON.stringify(rep, null, 2) + '\n'); return rep; }
  const u = ui.make();
  const { c, G } = u;
  const yes = (b, s, f) => (b ? `${c.ok(G.ok)} ${s}` : `${c.warn(G.warn)} ${f || s}`);
  u.head(t('pārbaude', 'check'), c.dim('v' + versionMod.label(v)));
  const rows = [];
  rows.push([t('Fona process', 'Background process'), rep.agent.running ? yes(true, `${t('darbojas', 'running')} ${dur(rep.agent.uptimeMs)}${u.sep}${t('ports', 'port')} ${port}`) : yes(false, '', t('nedarbojas', 'not running'))]);
  if (rep.project) {
    const p = rep.project;
    rows.push([t('Projekts', 'Project'), `${p.project || path.basename(p.root)}${u.sep}${t('tu esi', 'you are')} ${u.person(p.user)}${p.role ? u.sep + (p.role === 'host' ? t('hostē šis dators', 'hosted on this computer') : t('viesis', 'guest')) : ''}`]);
    if (p.connected != null) rows.push([t('Savienojums', 'Connection'), p.connected ? yes(true, `${t('ar hub ir', 'hub connected')}${p.files != null ? u.sep + ui.files(p.files) : ''}${u.sep}${t('tiešsaistē', 'online')}: ${(p.online || []).filter((x) => x !== p.user).join(', ') || t('tikai tu', 'only you')}`) : yes(false, '', t(`nav jau ${dur(p.downForMs)}`, `down for ${dur(p.downForMs)}`))]);
  } else rows.push([t('Projekts', 'Project'), yes(false, '', t('šī mape nav pieslēgta', 'this folder is not connected'))]);
  if (rep.hosting) rows.push([t('Publiskā saite', 'Public link'), rep.hosting.public ? yes(true, rep.hosting.public) : yes(false, '', t('nav (tikai lokālais tīkls)', 'none (local network only)'))]);
  const ai = rep.ai;
  rows.push([t('AI koordinators', 'AI coordinator'), `${ai.describe || ai.mode || (ai.keySaved ? t('API atslēga saglabāta', 'API key saved') : t('bez savas atslēgas (Claude konts, lēnāk)', 'no own key (Claude account, slower)'))}${ai.lastMs != null ? u.sep + t('pēdējā pārbaude ', 'last check ') + ai.lastMs + ' ms' : ''}`]);
  rows.push([t('Rīki', 'Tools'), [yes(rep.tools.claude, 'claude'), yes(rep.tools.cloudflared, 'cloudflared', t('cloudflared nav', 'no cloudflared')), yes(rep.tools.tar, 'tar')].join('  ')]);
  u.rows(rows);
  if (rep.problems.length) {
    u.blank();
    for (const p of rep.problems) u.warn(p);
  } else u.blank().ok(t('Viss kārtībā.', 'All good.'));
  u.print();
  return rep;
}

module.exports = { run };
