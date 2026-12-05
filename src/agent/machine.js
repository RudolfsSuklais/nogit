'use strict';
const { t } = require('../shared/lang');
// kopa agent — ONE background process per machine (plugin mode).
// Fixed localhost port: Claude Code plugin hooks for every project land here and are routed by payload.cwd
// to an in-process project instance (sync + hooks, no extra window). Can also host the hub + tunnel in-process.
const fs = require('fs');
const os = require('os');
const net = require('net');
const path = require('path');
const http = require('http');
const { spawn } = require('child_process');
const P = require('../shared/protocol');
const home = require('./home');
const daemon = require('./daemon');
const { readConfig, writeConfig, configPath, httpBase } = require('./config');
const initMod = require('./init');
const versionMod = require('./version');
const upgrade = require('./upgrade');
const tgz = require('../shared/tgz');

const HOOK_PREFIX = P.HOOK_PATH_PREFIX;
const MCP_PREFIX = '/kopa-mcp/';
const CTL_PREFIX = '/kopa-ctl/';
const ROOT_CACHE_MS = 3000;
const IDLE_EXIT_MS = 15 * 60 * 1000;
const NOT_PROJECT = t('Šī mape nav pieslēgta kopa. Claude Code ieraksti /nogit:start (jauns projekts) vai /nogit:join <saite>.', 'This folder is not connected to nogit. In Claude Code type /nogit:start (new project) or /nogit:join <link>.');

const normKey = (p) => (process.platform === 'win32' ? path.resolve(p).toLowerCase() : path.resolve(p));
const slug = (s) => String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^[-.]+|[-.]+$/g, '') || 'projekts';
const cleanName = (s) => String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9._-]+/g, '').slice(0, 30);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function ctlError(message, status = 400) {
  const e = new Error(message);
  e.ctl = true;
  e.status = status;
  return e;
}

function lanIp() {
  const ifs = os.networkInterfaces();
  for (const name of Object.keys(ifs)) {
    for (const a of ifs[name] || []) if (a && a.family === 'IPv4' && !a.internal) return a.address;
  }
  return '127.0.0.1';
}

function portFree(port) {
  return new Promise((resolve) => {
    const s = net.createServer();
    s.once('error', () => resolve(false));
    s.listen(port, () => s.close(() => resolve(true)));
  });
}
async function pickPort(preferred) {
  const start = Number(preferred) || P.DEFAULT_HUB_PORT;
  for (let p = start; p < start + 40; p++) if (await portFree(p)) return p;
  return 0;
}

// Plugin root (contains .claude-plugin/): served as <hub>/kopa.tgz so a teammate can install it in one line.
function pluginRoot() {
  const cands = [process.env.CLAUDE_PLUGIN_ROOT, path.resolve(__dirname, '..'), path.resolve(__dirname, '..', '..')];
  for (const c of cands) {
    try { if (c && fs.statSync(path.join(c, '.claude-plugin')).isDirectory()) return path.resolve(c); } catch (_) {}
  }
  return null;
}

