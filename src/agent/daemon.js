'use strict';
const { t } = require('../shared/lang');
// kopa up — local daemon: one WebSocket to the hub, live file sync, Claude Code HTTP hook server.
const http = require('http');
const path = require('path');
const { HOOK_PATH_PREFIX, VERSION } = require('../shared/protocol');
const { readConfig, userError } = require('./config');
const { createIgnore } = require('./ignore');
const { Conn } = require('./conn');
const { Sync } = require('./sync');
const { Hooks } = require('./hooks');
const { Tailer } = require('./transcript');
const { createBridge } = require('./mcp-bridge');

const MCP_PATH_PREFIX = '/kopa-mcp/';
const WAIT_PATH = '/kopa-wait';
const WAIT_HOLD_MS = Number(process.env.KOPA_WAIT_HOLD_MS) || 25000;

const MAX_BODY = 32 * 1024 * 1024;

// A request that came from a web page (CSRF / DNS rebinding) must never reach hooks or control endpoints.
function fromBrowser(req) {
  const h = req.headers || {};
  if (h.origin || h['sec-fetch-site'] || h['sec-fetch-mode']) return true;
  const host = String(h.host || '').replace(/:\d+$/, '').toLowerCase();
  return !!host && host !== '127.0.0.1' && host !== 'localhost' && host !== '[::1]';
}