async function run(args = {}) {
  const dir = home.kopaHome();
  fs.mkdirSync(dir, { recursive: true });
  const logFile = path.join(dir, 'agent.log');
  try { if (fs.statSync(logFile).size > 2 * 1024 * 1024) fs.renameSync(logFile, logFile + '.1'); } catch (_) {}
  const log = (...a) => {
    const line = `${new Date().toISOString()} ${a.map((x) => (typeof x === 'string' ? x : JSON.stringify(x))).join(' ')}\n`;
    try { fs.appendFileSync(logFile, line); } catch (_) {}
    if (args.foreground) process.stdout.write(line);
  };

  const port = home.agentPort(args.port && args.port !== true ? args.port : null);
  const me = versionMod.info();

  // ---------- single instance, or takeover of an OLDER agent (kopa agent --takeover) ----------
  // The old agent may be any earlier version: all it understands is POST /kopa-ctl/stop. Newer ones also read
  // keepTunnel (leave cloudflared running, we pick it up again) and ifOlderThan (refuse if they are not older).
  const takeoverUntil = Date.now() + 7000;
  let retired = null; // ping reply of the agent we are replacing
  async function retire(old) {
    retired = old;
    log(t(`nomainu vecāku aģentu ${versionMod.label(upgrade.pick(old))} (pid ${old.pid}) ar ${versionMod.label(me)}`, `replacing older agent ${versionMod.label(upgrade.pick(old))} (pid ${old.pid}) with ${versionMod.label(me)}`));
    const r = await home.request(port, 'POST', '/kopa-ctl/stop', { keepTunnel: true, why: 'upgrade', ifOlderThan: { version: me.version, built: me.built } },
      { timeoutMs: 2000, headers: { 'x-kopa-ctl': home.readState().ctlToken || '' } });
    if (r.json && r.json.stopped === false) { log(t('aģents uz šī porta nav vecāks par mani; izeju', 'the agent on this port is not older than me; exiting')); return false; }
    const accepted = !!(r.ok && r.json && r.json.ok);
    if (!accepted && r.status) { log(t(`vecais aģents atteica apstāšanos (HTTP ${r.status}); atstāju to darbojamies`, `the old agent refused to stop (HTTP ${r.status}); leaving it running`)); return false; }
    const t0 = Date.now();
    let killed = false;
    for (;;) {
      const info = await home.pingInfo(port, 300);
      if (!info || info.pid !== old.pid) return true;
      const dt = Date.now() - t0;
      if (accepted && dt > 2500 && !killed && old.pid) {
        killed = true;
        log(t(`vecais aģents neapstājas: beidzu procesu ${old.pid}`, `the old agent does not stop: killing process ${old.pid}`));
        try { process.kill(old.pid); } catch (_) {}
      }
      if (dt > 4500 || Date.now() > takeoverUntil) { log(t('vecais aģents neatbrīvo portu; atstāju to darbojamies', 'the old agent does not free the port; leaving it running')); return false; }
      await sleep(25);
    }
  }
  const running = await home.pingInfo(port);
  if (running) {
    if (!(args.takeover && upgrade.cmp(me, running) > 0)) { log(t(`aģents jau darbojas uz porta ${port}`, `an agent is already running on port ${port}`)); return; }
    if (!(await retire(running))) return;
  }

  let state = {};
  const self = process.argv[1] ? path.resolve(process.argv[1]) : null;
  function loadState() {
    state = home.readState();
    state.port = port;
    state.projects = Array.isArray(state.projects) ? state.projects.filter((p) => p && typeof p.root === 'string') : [];
    if (!state.ctlToken) state.ctlToken = P.randomToken(16);
    if (state.hub && typeof state.hub !== 'object') state.hub = null;
    if (state.tunnel && typeof state.tunnel !== 'object') delete state.tunnel;
    // always the script this agent really runs, never the path a previous (older) agent stored
    if (self && home.isAgentScript(self)) state.script = self;
  }
  loadState();
  const save = () => { try { home.writeState(state); } catch (e) { log(t('neizdevās saglabāt agent.json: ', 'could not save agent.json: ') + e.message); } };

  const instances = new Map(); // normKey(root) -> instance
  const starting = new Map(); // normKey(root) -> Promise<instance|null>
  const rootCache = new Map(); // cwd -> {root|null, ts}
  let hubRt = null; // { h, port, token, project, dataDir, root, tunnel, tunnelError, tunnelStarting }
  let tarball = null;
  let stopping = false;
  let keepTunnelOnExit = false; // replaced by a newer agent: cloudflared stays, the new agent adopts it
  let ready = false; // hub and projects restored
  let lastUse = Date.now();
  const bootAt = Date.now();

  // ---------- project instances ----------
  function usable(cfg) {
    return !!(cfg && cfg.mode === 'plugin' && cfg.hub && cfg.token && cfg.user);
  }
  function rememberProject(root, cfg) {
    const k = normKey(root);
    state.projects = state.projects.filter((p) => normKey(p.root) !== k);
    state.projects.push({ root, hub: cfg.hub, token: cfg.token });
    save();
  }
  function forgetProject(root) {
    const k = normKey(root);
    const n = state.projects.length;
    state.projects = state.projects.filter((p) => normKey(p.root) !== k);
    if (state.projects.length !== n) save();
  }
  async function stopInstance(root) {
    const k = normKey(root);
    const pending = starting.get(k);
    if (pending) { try { await pending; } catch (_) {} }
    const inst = instances.get(k);
    instances.delete(k);
    if (inst) { try { await inst.close(); } catch (e) { log(t('instances aizvēršanas kļūda: ', 'instance close error: ') + e.message); } }
  }
  function getInstance(root) {
    const k = normKey(root);
    const have = instances.get(k);
    if (have) return have;
    let p = starting.get(k);
    if (!p) {
      p = daemon.start({ root, http: false, print: false }).then((inst) => {
        instances.set(k, inst);
        starting.delete(k);
        // version of the hub's code, when its welcome frame says so (older hubs do not)
        inst.hubVersion = null;
        inst.conn.on('message', (m) => { if (m && m.t === 'welcome') inst.hubVersion = m.version ? String(m.version) : null; });
        // the folder was moved, renamed or deleted: stop syncing it (never turn that into deletes for the team)
        inst.sync.on('orphaned', () => {
          log(t(`projekta mape vairs neeksistē, sinhronizācija apturēta: ${root}`, `the project folder no longer exists, sync stopped: ${root}`));
          stopInstance(root).then(() => { forgetProject(root); rootCache.clear(); });
        });
        log(t(`projekts aktīvs: ${root} → ${inst.cfg.hub} (${inst.cfg.user})`, `project active: ${root} → ${inst.cfg.hub} (${inst.cfg.user})`));
        return inst;
      }, (e) => {
        starting.delete(k);
        log(t(`projektu ${root} neizdevās palaist: ${e && e.message}`, `could not start project ${root}: ${e && e.message}`));
        return null;
      });
      starting.set(k, p);
    }
    return p;
  }
  // cwd (or any path inside a project) -> running instance, or null when it is not a plugin-mode kopa project
  function route(cwd) {
    if (!cwd || typeof cwd !== 'string') return null;
    const now = Date.now();
    let c = rootCache.get(cwd);
    if (!c || now - c.ts > ROOT_CACHE_MS) {
      const found = home.findProject(cwd);
      c = { root: found && usable(found.cfg) ? found.root : null, ts: now };
      if (rootCache.size > 500) rootCache.clear();
      rootCache.set(cwd, c);
    }
    if (!c.root) return null;
    lastUse = now;
    const k = normKey(c.root);
    const inst = instances.get(k);
    if (inst) return inst;
    if (!state.projects.some((p) => normKey(p.root) === k)) {
      const cfg = readConfig(c.root);
      if (usable(cfg)) rememberProject(c.root, cfg);
    }
    return getInstance(c.root);
  }

  // ---------- hub + tunnel (in-process) ----------
  function buildTarball() {
    const root = pluginRoot();
    if (!root) { log(t('spraudņa mape nav atrasta: /kopa.tgz nebūs pieejams', 'plugin folder not found: /kopa.tgz will not be available')); return; }
    const file = path.join(dir, 'kopa-plugin.tgz');
    try {
      // pure Node: no dependency on a system `tar` (on Windows the one on PATH may be GNU tar from Git,
      // which treats C:\\... as a remote host and fails)
      const bytes = tgz.packDirToFile(root, file, { skip: (rel) => rel === 'node_modules' || rel === '.git' });
      tarball = file;
      log(t(`spraudņa arhīvs gatavs: ${file} (${Math.round(bytes / 1024)} KB)`, `plugin archive ready: ${file} (${Math.round(bytes / 1024)} KB)`));
    } catch (e) { log(t('spraudņa arhīvu neizdevās izveidot: ', 'could not build the plugin archive: ') + ((e && e.message) || e)); }
  }

  function hubLinks() {
    if (!hubRt) return null;
    const hubLocal = `http://127.0.0.1:${hubRt.port}`;
    const hubPublic = hubRt.tunnel ? hubRt.tunnel.url : null;
    const lan = `http://${lanIp()}:${hubRt.port}`;
    const base = hubPublic || lan;
    return { hubLocal, hubPublic, hubLan: lan, base, link: `${base}/?token=${hubRt.token}` };
  }

  // agent.json remembers the running cloudflared, so the next agent (after an upgrade or a crash) can keep
  // the same public address instead of starting a new tunnel.
  function recordTunnel(tun) {
    const tunnelMod = require('../hub/tunnel.js');
    const rec = tun ? tunnelMod.record(tun) : null;
    if (rec) state.tunnel = rec; else delete state.tunnel;
    save();
  }
  function watchTunnel(rt, tun) {
    const tunnelMod = require('../hub/tunnel.js');
    const timer = setInterval(() => {
      if (hubRt !== rt || rt.tunnel !== tun) { clearInterval(timer); return; }
      if (!tun.exited && tunnelMod.alive(tun.pid)) return;
      clearInterval(timer);
      rt.tunnel = null;
      rt.tunnelProc = null;
      rt.tunnelError = t('cloudflared beidza darbu; publisko saiti atjauno ar /nogit:start', 'cloudflared stopped; restore the public link with /nogit:start');
      recordTunnel(null);
      log(t('tunelis vairs nedarbojas (cloudflared beidza darbu)', 'the tunnel is down (cloudflared stopped)'));
    }, 15000);
    if (timer.unref) timer.unref();
  }
  async function startTunnel() {
    if (!hubRt || hubRt.tunnel) return;
    if (hubRt.tunnelStarting) return hubRt.tunnelStarting;
    const rt = hubRt;
    const tunnelMod = require('../hub/tunnel.js');
    if (process.env.KOPA_NO_TUNNEL) { rt.tunnelError = t('tunelis izslēgts (KOPA_NO_TUNNEL)', 'tunnel turned off (KOPA_NO_TUNNEL)'); return; }
    rt.tunnelStarting = (async () => {
      try {
        let tun = null;
        if (state.tunnel) {
          rt.adopting = true;
          try { tun = await tunnelMod.adopt(state.tunnel, { port: rt.port, project: rt.project, log: (m) => log(t('tunelis: ', 'tunnel: ') + m) }); } finally { rt.adopting = false; }
          if (!tun && !stopping) recordTunnel(null);
        }
        if (!tun && !(hubRt !== rt || stopping)) {
          tun = tunnelMod.spawnDetached(rt.port, { logFile: path.join(dir, 'tunnel.log') });
          rt.tunnelProc = tun;
          recordTunnel(tun); // before the address is known: an agent that replaces us meanwhile finds it in the log
          await tun.ready;
        }
        if (hubRt !== rt || stopping) {
          // stopped while the tunnel was coming up: keep it only for the agent that replaces us
          if (tun && keepTunnelOnExit) recordTunnel(tun);
          else if (tun) { try { tun.close(); } catch (_) {} recordTunnel(null); }
          return;
        }
        rt.tunnel = tun;
        rt.tunnelProc = tun;
        rt.tunnelError = null;
        recordTunnel(tun);
        watchTunnel(rt, tun);
        log(tun.adopted ? t(`tunelis saglabāts (cloudflared pid ${tun.pid}): ${tun.url}`, `tunnel kept (cloudflared pid ${tun.pid}): ${tun.url}`) : `${t('tunelis', 'tunnel')}: ${tun.url}`);
      } catch (e) {
        if (rt.tunnelProc && !rt.tunnel) { rt.tunnelProc = null; if (!stopping) recordTunnel(null); }
        rt.tunnelError = /nav atrasts|not found/.test(e.message) ? t(`cloudflared nav atrasts. Instalē: ${tunnelMod.installHint()}`, `cloudflared not found. Install: ${tunnelMod.installHint()}`) : e.message;
        log(t('tunelis neizdevās: ', 'tunnel failed: ') + rt.tunnelError);
      } finally {
        rt.tunnelStarting = null;
      }
    })();
    return rt.tunnelStarting;
  }

  async function startHub({ root, project, wantTunnel, hostName }) {
    const hubMod = require('../hub/server.js');
    const prev = state.hub && normKey(state.hub.root || '') === normKey(root) ? state.hub : null;
    const proj = project || (prev && prev.project) || path.basename(root);
    const dataDir = (prev && prev.dataDir) || path.join(dir, 'hub', slug(proj));
    const token = (prev && prev.token) || P.randomToken(12);
    let h = null; let lastErr = null;
    let want = Number(process.env.KOPA_HUB_PORT) || (prev && prev.port) || P.DEFAULT_HUB_PORT;
    for (let i = 0; i < 5 && !h; i++) {
      const p = await pickPort(want);
      try {
        h = await hubMod.start({ port: p, data: dataDir, token, project: proj, gitRoot: root, hostName: hostName || state.name || undefined, tarballPath: () => tarball, print: false, log: (...a) => log('[hub]', ...a) });
      } catch (e) { lastErr = e; want = p + 1; }
    }
    if (!h) throw ctlError(t('Hub neizdevās palaist: ', 'Could not start the hub: ') + (lastErr && lastErr.message), 500);
    hubRt = { h, port: h.port, token: h.token || token, project: h.project || proj, dataDir, root, tunnel: null, tunnelProc: null, tunnelError: null, tunnelStarting: null };
    state.hub = { port: hubRt.port, dataDir, token: hubRt.token, project: hubRt.project, tunnel: !!wantTunnel, root };
    save();
    log(t(`hub palaists: ${hubRt.project} uz porta ${hubRt.port} (dati ${dataDir})`, `hub started: ${hubRt.project} on port ${hubRt.port} (data ${dataDir})`));
    return hubRt;
  }

  // keepTunnel: a newer agent is replacing us and will adopt the running cloudflared (same public address).
  // Every other stop (nogit stop, leave, signals) ends the tunnel too.
  async function stopHub({ keepTunnel = false } = {}) {
    const rt = hubRt;
    hubRt = null;
    if (!rt) return;
    const tun = rt.tunnel || rt.tunnelProc;
    if (keepTunnel) {
      if (tun) log(t(`tunelis paliek darboties nākamajam aģentam (cloudflared pid ${tun.pid})`, `the tunnel stays up for the next agent (cloudflared pid ${tun.pid})`));
    } else {
      try { if (tun) tun.close(); } catch (_) {}
      if (state.tunnel) {
        // also one that was still being adopted from the previous agent
        if (!t) { try { require('../hub/tunnel.js').killRecorded(state.tunnel); } catch (_) {} }
        recordTunnel(null);
      }
    }
    try { await rt.h.close(); } catch (e) { log(t('hub aizvēršanas kļūda: ', 'hub close error: ') + e.message); }
    log(t('hub apturēts', 'hub stopped'));
  }

  // ---------- project config (plugin mode) ----------
  function resolveName(given) {
    let name = cleanName(given) || cleanName(state.name);
    if (!name) {
      let u = '';
      try { u = os.userInfo().username; } catch (_) { u = process.env.USER || process.env.USERNAME || ''; }
      name = cleanName(String(u).split(/[\s._-]+/)[0]) || 'lietotajs';
    }
    if (state.name !== name) { state.name = name; save(); }
    return name;
  }
  function checkDir(cwd) {
    if (!cwd || typeof cwd !== 'string') throw ctlError(t('Trūkst cwd (projekta mape).', 'Missing cwd (project folder).'));
    const abs = path.resolve(cwd);
    let st = null;
    try { st = fs.statSync(abs); } catch (_) {}
    if (!st || !st.isDirectory()) throw ctlError(t(`Mape neeksistē: ${abs}`, `Folder does not exist: ${abs}`));
    const found = home.findProject(abs);
    const root = found && found.cfg && found.cfg.mode === 'plugin' ? found.root : abs;
    if (normKey(root) === normKey(os.homedir()) || path.parse(root).root === root) {
      throw ctlError(t(`Drošības pēc kopa nesinhronizē mājas mapi vai diska sakni (${root}). Atver Claude Code projekta mapē.`, `For safety nogit does not sync your home folder or a drive root (${root}). Open Claude Code in a project folder.`));
    }
    return root;
  }
  function writeProjectConfig(root, { hub, token, user }) {
    const prev = readConfig(root) || {};
    if (prev.token && prev.token !== token) {
      // a different hub: versions in the old sync state mean nothing there
      try { fs.rmSync(path.join(root, '.kopa', 'sync-state.json'), { force: true }); } catch (_) {}
    }
    if (!state.machineSuffix) { state.machineSuffix = P.randomToken(3); save(); }
    const cfg = { hub: httpBase(hub), token: String(token), user, machine: `${user}-${state.machineSuffix}`, mode: 'plugin' };
    if (prev.claimMode === 'ask' || prev.claimMode === 'info') cfg.claimMode = prev.claimMode;
    writeConfig(root, cfg);
    try { initMod.removeKopaHooks(root); } catch (_) {}
    try { initMod.writeKopaignore(root); } catch (_) {}
    try { initMod.ensureLines(path.join(root, '.gitignore'), ['.kopa/']); } catch (_) {}
    rootCache.clear();
    rememberProject(root, cfg);
    return cfg;
  }
  async function restartInstance(root) {
    await stopInstance(root);
    return getInstance(root);
  }
  async function waitSynced(inst, ms) {
    const t0 = Date.now();
    await Promise.race([inst.whenWelcome, sleep(ms)]);
    while (Date.now() - t0 < ms) {
      if (inst.sync.idle()) { await sleep(60); if (inst.sync.idle()) return true; }
      await sleep(20);
    }
    return false;
  }

  // ---------- control API ----------
  async function ctlStart(body) {
    const root = checkDir(body.cwd);
    const name = resolveName(body.name);
    const wantTunnel = body.tunnel !== false;
    if (hubRt && normKey(hubRt.root) !== normKey(root)) {
      throw ctlError(t(`Šis dators jau hostē projektu "${hubRt.project}" (${hubRt.root}). Vienlaikus var hostēt vienu: tajā mapē palaid /nogit:leave vai šeit pieslēdzies ar /nogit:join.`, `This computer already hosts project "${hubRt.project}" (${hubRt.root}). It can host one at a time: run /nogit:leave in that folder, or join it here with /nogit:join.`), 409);
    }
    if (!hubRt) await startHub({ root, project: body.project && String(body.project), wantTunnel, hostName: name });
    if (state.hub && state.hub.tunnel !== wantTunnel) { state.hub.tunnel = wantTunnel; save(); }
    if (wantTunnel) await startTunnel();
    const links = hubLinks();
    const prev = readConfig(root);
    const same = prev && prev.mode === 'plugin' && prev.hub === links.hubLocal && prev.token === hubRt.token && prev.user === name;
    writeProjectConfig(root, { hub: links.hubLocal, token: hubRt.token, user: name });
    const inst = same && instances.get(normKey(root)) ? instances.get(normKey(root)) : await restartInstance(root);
    if (!inst) throw ctlError(t('Projekta sinhronizāciju neizdevās palaist (skat. ~/.kopa/agent.log).', 'Could not start syncing the project (see ~/.kopa/agent.log).'), 500);
    const synced = await waitSynced(inst, 3000);
    const out = {
      synced, ok: true, role: 'host', root, name, project: hubRt.project, hubLocal: links.hubLocal, hubPublic: links.hubPublic, hubLan: links.hubLan,
      token: hubRt.token, link: links.link, files: inst.sync.fileCount(), hasPluginTarball: !!tarball,
    };
    out.partner = cleanName(body.partner) || t('partneris', 'partner');
    out.invite = `${links.link}&invite=${encodeURIComponent(out.partner)}`;
    if (wantTunnel && !links.hubPublic) out.tunnelError = hubRt.tunnelError || t('tunelis nav palaists', 'tunnel not started');
    return out;
  }

  async function getJson(url, ms) {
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

  async function ctlJoin(body) {
    const root = checkDir(body.cwd);
    let hub = body.hub ? String(body.hub) : null;
    let token = body.token ? String(body.token) : null;
    let linkName = '';
    if (body.link) {
      let u;
      try { u = new URL(String(body.link).trim()); } catch (_) { throw ctlError(t('Nederīga saite. Vajag formu https://…/?token=…', 'Invalid link. It should look like https://…/?token=…')); }
      token = u.searchParams.get('token') || token;
      hub = u.origin + u.pathname.replace(/\/+$/, '');
      // invite links carry the invited person's name (?invite=anna or ?as=anna); "partner"/"partneris" is only a placeholder
      const hinted = cleanName(u.searchParams.get('as') || u.searchParams.get('invite'));
      if (hinted && hinted !== 'partneris' && hinted !== 'partner') linkName = hinted;
    }
    if (!hub || !token) throw ctlError(t('Vajag uzaicinājuma saiti (https://…/?token=…).', 'An invite link is needed (https://…/?token=…).'));
    try { new URL(hub); } catch (_) { throw ctlError(t('Nederīga hub adrese: ', 'Invalid hub address: ') + hub); }
    hub = httpBase(hub);
    if (hubRt && normKey(hubRt.root) === normKey(root)) throw ctlError(t('Šī mape pati hostē projektu; pievienoties citam var tikai pēc /nogit:leave.', 'This folder hosts a project itself; you can join another one only after /nogit:leave.'), 409);
    const health = await getJson(`${hub}/health`, 6000);
    if (health.status !== 200 || !health.json || !health.json.ok) {
      throw ctlError(t(`Hub nav sasniedzams (${hub}). Saite var būt novecojusi: palūdz otram jaunu (/nogit:link).`, `The hub is not reachable (${hub}). The link may be out of date: ask the other person for a new one (/nogit:link).`), 502);
    }
    const st = await getJson(`${hub}/api/state?token=${encodeURIComponent(token)}`, 6000);
    if (st.status === 401) throw ctlError(t('Saites token nav derīgs. Palūdz otram jaunu saiti (/nogit:link).', 'The link token is not valid. Ask the other person for a new link (/nogit:link).'), 401);
    const name = resolveName(body.name || linkName);
    writeProjectConfig(root, { hub, token, user: name });
    const inst = await restartInstance(root);
    if (!inst) throw ctlError(t('Projekta sinhronizāciju neizdevās palaist (skat. ~/.kopa/agent.log).', 'Could not start syncing the project (see ~/.kopa/agent.log).'), 500);
    const synced = await waitSynced(inst, 5000);
    const s = inst.status();
    return {
      ok: true, role: 'guest', root, name, project: s.project || health.json.project || null, hub, link: `${hub}/?token=${token}`,
      files: s.files, online: s.online, connected: s.connected, synced,
    };
  }

  async function ctlLeave(body) {
    if (!body.cwd) throw ctlError(t('Trūkst cwd.', 'Missing cwd.'));
    const found = home.findProject(path.resolve(String(body.cwd)));
    if (!found || found.cfg.mode !== 'plugin') throw ctlError(t('Šī mape nav pieslēgta kopa.', 'This folder is not connected to nogit.'), 404);
    const root = found.root;
    await stopInstance(root);
    forgetProject(root);
    try { fs.rmSync(configPath(root), { force: true }); } catch (_) {}
    rootCache.clear();
    let hubStopped = false;
    if (hubRt && normKey(hubRt.root) === normKey(root)) {
      await stopHub();
      state.hub = null;
      save();
      hubStopped = true;
    }
    log(t(`mape atvienota: ${root}`, `folder disconnected: ${root}`));
    return { ok: true, root, hubStopped };
  }

  function hubStatus() {
    if (!hubRt) return null;
    const l = hubLinks();
    return {
      project: hubRt.project, root: hubRt.root, port: hubRt.port, hubLocal: l.hubLocal, hubPublic: l.hubPublic, hubLan: l.hubLan,
      link: l.link, token: hubRt.token, tunnel: !!hubRt.tunnel, tunnelStarting: !!hubRt.tunnelStarting, tunnelError: hubRt.tunnelError || null,
      tunnelPid: hubRt.tunnel ? hubRt.tunnel.pid : null, tunnelKept: !!(hubRt.tunnel && hubRt.tunnel.adopted),
      dataDir: hubRt.dataDir, hasPluginTarball: !!tarball,
    };
  }
  async function ctlStatus(cwd) {
    // just restarted and the previous agent's tunnel is being picked up (normally well under a second):
    // answer with the public link, not with the LAN one
    if (hubRt && hubRt.adopting && hubRt.tunnelStarting) await Promise.race([hubRt.tunnelStarting, sleep(1500)]);
    const out = {
      ok: true, kopa: true, version: me.version, built: me.built, script: process.argv[1] || null,
      port, pid: process.pid, name: state.name || null, uptimeMs: Date.now() - bootAt, home: dir, ready,
      replaced: retired ? upgrade.pick(retired) : null,
      pluginRoot: pluginRoot(),
      projects: state.projects.map((p) => p.root), hub: hubStatus(), project: null,
    };
    if (cwd) {
      const inst = await route(path.resolve(String(cwd)));
      if (inst) {
        const s = inst.status();
        const hosted = hubRt && normKey(hubRt.root) === normKey(s.root);
        s.role = hosted ? 'host' : 'guest';
        s.link = hosted ? hubLinks().link : `${inst.cfg.hub}/?token=${inst.cfg.token}`;
        s.hubVersion = inst.hubVersion || null;
        out.project = s;
      }
    }
    return out;
  }

  // ---------- HTTP ----------
  function readBody(req) {
    return new Promise((resolve) => {
      const chunks = []; let size = 0;
      req.on('data', (c) => { size += c.length; if (size <= daemon.MAX_BODY) chunks.push(c); });
      req.on('end', () => {
        if (size > daemon.MAX_BODY) return resolve(null);
        try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')); } catch (_) { resolve(null); }
      });
      req.on('error', () => resolve(null));
    });
  }

  const server = http.createServer(async (req, res) => {
    const send = (code, obj) => {
      if (res.writableEnded) return;
      const b = JSON.stringify(obj == null ? {} : obj);
      res.writeHead(code, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(b) });
      res.end(b);
    };
    try {
      if (daemon.fromBrowser(req)) return send(403, {});
      const url = req.url || '/';
      // --- hooks: the hot path ---
      if (req.method === 'POST' && url.startsWith(HOOK_PREFIX)) {
        const event = decodeURIComponent(url.slice(HOOK_PREFIX.length).split('?')[0]);
        const payload = await readBody(req);
        if (!payload || typeof payload !== 'object') return send(200, {});
        let inst = route(payload.cwd);
        if (!inst) return send(200, {});
        if (typeof inst.then === 'function') inst = await inst;
        if (!inst) return send(200, {});
        if (event === 'SessionStart' && !inst.conn.welcomed) await Promise.race([inst.whenWelcome, sleep(1000)]);
        return send(200, await inst.handleHook(event, payload)); // a gated write answers after the coordinator's verdict
      }
      // --- idle-session wake: long-poll from `kopa wait` ---
      if (req.method === 'POST' && url.split('?')[0] === daemon.WAIT_PATH) {
        const body = await readBody(req);
        if (!body || typeof body !== 'object') return send(200, { wake: false });
        let inst = route(body.cwd);
        if (inst && typeof inst.then === 'function') inst = await inst;
        if (!inst) return send(200, { wake: false, why: 'not-a-project' });
        const r = await inst.handleWait(body, (cb) => res.on('close', () => { if (!res.writableEnded) cb(); }));
        return send(200, r);
      }
      if (req.method === 'POST' && url.startsWith(MCP_PREFIX)) {
        const op = decodeURIComponent(url.slice(MCP_PREFIX.length).split('?')[0]);
        const body = await readBody(req);
        if (!body) return send(200, { text: 'nogit: invalid request' });
        let inst = route(body.root || body.cwd);
        if (inst && typeof inst.then === 'function') inst = await inst;
        if (!inst) return send(200, { text: NOT_PROJECT });
        if (!inst.conn.welcomed) await Promise.race([inst.whenWelcome, sleep(1000)]);
        return send(200, await inst.handleMcp(op, body));
      }
      if (!url.startsWith(CTL_PREFIX)) return send(404, {});
      const u = new URL(url, 'http://127.0.0.1');
      const op = u.pathname.slice(CTL_PREFIX.length);
      if (op === 'ping' && req.method === 'GET') {
        return send(200, { ok: true, kopa: true, version: me.version, built: me.built, pid: process.pid, ready });
      }
      if (req.headers['x-kopa-ctl'] !== state.ctlToken) return send(401, { ok: false, error: t('nav atļauts', 'not allowed') });
      lastUse = Date.now();
      if (op === 'status' && req.method === 'GET') return send(200, await ctlStatus(u.searchParams.get('cwd')));
      if (req.method !== 'POST') return send(404, {});
      const body = (await readBody(req)) || {};
      if (op === 'start') return send(200, await ctlStart(body));
      if (op === 'join') return send(200, await ctlJoin(body));
      if (op === 'leave') return send(200, await ctlLeave(body));
      if (op === 'stop') {
        // a takeover that is not newer than us is refused: versions never go down and never ping-pong
        if (body.ifOlderThan && upgrade.cmp(me, body.ifOlderThan) >= 0) return send(200, { ok: true, stopped: false, version: me.version, built: me.built });
        const keepTunnel = body.keepTunnel === true;
        send(200, { ok: true, stopped: true, keepTunnel });
        setTimeout(() => shutdown(keepTunnel ? t('nomaiņa ar jaunāku versiju', 'replaced by a newer version') : 'stop', { keepTunnel }), 20);
        return undefined;
      }
      return send(404, {});
    } catch (e) {
      if (!(e && e.ctl)) log(t('pieprasījuma kļūda: ', 'request error: ') + ((e && e.stack) || e));
      const isHook = (req.url || '').startsWith(HOOK_PREFIX);
      return send(isHook ? 200 : (e && e.status) || 500, isHook ? {} : { ok: false, error: (e && e.message) || t('kļūda', 'error') });
    }
  });
  server.keepAliveTimeout = 60000;
  server.on('connection', (s) => { try { s.setNoDelay(true); } catch (_) {} });

  const tryListen = () => new Promise((resolve) => {
    const onError = (e) => resolve(e);
    server.once('error', onError);
    server.listen(port, '127.0.0.1', () => { server.removeListener('error', onError); resolve(null); });
  });
  let listening = await tryListen();
  while (listening && listening.code === 'EADDRINUSE' && retired && Date.now() < takeoverUntil) {
    // takeover: the old agent is still closing, or another old process grabbed the port in between
    const info = await home.pingInfo(port, 400);
    if (info && info.pid !== retired.pid) {
      if (upgrade.cmp(me, info) <= 0) break; // someone as new as us got there first
      if (!(await retire(info))) return;
    } else await sleep(25);
    listening = await tryListen();
  }
  if (listening) {
    if (listening.code === 'EADDRINUSE' && (await home.ping(port, 1500))) { log(t('cits kopa aģents jau klausās; izeju', 'another nogit agent is already listening; exiting')); return; }
    log(t(`ports ${port} nav pieejams: ${listening.message}`, `port ${port} is not available: ${listening.message}`));
    const e = new Error(t(`kopa aģents nevar klausīties uz porta ${port}: ${listening.code || listening.message}. Iestati citu ar KOPA_PORT.`, `the nogit agent cannot listen on port ${port}: ${listening.code || listening.message}. Set another one with KOPA_PORT.`));
    e.userFacing = true;
    throw e;
  }

  const pidFile = path.join(dir, 'agent.pid');
  server.on('error', (e) => log(t('HTTP servera kļūda: ', 'HTTP server error: ') + ((e && e.message) || e)));
  const writePid = () => { try { fs.writeFileSync(pidFile, String(process.pid)); } catch (_) {} };
  const dropPid = () => { try { if (fs.readFileSync(pidFile, 'utf8').trim() === String(process.pid)) fs.unlinkSync(pidFile); } catch (_) {} };
  if (retired) {
    // the old agent has written its last state by now (its HTTP server closes last); it may still delete the
    // pid file on its way out, so ours is written once more a moment later
    loadState();
    const again = setTimeout(() => { try { if (!stopping && fs.readFileSync(pidFile, 'utf8').trim() !== String(process.pid)) writePid(); } catch (_) { if (!stopping) writePid(); } }, 1500);
    if (again.unref) again.unref();
  }
  writePid();
  process.on('exit', dropPid);
  save();
  log(t(`kopa aģents ${versionMod.label()} klausās 127.0.0.1:${port} (pid ${process.pid}, mape ${dir}${retired ? `, nomainīja ${versionMod.label(upgrade.pick(retired))}` : ''})`, `nogit agent ${versionMod.label()} listening on 127.0.0.1:${port} (pid ${process.pid}, folder ${dir}${retired ? `, replaced ${versionMod.label(upgrade.pick(retired))}` : ''})`));

  let idleTimer = null;
  let resolveDone;
  const done = new Promise((r) => (resolveDone = r));
  async function shutdown(why, { keepTunnel = false } = {}) {
    if (stopping) return;
    stopping = true;
    keepTunnelOnExit = keepTunnel;
    log(t(`aģents beidz darbu (${why})`, `agent shutting down (${why})`));
    clearInterval(idleTimer);
    for (const k of [...instances.keys()]) {
      const inst = instances.get(k);
      instances.delete(k);
      try { await inst.close(); } catch (_) {}
    }
    await stopHub({ keepTunnel });
    await new Promise((r) => { server.close(() => r()); if (server.closeAllConnections) server.closeAllConnections(); });
    dropPid();
    resolveDone();
  }
  process.on('SIGINT', () => shutdown('SIGINT').then(() => process.exit(0)));
  process.on('SIGTERM', () => shutdown('SIGTERM').then(() => process.exit(0)));
  process.on('uncaughtException', (e) => log('uncaughtException: ' + ((e && e.stack) || e)));
  process.on('unhandledRejection', (e) => log('unhandledRejection: ' + ((e && e.stack) || e)));

  // ---------- restore ----------
  buildTarball();
  if (state.hub && state.hub.root && state.hub.token) {
    try {
      const prevPort = state.hub.port;
      await startHub({ root: state.hub.root, project: state.hub.project, wantTunnel: !!state.hub.tunnel });
      const cfg = readConfig(state.hub.root);
      if (usable(cfg) && hubRt.port !== prevPort) {
        // the old port was taken: point the host project at the new one
        writeProjectConfig(state.hub.root, { hub: `http://127.0.0.1:${hubRt.port}`, token: hubRt.token, user: cfg.user });
      }
      if (state.hub.tunnel) startTunnel(); // background: the previous agent's tunnel is reused when it is still there, else the URL is new
    } catch (e) {
      log(t('hub atjaunošana neizdevās: ', 'hub restore failed: ') + (e && e.message));
    }
  }
  if (state.tunnel && !(hubRt && state.hub && state.hub.tunnel && !process.env.KOPA_NO_TUNNEL)) {
    // a tunnel without its hub (the hub did not come back, or the tunnel is switched off): do not leave it behind
    try { if (require('../hub/tunnel.js').killRecorded(state.tunnel)) log(t(`lieks tunelis apturēts (cloudflared pid ${state.tunnel.pid})`, `stopped a stray tunnel (cloudflared pid ${state.tunnel.pid})`)); } catch (_) {}
    recordTunnel(null);
  }
  for (const p of [...state.projects]) {
    const cfg = readConfig(p.root);
    if (usable(cfg)) getInstance(p.root);
    else forgetProject(p.root);
  }
  ready = true;

  // keeps kopa current by itself (see autoupdate.js): no update commands for anyone
  const selfUpdate = require('./autoupdate').start({
    port, script: process.argv[1] ? path.resolve(process.argv[1]) : null, log,
    roots: () => state.projects.map((p) => p.root),
    busy: () => [...instances.values()].some((inst) => inst.hooks && [...inst.hooks.sessions.values()].some((S) => S.status === 'working' && Date.now() - (S.lastHookAt || 0) < 10 * 60 * 1000)),
  });
  const selfUpdateStop = selfUpdate.stop;
  // anonymous, opt-out usage events (see telemetry.js): count this install once
  try { require('./telemetry').track('install'); } catch (_) {}
  process.on('exit', () => { try { selfUpdateStop(); } catch (_) {} });

  idleTimer = setInterval(() => {
    if (!hubRt && instances.size === 0 && starting.size === 0 && Date.now() - lastUse > IDLE_EXIT_MS) shutdown(t('dīkstāve', 'idle')).then(() => process.exit(0));
  }, 60000);
  if (idleTimer.unref) idleTimer.unref();

  await done;
  process.exit(0);
}

module.exports = { run, pluginRoot, NOT_PROJECT };