// http:false -> no own HTTP server (the machine agent routes hooks to handleHook/handleMcp) and no waiting.
async function start({ root, print, http: withHttp } = {}) {
  root = path.resolve(root || process.cwd());
  const cfg = readConfig(root);
  if (!cfg || !cfg.hub || !cfg.token || !cfg.user) {
    throw userError(t(`Šī mape nav pieslēgta kopa. Vispirms palaid: kopa init --hub <url> --token <T> --name <vārds>  (${root})`, `This folder is not connected to nogit. First run: kopa init --hub <url> --token <T> --name <name>  (${root})`));
  }
  const ignored = createIgnore(root);
  const conn = new Conn({ hub: cfg.hub, token: cfg.token, user: cfg.user, machine: cfg.machine });
  const sync = new Sync({ root, conn, ignored, machine: cfg.machine, user: cfg.user });
  let hooks;
  const tailer = new Tailer((key, text) => hooks && hooks.onTranscriptText(key, text));
  hooks = new Hooks({ root, cfg, conn, sync, tailer, ignored });
  const bridge = createBridge({ hooks, conn, cfg });
  // desktop / webhook pings for the few things that need this person (see notify.js). Off by default for noise.
  const notifier = require('./notify').createNotifier();

  // ---------- status line ----------
  const status = { project: '', online: [], lastNote: '' };
  let statusTimer = null;
  const tty = print && process.stdout.isTTY;
  let lastPrinted = '';
  function renderStatus() {
    statusTimer = null;
    if (!print) return;
    const dot = conn.welcomed ? '●' : '○';
    const state = conn.welcomed ? t('savienots', 'connected') : (conn.badToken ? t('nepareizs token', 'wrong token') : t('atvienots, mēģina vēlreiz', 'disconnected, retrying'));
    const mine = [...hooks.sessions.values()].filter((s) => !s.ended && !s.agentId).length;
    const others = (hooks.mirror.online || []).filter((o) => o.role === 'agent' && o.user !== cfg.user).map((o) => o.user);
    const line = `kopa ${dot} ${state} · ${cfg.user}${status.project ? ' @ ' + status.project : ''} · ${t('faili', 'files')} ${sync.fileCount()} · ↑${sync.stats.up} ↓${sync.stats.down}` +
      (sync.stats.merges ? ` · ${t('apvienoti', 'merged')} ${sync.stats.merges}` : '') + ` · ${t('manas sesijas', 'my sessions')} ${mine}` +
      (others.length ? ` · online: ${[...new Set(others)].join(', ')}` : '') + (status.lastNote ? ` · ${status.lastNote}` : '');
    if (line === lastPrinted) return;
    lastPrinted = line;
    if (tty) {
      const cols = process.stdout.columns || 120;
      process.stdout.write('\r\x1b[2K' + (line.length > cols - 1 ? line.slice(0, cols - 2) + '…' : line));
    } else {
      process.stdout.write(line + '\n');
    }
  }
  function scheduleStatus() {
    if (!print || statusTimer) return;
    statusTimer = setTimeout(renderStatus, tty ? 100 : 1500);
  }
  function note(msg) {
    if (!print) return;
    if (tty) process.stdout.write('\r\x1b[2K' + msg + '\n');
    else process.stdout.write(msg + '\n');
    lastPrinted = '';
    scheduleStatus();
  }

  // ---------- hub messages ----------
  let resolveWelcome;
  const firstWelcome = new Promise((r) => (resolveWelcome = r));
  conn.on('message', (m) => {
    switch (m.t) {
      case 'welcome': {
        status.project = m.project || '';
        hooks.project = status.project;
        hooks.onState(m.state);
        if (m.settings && typeof m.settings === 'object') hooks.setSettings(m.settings);
        hooks.hubFeatures = m.features && typeof m.features === 'object' ? m.features : {};
        hooks.hubVersion = m.version || null;
        if (hooks.hubFeatures.changesets) {
          // who to name as the author of this person's commits (the hub commits one per change set)
          const { execFile } = require('child_process');
          const ask = (k) => new Promise((r) => execFile('git', ['-C', root, 'config', k], { timeout: 3000, windowsHide: true }, (e, out) => r(e ? '' : String(out).trim())));
          Promise.all([ask('user.name'), ask('user.email')]).then(([name, email]) => { if (name || email) conn.send({ t: 'identity', name, email }); }).catch(() => {});
        }
        hooks.onHubUp();
        if (m.claimLeaseMs) hooks.claimLeaseMs = Number(m.claimLeaseMs) || hooks.claimLeaseMs;
        const r = sync.reconcile(m.manifest || [], m.deleted);
        hooks.resync();
        if (r.backups && r.backups.length) hooks.onBackups(r.backups);
        if (r.backups && r.backups.length) note(t(`kopa: ${r.backups.length} lokāli faili atšķīrās no hub — hub versija paņemta, tavas kopijas saglabātas .kopa/backup/`, `nogit: ${r.backups.length} local files differed from the hub; took the hub version, your copies are saved in .kopa/backup/`));
        resolveWelcome();
        break;
      }
      case 'state': hooks.onState(m); break;
      case 'conflict': {
        const c = m.conflict || m;
        hooks.onConflict(c);
        note(c.mode === 'latest'
          ? t(`kopa: jaunākais uzvar — ${c.label || 'tava sesija'} pārņem darbu, ko darīja ${c.withLabel || c.withUser || '?'} (${c.withTask || ''})`, `nogit: newest wins, ${c.label || 'your session'} takes over the work of ${c.withLabel || c.withUser || '?'} (${c.withTask || ''})`)
          : t(`⚠ kopa konflikts: ${c.withLabel || c.withUser || ''} jau dara: ${c.withTask || ''}`, `⚠ nogit conflict: ${c.withLabel || c.withUser || ''} is already doing: ${c.withTask || ''}`));
        if (c.mode !== 'latest') notifier.fire({ key: 'conflict:' + (c.sessionKey || c.id || ''), kind: 'blocked', title: t('kopa: tev jāizlemj', 'nogit: needs you'), body: t(`${c.withLabel || c.withUser || ''} jau dara: ${c.withTask || ''}`, `${c.withLabel || c.withUser || ''} is already doing: ${c.withTask || ''}`) });
        break;
      }
      case 'conflict.cancel': hooks.onConflictCancel(m); break;
      case 'gate': hooks.onGate(m); break;
      case 'inbox': {
        hooks.onInbox(m);
        if (m.kind === 'warn') {
          notifier.fire({ key: 'broke:' + (m.to && m.to.sessionKey || ''), kind: 'error', title: t('kopa: lietotne salūza', 'nogit: the app broke'), body: String(m.text || '').slice(0, 160) });
          try { require('./telemetry').track('check_failed', { token: cfg.token }); } catch (_) {}
        }
        break;
      }
      case 'file.ack': case 'file.update': case 'file.deleted': case 'file.data': sync.handle(m); break;
      case 'error': if (m.path) sync.handle(m); if (print) note(t('kopa hub kļūda: ', 'nogit hub error: ') + m.message); break;
      default: break;
    }
    scheduleStatus();
  });
  conn.on('open', scheduleStatus);
  conn.on('down', () => { hooks.onHubDown(); scheduleStatus(); });
  // Decision trace of this machine's hooks (gate waits, stops, answers) as JSON lines in ~/.kopa/trace.log:
  // read by `kopa trace` next to the hub's own trace.
  if (!process.env.KOPA_NO_TRACE) {
    const fsT = require('fs');
    const traceFile = path.join(require('./home').kopaHome(), 'trace.log');
    let rotated = false;
    hooks.onTrace = (rec) => {
      try {
        if (!rotated) { rotated = true; try { if (fsT.statSync(traceFile).size > 2 * 1024 * 1024) fsT.renameSync(traceFile, traceFile + '.1'); } catch (_) {} }
        fsT.appendFile(traceFile, JSON.stringify({ ...rec, user: cfg.user, project: status.project || undefined }) + '\n', () => {});
      } catch (_) {}
    };
  }
  sync.on('skipped', (list) => { hooks.onSkipped(list); if (print) note(t(`kopa: ${list.length} faili netiek sinhronizēti`, `nogit: ${list.length} files are not synced`) + `: ${list.slice(0, 3).map((x) => `${x.rel} (${x.reason})`).join('; ')}`); });
  const staleTimer = setInterval(() => { try { hooks.sweepStale(); } catch (_) {} }, 60000);
  if (staleTimer.unref) staleTimer.unref();
  conn.on('status', scheduleStatus);
  sync.on('activity', scheduleStatus);

  function handleHook(event, payload) {
    let reply = {};
    try { reply = hooks.handle(event, payload) || {}; } catch (_) { reply = {}; }
    scheduleStatus();
    // a write that waits for the coordinator's verdict answers later (PreToolUse only)
    if (reply && typeof reply.then === 'function') return reply.then((r) => { scheduleStatus(); return r || {}; }, () => ({}));
    return reply;
  }
  async function handleMcp(op, body) {
    let out;
    try { out = await bridge.handle(op, body); } catch (e) { out = { text: 'nogit error: ' + (e && e.message) }; }
    scheduleStatus();
    return out;
  }
  // Long-poll of `kopa wait` (idle-session wake). `onClose(cb)` lets us notice a waiter whose process died.
  function handleWait(body, onClose) {
    if (!body || typeof body !== 'object') return Promise.resolve({ wake: false });
    let answered = false;
    if (typeof onClose === 'function') onClose(() => { if (!answered) { try { hooks.waiterGone(body); } catch (_) {} } });
    return hooks.wait(body, WAIT_HOLD_MS).then((r) => { answered = true; return r; }, () => { answered = true; return { wake: false }; });
  }
  function statusInfo() {
    const m = hooks.mirror || {};
    return {
      root, project: status.project || null, user: cfg.user, machine: cfg.machine, hub: cfg.hub,
      connected: !!conn.welcomed, badToken: !!conn.badToken, files: sync.fileCount(),
      up: sync.stats.up, down: sync.stats.down, merges: sync.stats.merges,
      sessions: m.sessions || [], claims: m.claims || [],
      online: [...new Set((m.online || []).filter((o) => o.role === 'agent').map((o) => o.user))],
      conflictMode: (hooks.settings && hooks.settings.conflictMode) || (m.settings && m.settings.conflictMode) || null,
      downForMs: hooks._downFor(), lastError: conn.lastError || null,
      skipped: sync.skipped ? [...sync.skipped.values()] : [],
      waiting: [...hooks.sessions.values()].filter((x) => x.waiter).length,
      mySessions: [...hooks.sessions.values()].filter((x) => !x.ended && !x.agentId).length,
    };
  }

  let closed = false;
  if (withHttp === false) {
    sync.start();
    conn.start();
    const closeCore = async () => {
      if (closed) return;
      closed = true;
      clearInterval(staleTimer);
      hooks.close();
      bridge.close();
      tailer.closeAll();
      conn.close();
      await sync.close();
    };
    return { close: closeCore, handleHook, handleMcp, handleWait, status: statusInfo, whenWelcome: firstWelcome, conn, sync, hooks, cfg, root };
  }

  // ---------- hook HTTP server ----------
  const server = http.createServer((req, res) => {
    const send = (code, obj) => {
      const body = JSON.stringify(obj);
      res.writeHead(code, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) });
      res.end(body);
    };
    if (fromBrowser(req)) return send(403, {});
    if (req.method === 'GET' && (req.url === '/health' || req.url === HOOK_PATH_PREFIX + 'health')) {
      return send(200, { ok: true, version: VERSION, connected: conn.welcomed, user: cfg.user, root });
    }
    if (req.method === 'POST' && req.url.startsWith(MCP_PATH_PREFIX)) {
      const op = decodeURIComponent(req.url.slice(MCP_PATH_PREFIX.length).split('?')[0]);
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', async () => {
        let out;
        try {
          out = await handleMcp(op, JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'));
        } catch (e) {
          out = { text: 'nogit error: ' + (e && e.message) };
        }
        try { send(200, out); } catch (_) {}
      });
      return;
    }
    if (req.method === 'POST' && req.url.split('?')[0] === WAIT_PATH) {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        let body = null;
        try { body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); } catch (_) { body = null; }
        handleWait(body, (cb) => res.on('close', () => { if (!res.writableEnded) cb(); })).then((r) => { try { send(200, r); } catch (_) {} });
      });
      return;
    }
    if (req.method !== 'POST' || !req.url.startsWith(HOOK_PATH_PREFIX)) return send(404, {});
    const event = decodeURIComponent(req.url.slice(HOOK_PATH_PREFIX.length).split('?')[0]);
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size <= MAX_BODY) chunks.push(c);
    });
    req.on('end', () => {
      let reply = {};
      try {
        const payload = size > MAX_BODY ? null : JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
        reply = handleHook(event, payload);
      } catch (_) {
        reply = {};
      }
      if (reply && typeof reply.then === 'function') { reply.then((r) => { try { send(200, r || {}); } catch (_) {} }); return; }
      send(200, reply);
    });
    req.on('error', () => { try { send(200, {}); } catch (_) {} });
  });
  server.keepAliveTimeout = 60000;
  await new Promise((resolve, reject) => {
    server.once('error', (e) => {
      if (e.code === 'EADDRINUSE') reject(userError(t(`Ports ${cfg.hookPort} jau aizņemts (vai kopa up jau darbojas šajā mapē?). Nomaini ar: kopa init ... --hook-port <cits>`, `Port ${cfg.hookPort} is already in use (is kopa up already running in this folder?). Change it with: kopa init ... --hook-port <other>`)));
      else reject(e);
    });
    server.listen(cfg.hookPort || 4546, '127.0.0.1', resolve);
  });
  server.on('connection', (s) => { try { s.setNoDelay(true); } catch (_) {} });

  sync.start();
  conn.start();

  if (print) {
    process.stdout.write(`nogit ${VERSION} · ${t('projekts', 'project')} ${root}\n` +
      `hooks: http://127.0.0.1:${cfg.hookPort}${HOOK_PATH_PREFIX}*  ·  hub: ${cfg.hub}\n` +
      t('Atstāj šo logu vaļā. Citā terminālī šajā mapē palaid: claude\n', 'Keep this window open. In another terminal in this folder run: claude\n'));
  }

  // wait briefly for the first welcome so `kopa up` starts in sync (never blocks hooks)
  await Promise.race([firstWelcome, new Promise((r) => setTimeout(r, 2000))]);
  renderStatus();

  async function close() {
    if (closed) return;
    closed = true;
    clearTimeout(statusTimer);
    clearInterval(staleTimer);
    hooks.close();
    bridge.close();
    tailer.closeAll();
    conn.close();
    await sync.close();
    await new Promise((r) => { server.close(() => r()); if (server.closeAllConnections) server.closeAllConnections(); });
    if (tty) process.stdout.write('\n');
  }

  if (print) {
    const onSig = () => { close().finally(() => process.exit(0)); };
    process.once('SIGINT', onSig);
    process.once('SIGTERM', onSig);
  }

  return { close, port: cfg.hookPort, handleHook, handleMcp, handleWait, status: statusInfo, whenWelcome: firstWelcome, conn, sync, hooks, cfg, root };
}

module.exports = { start, fromBrowser, MAX_BODY, WAIT_PATH };
