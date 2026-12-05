'use strict';
// kopa hub: canonical files + live state + AI coordinator + dashboard server.
const http = require('http');
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const os = require('os');
const { WebSocketServer, WebSocket } = require('ws');
const P = require('../shared/protocol');
const { t } = require('../shared/lang');
const { FileStore } = require('./state');
const { diff3Texts, eolPlan, applyEol, toLf, eolForResult } = require('./merge');
const { createAI, jaccard, mentionedFiles, maybeRelated, fileMatches } = require('./ai');
const { createChangesets, isBinary } = require('./changesets');
const { createGitLog } = require('./gitlog');
const { createChecks, humanMessage: checkMessage } = require('./checks');
const { contractChanges, decisionText } = require('./decisions');
const invite = require('./invite');

const lc = (s) => String(s == null ? '' : s).toLowerCase();
const CONFLICT_MODES = {
  auto: t('Komandas vadītājs', 'Team lead'), ask: t('Jautāt', 'Ask'), latest: t('Jaunākais uzvar', 'Newest wins'), off: t('Izslēgts', 'Off'),
};
function normMode(m) {
  const v = lc(m).trim();
  if (v === 'newest' || v === 'jaunakais' || v === 'jaunākais') return 'latest';
  if (v === 'jautat' || v === 'jautāt') return 'ask';
  if (v === 'lead' || v === 'vaditajs' || v === 'vadītājs' || v === 'ai') return 'auto';
  if (v === 'izslegts' || v === 'izslēgts' || v === 'none') return 'off';
  return Object.prototype.hasOwnProperty.call(CONFLICT_MODES, v) ? v : null;
}

function lanIp() {
  const nets = os.networkInterfaces();
  const cands = [];
  for (const list of Object.values(nets)) for (const n of list || []) {
    if ((n.family === 'IPv4' || n.family === 4) && !n.internal) cands.push(n.address);
  }
  return cands.find((a) => /^192\.168\./.test(a)) || cands.find((a) => /^10\./.test(a))
    || cands.find((a) => /^172\.(1[6-9]|2\d|3[01])\./.test(a)) || cands[0] || '127.0.0.1';
}

function readBody(req, limit = 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', (c) => { size += c.length; if (size > limit) { reject(new Error('body too large')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function withTimeout(promise, ms, what) {
  let timer;
  return Promise.race([promise, new Promise((_, rej) => { timer = setTimeout(() => rej(new Error(`${what || 'operation'}: timeout`)), ms); })])
    .finally(() => clearTimeout(timer));
}

async function start(opts = {}) {
  const env = process.env;
  const print = !!opts.print;
  const startedAt = Date.now();
  const warnings = []; // last hub-side problems, for /api/doctor (the token is scrubbed)
  let scrub = (t) => t;
  const rawLog = opts.log || ((...a) => { if (print) console.log('[kopa hub]', ...a); });
  const log = (...a) => {
    const text = scrub(a.map((x) => (typeof x === 'string' ? x : String(x && x.message || x))).join(' '));
    warnings.push({ ts: Date.now(), text: text.slice(0, 300) });
    if (warnings.length > 30) warnings.splice(0, warnings.length - 30);
    rawLog(text);
  };
  const port = opts.port != null ? Number(opts.port) : P.DEFAULT_HUB_PORT;
  const dataDir = path.resolve(opts.data || 'kopa-hub-data');
  const LEASE = Number(opts.claimLeaseMs || env.KOPA_CLAIM_LEASE_MS) || P.CLAIM_LEASE_MS;
  const GONE = Number(opts.agentGoneMs || env.KOPA_AGENT_GONE_MS) || 60000;
  const ACTIVE = P.ACTIVE_WINDOW_MS;

  const store = new FileStore(dataDir, log);
  store.load();

  // token: explicit > saved in data dir > new random
  const tokenFile = path.join(dataDir, 'token');
  let token = opts.token ? String(opts.token) : null;
  if (!token) { try { token = fs.readFileSync(tokenFile, 'utf8').trim() || null; } catch (_) {} }
  if (!token) token = P.randomToken(12);
  try { fs.writeFileSync(tokenFile, token); } catch (_) {}
  scrub = (t) => String(t).split(token).join('***');

  // Per-user keys (for a hosted hub): besides the master project token, each teammate can have their own
  // key, so one person can be removed without rotating everyone's. A key maps to a user name, which the
  // connection is then pinned to (no impersonation). Sources, merged: opts.userKeys {user:key},
  // env KOPA_USER_KEYS ("anna:k1,janis:k2" or JSON {"anna":"k1"}), and <data>/keys.json ({user:key}).
  const userKeyToUser = new Map(); // key -> user
  (function loadUserKeys() {
    const add = (user, key) => { user = String(user || '').trim().slice(0, 40); key = String(key || '').trim(); if (user && key) userKeyToUser.set(key, user); };
    const fromObj = (o) => { if (o && typeof o === 'object') for (const k of Object.keys(o)) add(k, o[k]); };
    fromObj(opts.userKeys);
    const envRaw = String(env.KOPA_USER_KEYS || '').trim();
    if (envRaw) { try { fromObj(JSON.parse(envRaw)); } catch (_) { for (const pair of envRaw.split(/[,\s]+/)) { const i = pair.indexOf(':'); if (i > 0) add(pair.slice(0, i), pair.slice(i + 1)); } } }
    try { fromObj(JSON.parse(fs.readFileSync(path.join(dataDir, 'keys.json'), 'utf8'))); } catch (_) {}
  })();
  const keyUser = (t) => (typeof t === 'string' && userKeyToUser.has(t) ? userKeyToUser.get(t) : null);

  const project = opts.project || store.project || path.basename(process.cwd());
  store.project = project;
  const ai = createAI({ log, mode: opts.aiMode });
  let conflictMode = normMode(opts.conflictMode) || normMode(env.KOPA_CONFLICTS) || normMode(store.settings.conflictMode) || 'auto';
  // projects made before the team lead existed move to it once (their "ask" was the old default)
  if (!store.settings.leadIntroduced) {
    if (conflictMode === 'ask' && !opts.conflictMode && !env.KOPA_CONFLICTS && store.settings.conflictMode) conflictMode = 'auto';
    store.settings.leadIntroduced = true;
  }
  if (opts.conflictMode && !normMode(opts.conflictMode)) log(t(`nezināms konfliktu režīms "${opts.conflictMode}", lietoju ${conflictMode}`, `unknown conflict mode "${opts.conflictMode}", using ${conflictMode}`));
  store.settings.conflictMode = conflictMode;
  const settingsView = () => ({ conflictMode });
  ai.onChange(({ mode, was }) => {
    if (closing) return;
    if (mode !== was) emit('settings', { setting: 'ai', value: mode, text: `${t('AI koordinators', 'AI coordinator')}: ${ai.describe()}` });
    scheduleState();
  });
  const aiView = () => ({ mode: ai.mode, describe: ai.describe() });
  const HIGH_WATER = Number(env.KOPA_WS_HIGH_WATER) || 8 * 1024 * 1024; // per-connection send buffer limit
  const net = { superseded: 0, queuedMax: 0, statesSkipped: 0, eventsSkipped: 0, rateLimited: 0 };
  let lastPublic = null; // {base, at}: the public address visitors last reached us by (tunnel)
  if (opts.hostName) { store.settings.hostName = String(opts.hostName).slice(0, 60); store.markDirty(); }

  // ---------------- live state ----------------
  const conns = new Set(); // {ws, role, user, machine, since, alive}
  const sessions = new Map(); // key -> session
  const claims = new Map(); // path -> claim
  const events = (store.events || []).slice(-500);
  let eventSeq = events.reduce((m, e) => Math.max(m, Number(e.id) || 0), 0);
  store.getEvents = () => events;
  const conflicts = new Map(); // id -> Conflict
  const pairCooldown = new Map(); // "a|b" -> {ts, prompt, accepted}
  const goneTimers = new Map(); // machine -> timeout
  const syncEventAt = new Map(); // path -> ts
  const pathQueues = new Map(); // path -> Promise
  const mergeStats = { clean: 0, ai: 0, lost: 0, lastMs: null, lastAiMs: null };
  let seq = 0;
  let closing = false;
  const nextId = (p) => `${p}${Date.now().toString(36)}${(++seq).toString(36)}`;

  const agents = () => [...conns].filter((c) => c.role === 'agent');
  function send(c, msg) {
    if (c.ws.readyState !== WebSocket.OPEN) return;
    c.ws.send(typeof msg === 'string' ? msg : JSON.stringify(msg));
  }
  const congested = (c) => c.ws.bufferedAmount > HIGH_WATER;
  const NOISY = new Set(['tool', 'tool_done', 'assistant_text']);
  function broadcast(msg, filter) {
    const s = JSON.stringify(msg);
    for (const c of conns) {
      if (filter && !filter(c)) continue;
      // a connection that cannot keep up loses only the high-volume live events; everything else still arrives
      if (msg.t === 'event' && NOISY.has(msg.kind) && congested(c)) { net.eventsSkipped++; continue; }
      send(c, s);
    }
  }
  // File traffic to a slow agent: queue per path and let a newer version replace a not-yet-sent older one.
  function drain(c) {
    const open = c.ws.readyState === WebSocket.OPEN;
    while (open && c.fileQ && c.fileQ.size && !congested(c)) {
      const [k, m] = c.fileQ.entries().next().value;
      c.fileQ.delete(k);
      send(c, m);
    }
    if (open && c.stateStale && !congested(c)) { c.stateStale = false; send(c, { t: 'state', ...snapshot() }); }
    if (!open || ((!c.fileQ || !c.fileQ.size) && !c.stateStale)) { clearInterval(c.drainTimer); c.drainTimer = null; }
  }
  function needDrain(c) { if (!c.drainTimer) { c.drainTimer = setInterval(() => drain(c), 20); c.drainTimer.unref(); } }
  function sendFile(c, p, msg) {
    if (c.ws.readyState !== WebSocket.OPEN) return;
    if ((!c.fileQ || c.fileQ.size === 0) && !congested(c)) return send(c, msg);
    if (!c.fileQ) c.fileQ = new Map();
    if (c.fileQ.delete(p)) net.superseded++;
    c.fileQ.set(p, msg);
    if (c.fileQ.size > net.queuedMax) net.queuedMax = c.fileQ.size;
    needDrain(c);
  }

  // ---------- change sets ----------
  // Every write the hub accepts is grouped by "one session, one prompt" (see changesets.js). store.set/del
  // are wrapped here so that no code path can write a file without it landing in a set.
  const gitlog = opts.gitRoot && !env.KOPA_NO_GIT ? createGitLog({ root: opts.gitRoot, branch: opts.gitBranch || env.KOPA_GIT_BRANCH || 'kopa/live', log }) : null;
  // The safety net: after each change set, run one cheap check in the host's project folder and mark the
  // set ✓/✗ (see checks.js). Needs a real project folder; off when there is none or KOPA_NO_CHECK=1.
  const checks = opts.gitRoot && env.KOPA_NO_CHECK !== '1' ? createChecks({ root: opts.gitRoot, log, onResult: onCheckResult }) : null;
  const decisions = []; // shared contract-change decisions, newest first (see decisions.js), capped
  const identities = store.settings.identities && typeof store.settings.identities === 'object' ? store.settings.identities : (store.settings.identities = {});
  const cs = createChangesets({
    dataDir, log, closeDelayMs: opts.changesetCloseMs,
    rootOf: (k) => { const x = sessions.get(k); return x && x.parentKey ? x.parentKey : k; },
    onClose: (meta) => onChangesetClosed(meta),
  });
  {
    const set0 = store.set.bind(store); const del0 = store.del.bind(store);
    store.set = (p, buf, hash, origin) => { const before = store.get(p); const e = set0(p, buf, hash, origin); try { cs.note(p, origin, before, e); } catch (err) { log(t('izmaiņu kopa: ', 'change set: ') + err.message); } return e; };
    store.del = (p, origin) => { const before = store.get(p); const e = del0(p, origin); try { cs.note(p, origin, before, e); } catch (err) { log(t('izmaiņu kopa: ', 'change set: ') + err.message); } return e; };
  }
  const committedV = new Map(); // path -> newest hub version already committed
  const csTitle = (m) => (m.kind === 'undo' ? t(`atcelta kopa #${m.undoOf}`, `undo of change set #${m.undoOf}`) : m.kind === 'manual' ? t('labots ar roku', 'edited by hand') : (m.prompt && !isTagBlock(m.prompt) ? `"${P.short(m.prompt, 90)}"` : t('bez prompta', 'no prompt')));
  function onChangesetClosed(meta) {
    const paths = Object.keys(meta.files);
    emit('changeset', {
      user: meta.user, sessionKey: meta.sessionKey, label: meta.label, seq: meta.seq, files: paths.slice(0, 20), count: paths.length,
      text: `#${meta.seq} ${meta.label || meta.user}: ${paths.length === 1 ? paths[0] : paths.length + t(' faili', ' files')} · ${csTitle(meta)}`,
    });
    trace('changeset', { seq: meta.seq, by: meta.label || meta.user, kind: meta.kind, files: paths.slice(0, 12), n: paths.length, closedBy: meta.closedBy });
    if (checks) checks.runFor(meta); // does the app still work after this change set?
    if (meta.kind === 'session') recordDecisions(meta); // contract changes other sessions must know about
    if (!gitlog || store.settings.git === 'off') return;
    // Each file goes in as it was right after this set's last write to it. Sets of different sessions overlap
    // in time, so a file never goes backwards: if a later version is already committed (someone else's set
    // closed first), this commit leaves that file alone.
    const files = [];
    for (const p of paths) {
      const v1 = meta.files[p].v1 || 0;
      if (v1 <= (committedV.get(p) || 0)) continue;
      let buf = meta.files[p].deleted ? null : cs.lastAfter(meta.seq, p);
      if (buf === undefined) { const f = store.get(p); buf = f && !f.deleted ? f.buf : null; }
      committedV.set(p, v1);
      files.push({ path: p, buf });
    }
    if (!files.length) { trace('commit', { seq: meta.seq, skipped: 'already-contained' }); return; }
    const id = identities[lc(meta.user)] || {};
    const first = meta.kind === 'undo' ? t(`Atcelta kopa #${meta.undoOf}`, `Undo of change set #${meta.undoOf}`) : meta.kind === 'manual' ? `${meta.user}: ${t('labots ar roku', 'edited by hand')}` : (meta.prompt && !isTagBlock(meta.prompt) ? P.short(meta.prompt.replace(/\s+/g, ' ').trim(), 72) : `${meta.label || meta.user}: ${t('izmaiņas', 'changes')}`);
    const message = `${first}\n\n${meta.prompt && meta.prompt.length > 72 && !isTagBlock(meta.prompt) ? meta.prompt.trim() + '\n\n' : ''}${t('Kopa', 'Change set')}: #${meta.seq}\n${t('Sesija', 'Session')}: ${meta.label || '-'}\n${t('Faili', 'Files')}: ${paths.length}\n`;
    gitlog.commit({ files, author: id.name || meta.user, email: id.email || `${String(meta.user).replace(/[^\w.-]+/g, '-')}@kopa.invalid`, message }).then((r) => {
      if (r.commit) { meta.commit = r.commit; cs.update(meta); trace('commit', { seq: meta.seq, commit: r.commit.slice(0, 10), branch: r.branch }); }
      else if (r.error) { log(t(`git commit kopai #${meta.seq} neizdevās: ${r.error}`, `git commit for change set #${meta.seq} failed: ${r.error}`)); trace('commit', { seq: meta.seq, error: P.short(r.error, 200) }); }
      else trace('commit', { seq: meta.seq, skipped: r.skipped });
    });
  }
  // The safety net answered: remember ✓/✗ on the set, tell the panel, and on a fresh break tell the person
  // who made it (once, in plain words) so Claude can offer to undo or fix.
  function onCheckResult(meta, result, info) {
    meta.check = { ok: result.ok, kind: result.kind, at: Date.now() };
    try { cs.update(meta); } catch (_) {}
    emit('check', {
      user: meta.user, sessionKey: meta.sessionKey, label: meta.label, seq: meta.seq,
      ok: result.ok, kind: result.kind, level: result.ok === false ? 'warn' : 'info',
      text: result.ok === false
        ? t(`#${meta.seq} salauza lietotni (${result.label})`, `#${meta.seq} broke the app (${result.label})`)
        : t(`#${meta.seq}: lietotne strādā`, `#${meta.seq}: the app still works`),
    });
    trace('check', { seq: meta.seq, ok: result.ok, kind: result.kind, ms: result.startedMs });
    if (result.ok === false && info.firstBreak && meta.sessionKey) {
      sendInbox({ sessionKey: meta.sessionKey }, 'nogit', checkMessage(result), { kind: 'warn' });
    }
  }
  // Shared decisions: diff this set's files for contract changes, record them, and inject the relevant ones
  // into every OTHER active session that has touched the affected files (so their agent adapts before it
  // writes the old name). The originating session and its own subagents are never told.
  function recordDecisions(meta) {
    const blobs = cs.blobsOf(meta.seq);
    if (!blobs) return;
    const changes = [];
    for (const [p, segs] of blobs) {
      if (!segs || !segs.length) continue;
      const before = segs[0].before; const after = segs[segs.length - 1].after;
      for (const c of contractChanges(p, before, after)) changes.push({ file: p, kind: c.kind, name: c.name, detail: c.detail });
    }
    if (!changes.length) return;
    const dec = {
      id: nextId('dec'), seq: meta.seq, sessionKey: meta.sessionKey, user: meta.user, label: meta.label,
      prompt: meta.prompt && !isTagBlock(meta.prompt) ? P.short(meta.prompt, 120) : null,
      files: [...new Set(changes.map((c) => c.file))], changes, ts: Date.now(),
    };
    decisions.unshift(dec);
    if (decisions.length > 100) decisions.length = 100;
    const summary = changes.slice(0, 4).map((c) => `${c.name} (${c.kind})`).join(', ');
    emit('decision', { user: meta.user, label: meta.label, sessionKey: meta.sessionKey, seq: meta.seq, files: dec.files.slice(0, 8), text: t(`${meta.label || meta.user}: ${summary}`, `${meta.label || meta.user}: ${summary}`) });
    trace('decision', { seq: meta.seq, by: meta.label || meta.user, changes: changes.map((c) => `${c.kind}:${c.name}`).slice(0, 12) });
    // inject into other active sessions that touched any of the affected files
    const rootKey = (k) => { const x = sessions.get(k); return x && x.parentKey ? x.parentKey : k; };
    const origRoot = meta.sessionKey ? rootKey(meta.sessionKey) : null;
    const changed = new Set(dec.files);
    const line = decisionText(dec, t);
    const now = Date.now();
    for (const s of sessions.values()) {
      if (!s || s.agentId) continue; // main sessions only
      if (origRoot && rootKey(s.key) === origRoot) continue; // not the author (or its subagents)
      const active = s.status === 'working' || (now - (s.lastActivityAt || 0) < ACTIVE);
      if (!active) continue;
      const held = [...claims.values()].filter((c) => c.sessionKey === s.key).map((c) => c.path);
      const touched = [...(s.recentFiles || []), ...held, s.currentFile].filter(Boolean);
      if (!touched.some((f) => changed.has(f))) continue;
      sendInbox({ sessionKey: s.key }, 'team', line, { kind: 'decision', quiet: true });
    }
  }

  // Undo one change set: take this session's edits out of every file it touched, keep what others did since.
  let undoing = Promise.resolve();
  function undoChangeset(seq, who) { const job = undoing.then(() => undoRun(seq, who)); undoing = job.catch(() => {}); return job; }
  async function undoRun(seq, who) {
    const meta = cs.get(seq);
    if (!meta) throw new Error(t(`nav tādas izmaiņu kopas: #${seq}`, `no such change set: #${seq}`));
    if (meta.status === 'open') throw new Error(t(`kopa #${meta.seq} vēl top (${meta.label || meta.user} vēl strādā): pagaidi, līdz gājiens beidzas`, `change set #${meta.seq} is still open (${meta.label || meta.user} is still working): wait until the turn ends`));
    if (meta.undone) throw new Error(t(`kopa #${meta.seq} jau ir atcelta`, `change set #${meta.seq} is already undone`));
    if (meta.noUndo) throw new Error(t(`kopa #${meta.seq} ir par lielu, lai to atceltu automātiski`, `change set #${meta.seq} is too large to undo automatically`));
    const blobs = cs.blobsOf(meta.seq);
    if (!blobs) throw new Error(t(`kopas #${meta.seq} saturs vairs nav pieejams`, `the contents of change set #${meta.seq} are no longer available`));
    const origin = { user: who || 'kopa', machine: 'hub', sessionKey: null, label: null, system: 'undo', undoOf: meta.seq };
    const done = []; const kept = [];
    for (const [p, segs] of blobs) {
      const f = store.get(p);
      let cur = f && !f.deleted ? f.buf : null;
      let fail = null;
      for (let i = segs.length - 1; i >= 0 && !fail; i--) {
        const { before, after } = segs[i];
        const same = (x, y) => (x == null && y == null) || (x != null && y != null && x.equals(y));
        if (same(cur, after)) { cur = before; continue; }
        if (cur == null) { fail = t('fails pa to laiku ir izdzēsts', 'the file was deleted since'); break; }
        if (after == null) { fail = t('fails pēc dzēšanas ir izveidots no jauna', 'the file was created again after the delete'); break; }
        if (before == null) { fail = t('failu pēc izveides mainīja kāds cits', 'someone else changed the file after it was created'); break; }
        if (isBinary(cur) || isBinary(after) || isBinary(before)) { fail = t('binārs fails, ko pēc tam mainīja kāds cits', 'binary file that someone else changed since'); break; }
        const r = await diff3Texts(cur.toString('utf8'), after.toString('utf8'), before.toString('utf8'));
        if (!r.clean) { fail = t('tās pašas rindas pēc tam mainīja kāds cits', 'someone else changed the same lines since'); break; }
        cur = Buffer.from(r.text, 'utf8');
      }
      if (fail) { kept.push({ path: p, why: fail }); continue; }
      const now = store.get(p);
      const nowBuf = now && !now.deleted ? now.buf : null;
      if ((cur == null && nowBuf == null) || (cur && nowBuf && cur.equals(nowBuf))) continue; // already as before
      if (cur == null) {
        const e = store.del(p, origin);
        for (const a of agents()) lastPut.delete(lpKey(p, a.machine));
        const msg = JSON.stringify({ t: 'file.deleted', path: p, version: e.version, origin });
        for (const a of agents()) sendFile(a, p, msg);
      } else {
        const hash = P.sha1(cur);
        const e = store.set(p, cur, hash, origin);
        const msg = JSON.stringify({ t: 'file.update', path: p, version: e.version, hash, b64: cur.toString('base64'), origin, merged: false });
        for (const a of agents()) sendFile(a, p, msg);
      }
      await store.durable(p);
      done.push(p);
    }
    if (done.length) {
      meta.undone = true; meta.undoneBy = who || null; meta.undoneAt = Date.now(); if (kept.length) meta.undonePartly = true;
      cs.update(meta);
      cs.end('x:undo:' + meta.seq, 'undo');
    }
    emit('undo', {
      user: who || null, seq: meta.seq, files: done, kept,
      text: t(`${who || 'kāds'} atcēla kopu #${meta.seq} (${meta.label || meta.user}: ${csTitle(meta)})${kept.length ? ` · ${kept.length} faili palika, jo tos pēc tam mainīja` : ''}`, `${who || 'someone'} undid change set #${meta.seq} (${meta.label || meta.user}: ${csTitle(meta)})${kept.length ? ` · ${kept.length} files kept, because they were changed since` : ''}`),
    });
    trace('undo', { seq: meta.seq, by: who || null, done, kept: kept.map((k) => k.path) });
    // the session whose work was taken out hears about it with its next turn (never a wake-up)
    if (done.length && meta.sessionKey && sessions.has(meta.sessionKey) && lc(meta.user) !== lc(who || '')) {
      sendInbox({ sessionKey: meta.sessionKey }, 'kopa', `${who || 'Someone'} undid your change set #${meta.seq} (${meta.prompt && !isTagBlock(meta.prompt) ? `"${P.short(meta.prompt, 90)}"` : 'no prompt'}): ${done.join(', ')}. Re-read these files before you go on working with them.`, { kind: 'info', quiet: true });
    }
    return { ok: true, seq: meta.seq, done, kept, by: meta.label || meta.user, prompt: meta.prompt };
  }

  // Go back to how the project was right AFTER change set `seq`: undo every later undoable set, newest first.
  // Best effort and honest: files others changed since are kept (reported), and a set too large to undo stops us.
  async function restoreTo(seq, who) {
    const target = cs.get(Number(seq));
    if (!target) throw new Error(t(`nav tādas izmaiņu kopas: #${seq}`, `no such change set: #${seq}`));
    const later = cs.list(300).filter((x) => x.seq > Number(seq) && x.kind !== 'undo' && !x.undone && x.status === 'closed').sort((a, b) => b.seq - a.seq);
    const undone = []; const kept = []; let stoppedAt = null;
    for (const x of later) {
      let r;
      try { r = await undoChangeset(x.seq, who); } catch (e) { stoppedAt = { seq: x.seq, error: e.message }; break; }
      if ((r.done || []).length) undone.push(x.seq);
      for (const k of r.kept || []) kept.push({ seq: x.seq, path: k.path, why: k.why });
    }
    return { ok: true, seq: Number(seq), undone, kept, stoppedAt, count: undone.length };
  }

  // A friendly before/after of one set: per file, how many lines came and went (no diff jargon). A cheap
  // multiset line count, enough for "12 lines added, 3 removed".
  function previewOf(seq) {
    const blobs = cs.blobsOf(Number(seq));
    if (!blobs) return null;
    const files = [];
    for (const [p, segs] of blobs) {
      const before = segs[0] ? segs[0].before : null;
      const after = segs[segs.length - 1] ? segs[segs.length - 1].after : null;
      const created = before == null && after != null;
      const deleted = before != null && after == null;
      let added = 0; let removed = 0; let binary = false;
      if ((before && isBinary(before)) || (after && isBinary(after))) binary = true;
      else {
        const bl = before ? before.toString('utf8').split('\n') : [];
        const al = after ? after.toString('utf8').split('\n') : [];
        const count = (arr) => { const m = new Map(); for (const l of arr) m.set(l, (m.get(l) || 0) + 1); return m; };
        const bm = count(bl); const am = count(al);
        for (const [l, n] of am) added += Math.max(0, n - (bm.get(l) || 0));
        for (const [l, n] of bm) removed += Math.max(0, n - (am.get(l) || 0));
      }
      files.push({ path: p, created, deleted, binary, added, removed });
    }
    return files;
  }

  // ---------- decision trace ----------
  // Every coordinator decision (prompt, analysis, verdict, why a conflict was or was not raised, who was told,
  // gates) as one JSON line in <data>/trace.log, plus a ring in memory for /api/trace. This is what
  // `kopa trace` prints: the answer to "why did it (not) ask?".
  const traceRing = [];
  const traceFile = path.join(dataDir, 'trace.log');
  let traceStream = null;
  const traceOff = !!(opts.noTrace || env.KOPA_NO_TRACE);
  function trace(kind, f = {}) {
    const rec = { ts: Date.now(), kind, ...f };
    traceRing.push(rec);
    if (traceRing.length > 2000) traceRing.splice(0, traceRing.length - 2000);
    if (traceOff) return;
    try {
      if (!traceStream) {
        try { if (fs.statSync(traceFile).size > 2 * 1024 * 1024) fs.renameSync(traceFile, traceFile + '.1'); } catch (_) {}
        traceStream = fs.createWriteStream(traceFile, { flags: 'a' });
        traceStream.on('error', () => {});
      }
      traceStream.write(JSON.stringify(rec) + '\n');
    } catch (_) {}
  }

  // ---------- events ----------
  // anonymous counters for telemetry (counts only; see src/agent/telemetry.js)
  let tele = {};
  function teleCount(kind, f) {
    const k = kind === 'lead' ? `lead_${f.decision || '?'}_${f.basis || '?'}` : kind === 'conflict' ? `conflict_${f.mode || '?'}` : kind;
    if (!['prompt', 'changeset', 'undo', 'merge', 'ai_merge', 'merge_lost', 'conflict_ack', 'conflict_cancel', 'message', 'check', 'decision'].includes(kind) && !/^(lead|conflict)_/.test(k)) return;
    tele[k] = (tele[k] || 0) + 1;
  }
  function emit(kind, fields = {}) {
    teleCount(kind, fields);
    const ev = { id: ++eventSeq, ts: Date.now(), kind, level: 'info', user: null, text: '', ...fields };
    events.push(ev);
    if (events.length > 500) events.splice(0, events.length - 500);
    store.metaDirty = true;
    store.scheduleFlush();
    broadcast({ t: 'event', ...ev });
    return ev;
  }

  // ---------- state snapshot (coalesced) ----------
  const expired = (cl, now = Date.now()) => now - cl.lastTouch > LEASE;
  function sessionView(s) {
    return {
      key: s.key, sessionId: s.sessionId, agentId: s.agentId, agentType: s.agentType, parentKey: s.parentKey,
      user: s.user, machine: s.machine, label: s.label, status: s.status, task: s.task, lastPrompt: s.lastPrompt,
      currentTool: s.currentTool, currentFile: s.currentFile, lastText: s.lastText, recentFiles: s.recentFiles.slice(),
      startedAt: s.startedAt, lastActivityAt: s.lastActivityAt,
    };
  }
  function snapshot() {
    const now = Date.now();
    const sess = [...sessions.values()].sort((a, b) => lc(a.user).localeCompare(lc(b.user)) || a.label.localeCompare(b.label)).map(sessionView);
    const cl = [];
    for (const c of claims.values()) {
      if (expired(c, now)) continue;
      const s = sessions.get(c.sessionKey);
      cl.push({ ...c, label: s ? s.label : c.label, task: s ? s.task : c.task });
    }
    const online = [...conns].map((c) => ({ user: c.user, machine: c.machine, role: c.role, since: c.since }));
    return { sessions: sess, claims: cl, online, settings: settingsView(), ai: aiView() };
  }
  // Full snapshots go to everyone: at most one per 30 ms while they are small. With a dozen sessions a
  // snapshot is tens of KB, and 30 of those a second per connection would fill a home uplink, so big
  // ones are spaced out (single events still travel at once as `event` frames).
  let stateTimer = null; let lastStateAt = 0; let lastStateBytes = 0;
  const stateGap = () => (lastStateBytes < 4096 ? 30 : lastStateBytes < 16384 ? 100 : 250);
  function scheduleState() {
    if (stateTimer) return;
    const wait = Math.max(0, lastStateAt + stateGap() - Date.now());
    stateTimer = setTimeout(() => {
      stateTimer = null;
      lastStateAt = Date.now();
      const st = JSON.stringify({ t: 'state', ...snapshot() });
      lastStateBytes = st.length;
      for (const c of conns) {
        if (congested(c)) { c.stateStale = true; net.statesSkipped++; needDrain(c); } else send(c, st);
      }
    }, wait);
  }

  // ---------- sessions ----------
  function allocLabel(user, parentKey, agentType) {
    const all = [...sessions.values()];
    if (parentKey) {
      const parent = sessions.get(parentKey);
      const base = `${parent ? parent.label : user}/${agentType || 'agent'}`;
      let l = base; let i = 2;
      while (all.some((s) => s.label === l)) l = `${base}-${i++}`;
      return { label: l, n: null };
    }
    const used = new Set(all.filter((s) => !s.parentKey && lc(s.user) === lc(user)).map((s) => s.n));
    let n = 1;
    while (used.has(n)) n++;
    return { label: `${user}#${n}`, n };
  }
  function ensureSession(c, key, f = {}) {
    let s = sessions.get(key);
    if (s) {
      if (f.agentType && !s.agentType) s.agentType = f.agentType;
      return s;
    }
    if (!key || typeof key !== 'string') throw new Error('missing sessionKey');
    const sessionId = f.sessionId || key.split(':')[0];
    const agentId = f.agentId || (key.includes(':') ? key.slice(key.indexOf(':') + 1) : null);
    let parentKey = null;
    if (agentId) {
      parentKey = sessionId;
      if (!sessions.has(parentKey)) ensureSession(c, parentKey, { sessionId, cwd: f.cwd });
    }
    const { label, n } = allocLabel(c.user, parentKey, f.agentType);
    const now = Date.now();
    s = {
      key, sessionId, agentId: agentId || null, agentType: f.agentType || null, parentKey,
      user: c.user, machine: c.machine, label, n, status: 'idle', task: null, lastPrompt: null,
      currentTool: null, currentFile: null, lastText: null, recentFiles: [], cwd: f.cwd || null,
      startedAt: now, lastActivityAt: now, promptSeq: 0, ackedAt: 0, promptAt: 0,
      analysing: false, analysingAt: 0, analysingSeq: 0, gateWorthy: false, gateClosed: false,
    };
    sessions.set(key, s);
    emit('session_start', { user: s.user, sessionKey: key, label, text: parentKey ? t(`${label} (apakšaģents) sākās`, `${label} (subagent) started`) : t(`${label} sākās`, `${label} started`) });
    scheduleState();
    return s;
  }
  function addRecent(s, p) {
    if (!p) return;
    const i = s.recentFiles.indexOf(p);
    if (i >= 0) s.recentFiles.splice(i, 1);
    s.recentFiles.unshift(p);
    if (s.recentFiles.length > 10) s.recentFiles.length = 10;
  }
  function releaseClaims(sessionKey, p) {
    let changed = false;
    for (const [k, c] of claims) if (c.sessionKey === sessionKey && (!p || k === p)) { claims.delete(k); changed = true; }
    return changed;
  }
  function endSession(key, why) {
    const s = sessions.get(key);
    if (!s) return;
    const keys = [key, ...[...sessions.values()].filter((x) => x.parentKey === key).map((x) => x.key)];
    if (!s.parentKey) cs.endSession(key);
    for (const k of keys) { sessions.delete(k); releaseClaims(k); }
    for (const [id, cf] of conflicts) if (keys.includes(cf.sessionKey) || keys.includes(cf.withSessionKey)) conflicts.delete(id);
    if (!s.parentKey) emit('session_end', { user: s.user, sessionKey: key, label: s.label, text: `${s.label} ${t('beidzās', 'ended')}${why ? ` (${why})` : ''}` });
    scheduleState();
  }
  function removeMachine(machine) {
    goneTimers.delete(machine);
    if (agents().some((a) => a.machine === machine)) return;
    for (const s of [...sessions.values()]) if (s.machine === machine && !s.parentKey) endSession(s.key, t('atvienojās', 'disconnected'));
    for (const s of [...sessions.values()]) if (s.machine === machine) endSession(s.key, t('atvienojās', 'disconnected'));
  }

  function originOf(c, sessionKey) {
    const s = sessionKey ? sessions.get(sessionKey) : null;
    return { user: c.user, machine: c.machine, sessionKey: sessionKey || null, label: s ? s.label : null, task: s ? s.task : null };
  }
  const whoOf = (o) => (o && (o.label || o.user)) || '?';

  // ---------- inbox / messages ----------
  // Messages and conflict notices for someone whose computer is not connected right now (laptop asleep,
  // agent restarting, the 60 s after a dropped link) wait here and go out when that user's agent is back.
  const INBOX_MAX = 50; const INBOX_TTL = 24 * 60 * 60 * 1000;
  const knownUsers = store.settings.users && typeof store.settings.users === 'object' ? store.settings.users : (store.settings.users = {});
  function queueInbox(user, msg) {
    const u = lc(user).trim();
    if (!u) return 0;
    const now = Date.now();
    const q = (store.inbox[u] || []).filter((x) => now - x.ts < INBOX_TTL);
    q.push(msg);
    store.inbox[u] = q.slice(-INBOX_MAX);
    store.markDirty();
    return 1;
  }
  function flushInbox(c) {
    const u = lc(c.user).trim();
    const q = store.inbox[u];
    if (!q || !q.length) return;
    delete store.inbox[u];
    store.markDirty();
    const now = Date.now();
    for (const x of q) {
      if (now - x.ts >= INBOX_TTL) continue;
      // the session it was meant for may be gone by now: then every session of that user hears it
      const to = x.to && x.to.sessionKey && sessions.has(x.to.sessionKey) ? x.to : { user: c.user };
      const out = { t: 'inbox', id: x.id, to, from: x.from, text: x.text, ts: x.ts, kind: x.kind || 'info', queued: true };
      if (x.quiet) out.quiet = true;
      send(c, out);
    }
  }
  // kind: "message" (a person: say / panel), "conflict" (confirmed ask-mode notice), "latest" (latest-wins
  // notice), "info" (everything else). quiet:true = FYI only: the client delivers it at the session's next
  // hook and never wakes an idle session for it.
  function sendInbox(to, from, text, o = {}) {
    const msg = { t: 'inbox', id: nextId('m'), to, from, text, ts: Date.now(), kind: o.kind || 'info' };
    if (o.quiet) msg.quiet = true;
    if (o.conflictId) msg.conflictId = o.conflictId;
    let targets = [];
    let queued = 0;
    if (to.all) {
      targets = agents();
      const online = new Set(targets.map((c) => lc(c.user)));
      for (const [u, seen] of Object.entries(knownUsers)) if (!online.has(u) && msg.ts - seen < INBOX_TTL) queued += queueInbox(u, { ...msg, to: { user: u } });
    } else if (to.sessionKey) {
      const s = sessions.get(to.sessionKey);
      targets = s ? agents().filter((c) => c.machine === s.machine) : [];
      if (s && !targets.length) queued += queueInbox(s.user, msg);
    } else if (to.user) {
      targets = agents().filter((c) => lc(c.user) === lc(to.user));
      if (!targets.length) queued += queueInbox(to.user, msg);
    }
    const s = JSON.stringify(msg);
    for (const c of targets) send(c, s);
    return { id: msg.id, delivered: targets.length, queued };
  }
  function resolveTo(t) {
    if (t && typeof t === 'object') {
      if (t.all) return { all: true };
      if (t.sessionKey) return { sessionKey: t.sessionKey };
      if (t.label) t = t.label;
      else if (t.user) return { user: t.user };
      else return { all: true };
    }
    const lt = lc(t).trim();
    if (!lt || lt === 'all' || lt === '*' || lt === 'visi' || lt === 'visiem') return { all: true };
    const s = [...sessions.values()].find((x) => lc(x.label) === lt || x.key === t);
    if (s) return { sessionKey: s.key };
    return { user: String(t).trim() };
  }
  function toLabel(to) {
    if (to.all) return 'visiem';
    if (to.sessionKey) { const s = sessions.get(to.sessionKey); return s ? s.label : to.sessionKey; }
    return to.user;
  }
  // meta: {via: "panel" | "cli" | "session", fromLabel}. The event keeps `text` for old clients and adds
  // structured fields so a feed can phrase it itself ("Anna → Janis: …").
  function routeMessage(toRaw, text, from, fromUser, meta = {}) {
    text = String(text || '').slice(0, 4000);
    if (!text.trim()) throw new Error(t('tukša ziņa', 'empty message'));
    const to = resolveTo(toRaw);
    const r = sendInbox(to, from, text, { kind: 'message' });
    const toS = to.sessionKey ? sessions.get(to.sessionKey) : null;
    emit('message', {
      user: fromUser || from, text: `${from} → ${toLabel(to)}: ${P.short(text, 300)}`, to,
      from: fromUser || from, fromLabel: meta.fromLabel || null, via: meta.via || 'cli',
      toUser: to.all ? null : (toS ? toS.user : (to.user || null)), toLabel: toS ? toS.label : null, toAll: !!to.all,
      body: text,
    });
    return { ok: true, ...r, to };
  }

  // ---------- settings ----------
  function setConflictMode(mode, who) {
    const m = normMode(mode);
    if (!m) throw new Error(t(`nederīgs konfliktu režīms: ${mode} (ask | latest | off)`, `invalid conflict mode: ${mode} (auto | ask | latest | off)`));
    const changed = m !== conflictMode;
    conflictMode = m;
    store.settings.conflictMode = m;
    if (changed) {
      store.markDirty();
      // questions that are still open make no sense in the new mode: take them back everywhere
      if (m !== 'ask') for (const cf of [...conflicts.values()]) if (cf.mode === 'ask') cancelConflict(cf, m === 'off' ? t('konfliktu pārbaude izslēgta', 'conflict checks turned off') : t('režīms: jaunākais uzvar', 'mode: newest wins'), { noNote: true });
      emit('settings', { user: who || null, setting: 'conflictMode', value: m, text: `${t('Konfliktu režīms', 'Conflict mode')}: ${CONFLICT_MODES[m]}` });
      trace('mode', { mode: m, by: who || null });
      refreshGates();
      scheduleState();
    }
    return settingsView();
  }

  // ---------- AI prompt analysis / conflicts ----------
  function familyOf(s) { return s.parentKey || s.key; }
  function activeOthers(s) {
    const now = Date.now();
    const fam = familyOf(s);
    const out = [];
    for (const o of sessions.values()) {
      if (o.parentKey || o.key === fam) continue; // main sessions of other families only
      const kids = [...sessions.values()].filter((x) => x.parentKey === o.key);
      const working = o.status === 'working' || kids.some((k) => k.status === 'working');
      const last = Math.max(o.lastActivityAt, ...kids.map((k) => k.lastActivityAt));
      if (!working && now - last > ACTIVE) continue;
      const famKeys = new Set([o.key, ...kids.map((k) => k.key)]);
      const files = new Set([...o.recentFiles, ...kids.flatMap((k) => k.recentFiles)]);
      const held = [...claims.values()].filter((c) => famKeys.has(c.sessionKey) && !expired(c, now)).map((c) => c.path);
      if (!o.lastPrompt && !o.task && !files.size && !held.length) continue;
      out.push({
        key: o.key, label: o.label, user: o.user, task: o.task, lastPrompt: o.lastPrompt,
        recentFiles: [...files].slice(0, 10), claims: held, currentFile: o.currentFile, status: working ? 'working' : 'idle',
        last,
      });
    }
    return out;
  }
  // With many sessions online the coordinator only looks at the ones that can matter: sessions touching
  // the files this prompt names or this session holds, then similar tasks, then the most recently active.
  const MAX_OTHERS = Number(env.KOPA_AI_MAX_OTHERS) || 8;
  function rankOthers(s, prompt, list) {
    if (list.length <= MAX_OTHERS) return list;
    const now = Date.now();
    const mentions = mentionedFiles(prompt);
    const mine = new Set(s.recentFiles);
    for (const c of claims.values()) if (c.sessionKey === s.key && !expired(c, now)) mine.add(c.path);
    const score = (o) => {
      const theirs = [...o.recentFiles, ...o.claims, o.currentFile].filter(Boolean);
      let sc = 0;
      if (mentions.length && theirs.some((f) => { const lf = f.toLowerCase(); return mentions.some((mn) => lf === mn || lf.endsWith('/' + mn) || lf.split('/').pop() === mn); })) sc += 100;
      if (theirs.some((f) => mine.has(f))) sc += 60;
      sc += 40 * jaccard(prompt, o.lastPrompt || o.task || '');
      if (o.status === 'working') sc += 15;
      sc += 10 * Math.max(0, 1 - (now - o.last) / ACTIVE);
      return sc;
    };
    return list.map((o) => ({ o, sc: score(o) })).sort((a, b) => b.sc - a.sc).slice(0, MAX_OTHERS).map((x) => x.o);
  }
  const PAIR_COOLDOWN = 10 * 60 * 1000;
  const pairKeyOf = (a, b) => (a < b ? `${a}|${b}` : `${b}|${a}`);
  function filesOf(x) {
    const out = new Set(x.recentFiles || []);
    if (x.currentFile) out.add(x.currentFile);
    const now = Date.now();
    for (const c of claims.values()) if (c.sessionKey === x.key && !expired(c, now)) out.add(c.path);
    return [...out];
  }
  // Does this prompt name a file that was not part of the settled overlap and that the other session is on?
  function namesNewSharedFile(prompt, other, prev) {
    const theirs = filesOf(other).map(lc);
    for (const mn of mentionedFiles(prompt)) {
      const hit = theirs.find((f) => f === mn || f.endsWith('/' + mn) || (!mn.includes('/') && f.split('/').pop() === mn));
      if (!hit) continue;
      const known = [...prev.files].some((f) => f === mn || f === hit || f.endsWith('/' + mn) || f.split('/').pop() === mn.split('/').pop());
      if (!known) return true;
    }
    return false;
  }
  function raiseConflict(s, prompt, conf, extra) {
    const o = sessions.get(conf.withKey);
    const skip = (why) => { trace('skip', { session: s.label, with: o && o.label, why, provisional: !!(extra && extra.provisional) || undefined }); return null; };
    if (!o || familyOf(o) === familyOf(s)) return skip('same-family');
    // The other session has given a NEWER instruction since this prompt was sent (its analysis is still
    // running or queued): this prompt is the older one, so it must not be announced as the winner or
    // asked about. The other session's own analysis raises the conflict the right way round.
    if ((o.promptAt || 0) > (s.promptAt || 0)) return skip('other-is-newer');
    const now = Date.now();
    const mode = (extra && extra.mode) || (conflictMode === 'latest' ? 'latest' : 'ask');
    const pk = pairKeyOf(s.key, o.key);
    const prev = pairCooldown.get(pk);
    const fresh = prev && now - prev.ts < PAIR_COOLDOWN ? prev : null;
    if (fresh) {
      // While a question about this pair is open: never a second one.
      if (fresh.open && conflicts.has(fresh.conflictId)) return skip('question-open');
      // What this session has already been told (asked, or told who won) about the other one's work. It is
      // only silent while the other session's instruction is the one it was told about: a NEW instruction
      // from the other side is a new clash. (Before, a settled pair stayed silent for 10 minutes whatever
      // either side asked for next.)
      const knownAt = (fresh.known && fresh.known[s.key]) || 0;
      const otherMoved = (o.promptAt || 0) > knownAt;
      if (knownAt && !otherMoved && !namesNewSharedFile(prompt, o, fresh)) return skip('already-known');
      if (!knownAt && fresh.by === s.key && (fresh.prompt === prompt || jaccard(fresh.prompt, prompt) >= 0.5)) return skip('repeat');
    }
    const known = { ...((fresh && fresh.known) || {}) };
    known[s.key] = now; // s is asked about (or told it beats) o's current instruction
    if (mode === 'latest') known[o.key] = now; // o is told about s's instruction (a real notice, not an FYI)
    pairCooldown.set(pk, {
      ts: now, prompt, by: s.key, open: mode === 'ask', settled: mode === 'latest', known,
      files: new Set([...mentionedFiles(prompt), ...mentionedFiles(o.lastPrompt || ''), ...filesOf(s), ...filesOf(o)].map(lc)),
    });
    if (pairCooldown.size > 2000) for (const [k, v] of pairCooldown) if (now - v.ts > PAIR_COOLDOWN) pairCooldown.delete(k);
    const cf = {
      id: nextId('c'), mode, sessionKey: s.key, label: s.label, user: s.user,
      withSessionKey: o.key, withUser: o.user, withLabel: o.label, withTask: o.task || P.short(o.lastPrompt || '', 80) || '—',
      prompt: P.short(prompt, 300), reason: conf.reason || 'Overlaps with the other session\'s work.',
      suggestion: conf.suggestion || 'Agree on who does it.', ts: now,
    };
    if (extra && extra.provisional) cf.provisional = true; // raised by the instant heuristic; the AI may still cancel it
    if (extra && extra.lead) { cf.lead = true; cf.leadReason = extra.lead.reason || ''; cf.leadBasis = extra.lead.basis || 'newest'; }
    if (extra && extra.proposeRule) cf.proposeRule = true;
    if (mode === 'ask') conflicts.set(cf.id, cf); // only "ask" conflicts wait for an answer
    pairCooldown.get(pk).conflictId = cf.id;
    const msg = JSON.stringify({ t: 'conflict', ...cf });
    for (const c of agents()) if (c.machine === s.machine) send(c, msg);
    cf.notified = false; // has the OTHER (older) session been told about this conflict?
    // A provisional conflict (instant heuristic, AI still thinking) only holds the newer session back.
    // The older session hears nothing until it is confirmed: no "flagged" + "withdrawn" pairs for it.
    if (!cf.provisional) notifyOlder(cf);
    const ev = {
      level: 'warn', mode, user: s.user, sessionKey: s.key, label: s.label, conflictId: cf.id,
      withSessionKey: o.key, withLabel: o.label, withUser: o.user,
      text: mode === 'latest' ? `${s.label} ${t('uzvar', 'wins')}: ${cf.reason}` : `${s.label} ↔ ${o.label}: ${cf.reason}`,
    };
    if (cf.provisional) ev.provisional = true;
    emit('conflict', ev);
    trace('raise', { id: cf.id, mode, session: s.label, with: o.label, provisional: cf.provisional || undefined, reason: P.short(cf.reason, 160) });
    return cf;
  }
  // The notice the older session gets about a (confirmed) conflict. Ask-mode notices are coalesced: at most
  // one per pair of sessions per minute; a notice identical to the last one that session got is dropped.
  const NOTICE_GAP = Number(env.KOPA_NOTICE_GAP_MS) || 60 * 1000;
  const lastPairNotice = new Map(); // pairKey -> ts of the last ask-mode notice
  const lastNoticeText = new Map(); // sessionKey -> text of the last conflict notice it got
  function notifyOlder(cf) {
    if (cf.notified) return false;
    const now = Date.now();
    const pk = pairKeyOf(cf.sessionKey, cf.withSessionKey);
    const latest = cf.mode === 'latest';
    const text = latest && cf.lead
      ? `⚠ The team lead decided: the task of ${cf.label} (${cf.user}) "${P.short(cf.prompt, 200)}" replaces your work on this part. Reason: ${cf.leadReason}. Do not change this part any more and do not revert anything, their session rewrites it completely. Tell the user in one short sentence, in the user's language, what happened.`
      : latest
      ? `⚠ ${cf.label} (${cf.user}) gave a newer instruction: "${P.short(cf.prompt, 200)}". It replaces your work on this part (${cf.reason}). Newest wins: do not change this part any more and do not revert anything, their session rewrites it completely. Tell the user in one short sentence, in the user's language, what happened.`
      : `${cf.label} (${cf.user}) wanted: "${P.short(cf.prompt, 200)}". This overlaps your work (${cf.reason}). They are being asked to confirm.`;
    if (lastNoticeText.get(cf.withSessionKey) === text) return false;
    if (!latest && now - (lastPairNotice.get(pk) || 0) < NOTICE_GAP) return false;
    if (!latest) lastPairNotice.set(pk, now);
    lastNoticeText.set(cf.withSessionKey, text);
    if (lastPairNotice.size > 2000) for (const [k, v] of lastPairNotice) if (now - v > NOTICE_GAP) lastPairNotice.delete(k);
    if (lastNoticeText.size > 2000) lastNoticeText.clear();
    // "latest wins": the losing session must hear it now (it is stopped before its next write, or woken).
    // "ask": only an FYI while the other person decides, so it never wakes an idle session.
    sendInbox({ sessionKey: cf.withSessionKey }, cf.label, text, { kind: latest ? 'latest' : 'conflict', quiet: !latest, conflictId: cf.id });
    trace('notify', { id: cf.id, to: cf.withLabel, as: latest ? 'latest' : 'conflict', quiet: !latest });
    cf.notified = true;
    return true;
  }
  // The AI looked at a heuristic ("provisional") conflict and found no real overlap: take it back,
  // unless the user has already answered it.
  function cancelConflict(cf, why, o = {}) {
    if (!conflicts.has(cf.id)) return false;
    conflicts.delete(cf.id);
    pairCooldown.delete(pairKeyOf(cf.sessionKey, cf.withSessionKey));
    broadcast({ t: 'conflict.cancel', conflictId: cf.id, sessionKey: cf.sessionKey, withSessionKey: cf.withSessionKey, reason: why });
    trace('cancel', { id: cf.id, session: cf.label, with: cf.withLabel, why });
    emit('conflict_cancel', {
      user: cf.user, sessionKey: cf.sessionKey, label: cf.label, conflictId: cf.id,
      withSessionKey: cf.withSessionKey, withLabel: cf.withLabel,
      text: `${cf.label} ↔ ${cf.withLabel}: ${t('brīdinājums atsaukts', 'warning withdrawn')} (${why})`,
    });
    // the older session only hears a withdrawal if it was told about the conflict in the first place,
    // and as a quiet FYI: nothing for it to do, so an idle session is not woken for it
    if (!o.noNote && cf.notified) {
      lastNoticeText.delete(cf.withSessionKey);
      sendInbox({ sessionKey: cf.withSessionKey }, 'kopa', `The earlier warning about ${cf.label} is withdrawn: the tasks do not overlap.`, { kind: 'info', quiet: true });
    }
    return true;
  }
  // ---------- write gate ----------
  // The verdict of a slow coordinator (`claude -p` takes 5-8 s) used to arrive after both sessions had
  // already edited the file. Now a session's first WRITE of a turn waits (in its PreToolUse hook) while
  //   (a) its own prompt is still being analysed and could be about another session's work, or
  //   (b) another session's NEWER prompt that could be about the same thing is still being analysed
  //       (that verdict may say "the other one wins, do not touch it").
  // Reads are never held, unrelated prompts are never held, and a gate never stays shut longer than GATE_MAX.
  const GATE_MAX = Number(env.KOPA_GATE_MAX_MS) || 12000;
  function relatedTo(prompt, x) { // x: a session, or an activeOthers() view of one
    if (maybeRelated(prompt, x.lastPrompt) || maybeRelated(prompt, x.task)) return true;
    const files = mentionedFiles(prompt);
    if (!files.length) return false;
    const theirs = [...(x.recentFiles || []), ...(x.claims || []), x.currentFile].filter(Boolean);
    return files.some((m) => theirs.some((f) => fileMatches(m, f)));
  }
  function gateWhy(s) {
    if (conflictMode === 'off') return null;
    const now = Date.now();
    if (s.analysing && s.gateWorthy && now - s.analysingAt < GATE_MAX) return 'own';
    for (const o of sessions.values()) {
      if (o.parentKey || o.key === s.key || !o.analysing || now - o.analysingAt >= GATE_MAX) continue;
      if ((o.promptAt || 0) <= (s.promptAt || 0) || o.isQuestion) continue;
      if (relatedTo(o.lastPrompt, s)) return 'newer:' + o.label;
    }
    return null;
  }
  // `ackFor`: the session that just prompted always gets its gate state, changed or not (its agent waits for it).
  function refreshGates(ackFor) {
    for (const s of sessions.values()) {
      if (s.parentKey) continue;
      const why = gateWhy(s);
      const closed = !!why;
      if (closed === !!s.gateClosed && s !== ackFor) continue;
      const changed = closed !== !!s.gateClosed;
      s.gateClosed = closed;
      const msg = JSON.stringify({ t: 'gate', sessionKey: s.key, closed, why: why || undefined, maxMs: GATE_MAX });
      for (const c of agents()) if (c.machine === s.machine) send(c, msg);
      if (changed) trace('gate', { session: s.label, closed, why: why || undefined });
    }
  }
  // "kāda krāsa tagad?" asks, it does not instruct: it never holds a write and never counts as this session's
  // newest instruction (in a real session a question made the other person get asked about old work again).
  // If the coordinator finds that such a prompt is a task after all, it is treated as one from then on.
  const QUESTION_RE = /^\s*(kas|kur|kad|kā|kāds|kāda|kādu|kādi|kads|kada|kadu|kāpēc|kapec|cik|vai|kurš|kurs|what|which|why|how|where|when|who)\s/i;
  const isQuestion = (prompt) => /\?\s*$/.test(String(prompt).trim()) || QUESTION_RE.test(prompt);
  async function analyze(s, prompt, mySeq, prevLast, meta = {}) {
    // "Newer" means the later PROMPT, not the analysis that happens to finish later. A session whose
    // current instruction arrived after this one is left out here: its own analysis sees this session as
    // the older one and raises the conflict the right way round. (Without this, a slow analysis of the
    // older prompt told the newer session that it had lost.)
    const myAt = meta.at || s.promptAt || Date.now();
    const olderOnly = (list) => list.filter((o) => {
      const os = sessions.get(o.key);
      const at = (os && os.promptAt) || 0;
      return at < myAt || (at === myAt && String(o.key) < String(s.key));
    });
    const input = { prompt, session: { key: s.key, label: s.label, user: s.user, task: s.task }, others: rankOthers(s, prompt, olderOnly(activeOthers(s))) };
    if (conflictMode === 'auto') { const g = projectGoals(); input.lead = { goals: g ? g.text : null }; }
    // Until the verdict is in, this session's first write waits (see refreshGates), but only when some
    // other session could be about the same thing: unrelated work is never held.
    s.analysing = true; s.analysingAt = Date.now(); s.analysingSeq = mySeq;
    const question = !!meta.question;
    s.gateWorthy = conflictMode !== 'off' && !question && input.others.some((o) => relatedTo(prompt, o));
    s.isQuestion = question;
    const t0 = Date.now();
    trace('analysis', { session: s.label, seq: mySeq, others: input.others.map((o) => o.label), gate: s.gateWorthy, ai: ai.mode });
    refreshGates(s);
    const gateTimer = setTimeout(() => refreshGates(), GATE_MAX + 50);
    if (gateTimer.unref) gateTimer.unref();
    try { await analyzeInner(s, prompt, mySeq, prevLast, input, t0, meta); }
    finally {
      clearTimeout(gateTimer);
      if (s.analysingSeq === mySeq) s.analysing = false;
      refreshGates();
    }
  }
  async function analyzeInner(s, prompt, mySeq, prevLast, input, t0, meta) {
    // Slow AI (`claude -p` takes seconds): don't let the session run into the other one's work meanwhile.
    // The instant heuristic raises a provisional conflict now; the AI answer confirms or cancels it.
    // Only in "ask" mode: a wrong "latest wins" notice would tell the other session to stop for nothing.
    let provisional = null;
    if (conflictMode === 'ask' && ai.slow()) {
      const h = ai.heuristic(input);
      if (h.conflict) provisional = raiseConflict(s, prompt, h.conflict, { provisional: true });
    }
    let res;
    try { res = await ai.analyzePrompt(input); }
    catch (e) { log(t('analīzes kļūda: ', 'analysis error: ') + e.message); res = null; }
    const cur = sessions.get(s.key);
    const withS = res && res.conflict && sessions.get(res.conflict.withKey);
    trace('verdict', {
      session: s.label, seq: mySeq, ms: Date.now() - t0, source: res ? res.source : 'error', task: res ? res.task : undefined,
      conflictWith: withS ? withS.label : (res && res.conflict ? '?' : null), stale: !cur || cur.promptSeq !== mySeq || undefined,
    });
    const confirm = () => { // the heuristic's conflict stands: only now does the older session hear of it
      if (!provisional || !conflicts.has(provisional.id)) return;
      provisional.provisional = false;
      notifyOlder(provisional);
    };
    if (!cur || cur.promptSeq !== mySeq || !res) {
      // no usable answer for this prompt (session gone, a newer prompt, AI failure): the heuristic was final
      if (cur && cur.promptSeq === mySeq) confirm();
      return;
    }
    if (res.task && res.task !== cur.task) { cur.task = res.task; scheduleState(); }
    // which prompt counts as this session's newest INSTRUCTION
    if (meta.question && (res.conflict || (res.source === 'ai' && res.task))) {
      cur.promptAt = meta.at; cur.lastPrompt = P.short(prompt, 2000); cur.isQuestion = false; // a task after all
    } else if (!meta.question && res.source === 'ai' && res.task === null && cur.promptAt === meta.at) {
      cur.promptAt = meta.prevAt || 0; // not a task: the previous instruction is still the current one
    }
    if (res.source === 'ai' && res.task === null) {
      // the AI says this was not a task (greeting, question, message): it must not pose as this session's work
      if (cur.lastPrompt === P.short(prompt, 2000)) { cur.lastPrompt = prevLast || null; scheduleState(); }
    }
    if (provisional) {
      const same = res.conflict && res.conflict.withKey === provisional.withSessionKey;
      // confirmed by the AI, or the AI did not answer and the heuristic is the final word
      if (same || res.source !== 'ai') { confirm(); return; }
      cancelConflict(provisional, t('AI: darbi nepārklājas', 'AI: the tasks do not overlap'));
    }
    if (res.conflict && conflictMode === 'auto') return leadDecide(cur, prompt, res.conflict);
    if (res.conflict && conflictMode !== 'off') raiseConflict(cur, prompt, res.conflict);
  }
  // ---------- team lead ----------
  // In "auto" mode the coordinator does not just spot a clash, it settles it (by the project goals, or the
  // newest instruction) and tells both sessions why. A person is asked only for destructive or genuinely
  // open product choices.
  const GOAL_FILES = ['NOGIT.md', 'nogit.md', 'KOPA.md', 'kopa.md', '.nogit/goals.md'];
  function projectGoals() {
    for (const p of GOAL_FILES) { const f = store.get(p); if (f && !f.deleted && f.buf && f.buf.length) return { path: p, text: f.buf.toString('utf8').slice(0, 6000) }; }
    return null;
  }
  function emitLead(s, o, r, winner, loser) {
    const decision = r.decision === 'both' ? 'both' : r.decision === 'ask' ? 'ask' : 'winner';
    const text = decision === 'both' ? t(`Komandas vadītājs: ${s.label} un ${o.label} var strādāt abi. ${r.reason}`, `Team lead: ${s.label} and ${o.label} can both go ahead. ${r.reason}`)
      : decision === 'ask' ? t(`Komandas vadītājs jautā ${s.label}: ${r.reason}`, `Team lead asks ${s.label}: ${r.reason}`)
        : t(`Komandas vadītājs: uzvar ${winner.label}. ${r.reason}`, `Team lead: ${winner.label} wins. ${r.reason}`);
    emit('lead', {
      level: decision === 'winner' ? 'warn' : 'info', user: s.user, sessionKey: s.key, label: s.label,
      winnerLabel: winner ? winner.label : null, loserLabel: loser ? loser.label : null, winnerUser: winner ? winner.user : null, loserUser: loser ? loser.user : null,
      reason: r.reason, decision, basis: r.basis, text,
    });
    trace('lead', { session: s.label, with: o.label, decision: r.decision, basis: r.basis, reason: P.short(r.reason, 160) });
  }
  function leadDecide(s, prompt, conf) {
    const o = sessions.get(conf.withKey);
    if (!o || familyOf(o) === familyOf(s)) return;
    if ((o.promptAt || 0) > (s.promptAt || 0)) { trace('skip', { session: s.label, with: o.label, why: 'other-is-newer' }); return; }
    const r = conf.resolution || { decision: 'new', basis: 'newest', reason: 'No goal settles it, so the newest instruction stays.' };
    if (!r.reason) r.reason = r.decision === 'new' ? 'The newest instruction stays.' : r.decision === 'old' ? 'The earlier work stays.' : '';
    // the same pair settled on these same two instructions already: say nothing again
    const pk = pairKeyOf(s.key, o.key);
    const prev = pairCooldown.get(pk);
    if (prev && prev.leadAt && prev.known && (prev.known[s.key] || 0) >= (o.promptAt || 0) && (prev.known[o.key] || 0) >= (s.promptAt || 0)) { trace('skip', { session: s.label, with: o.label, why: 'already-known' }); return; }
    if (r.decision === 'ask') {
      const cf = raiseConflict(s, prompt, { ...conf, reason: r.reason || conf.reason }, { mode: 'ask', lead: r });
      if (cf) emitLead(s, o, r, null, null);
      return;
    }
    // No rule in NOGIT.md settles this clash (the AI fell back to "newest"): don't decide silently. Ask the
    // human with a menu, and offer to save a rule so nogit settles this kind of clash itself next time.
    if (!projectGoals() && (r.basis === 'newest' || !r.basis)) {
      const cf = raiseConflict(s, prompt, { ...conf, reason: r.reason || conf.reason }, { mode: 'ask', lead: r, proposeRule: true });
      if (cf) emitLead(s, o, { ...r, decision: 'ask' }, null, null);
      return;
    }
    if (r.decision === 'new') {
      const cf = raiseConflict(s, prompt, conf, { mode: 'latest', lead: r });
      if (cf) emitLead(s, o, r, s, o);
      return;
    }
    const now = Date.now();
    pairCooldown.set(pk, { ts: now, prompt, by: s.key, open: false, settled: true, leadAt: now, known: { [s.key]: now, [o.key]: now }, files: new Set() });
    if (r.decision === 'both') {
      sendInbox({ sessionKey: s.key }, 'team lead', `${o.label} (${o.user}) is working on: ${o.task || P.short(o.lastPrompt || '', 120)}. This does not contradict your task (${r.reason}). Do your part and leave theirs alone.`, { kind: 'info', quiet: true });
      sendInbox({ sessionKey: o.key }, 'team lead', `${s.label} (${s.user}) now: "${P.short(prompt, 160)}". This does not contradict your work (${r.reason}). Go on and leave their part alone.`, { kind: 'info', quiet: true });
      emitLead(s, o, r, null, null);
      return;
    }
    // "old": the earlier work stays; the NEW prompt is stopped before it writes that part
    sendInbox({ sessionKey: s.key }, 'team lead', `The team lead decided: the work of ${o.label} (${o.user}) stays ("${P.short(o.task || o.lastPrompt || '', 120)}"). Reason: ${r.reason}`, { kind: 'latest' });
    sendInbox({ sessionKey: o.key }, 'team lead', `${s.label} (${s.user}) wanted: "${P.short(prompt, 160)}", but the team lead decided that your work stays (${r.reason}). Go on.`, { kind: 'info', quiet: true });
    emitLead(s, o, r, o, s);
  }
  // Only a prompt that asks to change the project is analysed. Slash commands, one-word replies and
  // greetings, and prompts the client marks (kopa's own commands, wake-up turns) are never a task:
  // no conflict, no AI call, and the session's task and last prompt stay as they were.
  // Text the harness injects as a "prompt" (wake-up turns arrive as <task-notification>…, reminders as
  // <system-reminder>…): any prompt that opens with a <tag> block was not typed by the person.
  const isTagBlock = (t) => /^<\/?[a-zA-Z][\w:-]*(\s[^>]*)?>/.test(String(t || '').trim());
  function analyzable(prompt, m) {
    if (m && m.noAnalyze) return false;
    const t = String(prompt || '').trim();
    if (!t || t.startsWith('/') || isTagBlock(t)) return false;
    if (t.length < 12) return false;
    if (t.split(/\s+/).filter(Boolean).length < 3) return false;
    return true;
  }

  // ---------- files ----------
  function enqueue(p, fn) {
    const prev = pathQueues.get(p) || Promise.resolve();
    const next = prev.then(fn, fn).catch((e) => log(t(`faila ${p} kļūda: `, `file ${p} error: `) + (e && e.message)));
    pathQueues.set(p, next);
    next.then(() => { if (pathQueues.get(p) === next) pathQueues.delete(p); });
    return next;
  }
  function validPath(p) {
    if (typeof p !== 'string' || !p || p.length > 1024 || p.includes('\\')) return false;
    try { P.fromRel(dataDir, p); return true; } catch (_) { return false; }
  }
  // file_sync events: one per path per 2 s, and at most 10 per second per author. A burst (rename of a
  // folder, checkout, formatter) becomes ONE summary event with a count instead of hundreds.
  const syncBurst = new Map(); // who -> {n, windowAt, extra, origin, timer}
  function syncEvent(p, origin, verb) {
    const now = Date.now();
    if (now - (syncEventAt.get(p) || 0) < 2000) return;
    syncEventAt.set(p, now);
    if (syncEventAt.size > 5000) for (const [k, t] of syncEventAt) if (now - t > 2000) syncEventAt.delete(k);
    const who = whoOf(origin);
    let b = syncBurst.get(who);
    if (!b || now - b.windowAt > 1000) {
      if (b && b.timer) { clearTimeout(b.timer); flushBurst(who); }
      b = { n: 0, windowAt: now, extra: 0, origin, timer: null };
      syncBurst.set(who, b);
    }
    if (++b.n <= 10) {
      emit('file_sync', { user: origin.user, sessionKey: origin.sessionKey, label: origin.label, path: p, text: `${who} ${verb || '→'} ${p}` });
      return;
    }
    b.extra++;
    b.windowAt = now; // the burst continues
    if (!b.timer) { b.timer = setTimeout(() => flushBurst(who), 1000); b.timer.unref(); }
  }
  // once a second while the burst lasts: one summary event for the files that got no event of their own
  function flushBurst(who) {
    const b = syncBurst.get(who);
    if (!b) return;
    if (b.timer) { clearTimeout(b.timer); b.timer = null; }
    if (b.extra) emit('file_sync', { user: b.origin.user, sessionKey: b.origin.sessionKey, label: b.origin.label, count: b.extra, text: t(`${who} → vēl ${b.extra} faili`, `${who} → ${b.extra} more files`) });
    b.extra = 0;
    if (Date.now() - b.windowAt < 1000 && !closing) { b.timer = setTimeout(() => flushBurst(who), 1000); b.timer.unref(); } else syncBurst.delete(who);
  }
  async function acceptPlain(c, m, p, buf, hash, origin, b64) {
    const e = store.set(p, buf, hash, origin);
    const upd = JSON.stringify({ t: 'file.update', path: p, version: e.version, hash, b64: b64 || buf.toString('base64'), origin, merged: false });
    for (const a of agents()) if (a.machine !== c.machine) sendFile(a, p, upd);
    syncEvent(p, origin);
    if (origin.sessionKey && sessions.has(origin.sessionKey)) addRecent(sessions.get(origin.sessionKey), p);
    await store.durable(p); // "acked" always means "survives a hub crash"
    send(c, { t: 'file.ack', path: p, version: e.version, hash, reqId: m.reqId });
    return e;
  }
  // Merged content differs from what the originator sent: everyone (incl. originator) gets file.update.
  // For the originator's machine the message carries reqId + yourHash (= hash of the content it sent).
  async function acceptMerged(c, m, p, text, incomingHash, origin, kind, theirsOrigin) {
    const buf = Buffer.from(text, 'utf8');
    const hash = P.sha1(buf);
    if (hash === incomingHash) return acceptPlain(c, m, p, buf, hash, origin, m.b64);
    const cur = store.get(p);
    if (cur && !cur.deleted && cur.hash === hash) {
      // incoming content is already contained in the current version (echo of an earlier merge)
      send(c, { t: 'file.ack', path: p, version: cur.version, hash: incomingHash, reqId: m.reqId, contained: true });
      send(c, { t: 'file.update', path: p, version: cur.version, hash, b64: cur.buf.toString('base64'), origin: cur.origin || origin, merged: true, reqId: m.reqId, yourHash: incomingHash });
      return;
    }
    const e = store.set(p, buf, hash, origin);
    const b64 = buf.toString('base64');
    const plain = JSON.stringify({ t: 'file.update', path: p, version: e.version, hash, b64, origin, merged: true });
    for (const a of agents()) if (a.machine !== c.machine) sendFile(a, p, plain);
    await store.durable(p);
    // the originator's copy doubles as its ack: sent after the write is durable, never superseded in a queue
    for (const a of agents()) if (a.machine === c.machine) send(a, { t: 'file.update', path: p, version: e.version, hash, b64, origin, merged: true, reqId: m.reqId, yourHash: incomingHash });
    const other = whoOf(theirsOrigin);
    emit(kind, {
      user: origin.user, sessionKey: origin.sessionKey, label: origin.label, path: p,
      text: kind === 'ai_merge' ? t(`AI apvienoja ${p}: ${whoOf(origin)} + ${other}`, `AI merged ${p}: ${whoOf(origin)} + ${other}`) : t(`Automātiski apvienots ${p}: ${whoOf(origin)} + ${other}`, `Merged automatically ${p}: ${whoOf(origin)} + ${other}`),
    });
  }
  // What each computer last sent for a file, and which hub version that became. A save that arrives
  // before the sender has seen the result of its previous one is a later state of THAT text, whatever
  // base version it names.
  const lastPut = new Map(); // path + '\0' + machine -> {hash, buf, version, ts}
  const LAST_PUT_TTL = 2 * 60 * 1000;
  const lpKey = (p, machine) => p + '\0' + machine;
  function notePut(p, machine, buf, hash, version) {
    lastPut.set(lpKey(p, machine), { hash, buf, version, ts: Date.now() });
    if (lastPut.size > 4000) { const now = Date.now(); for (const [k, v] of lastPut) if (now - v.ts > LAST_PUT_TTL) lastPut.delete(k); }
  }
  // AI merges never hold a file's queue: while the model works, other people's clean saves go through,
  // and further conflicting saves wait in `pending` to be settled in one follow-up pass.
  const aiMerges = new Map(); // path -> {machine, pending: [{c, m}]}
  const aiInflight = new Set();
  const MERGE_BASE = env.KOPA_MERGE_BASE === 'history' ? 'history' : 'lastput';

  async function mergeLost(c, m, p, buf, hash, origin, curBuf, theirsOrigin) {
    // incoming (newest) wins, the overwritten version is kept on the hub
    mergeStats.lost++;
    const saved = await store.saveConflict(p, curBuf);
    const e = await acceptPlain(c, m, p, buf, hash, origin, m.b64);
    notePut(p, c.machine, buf, hash, e.version);
    emit('merge_lost', {
      level: 'warn', user: origin.user, sessionKey: origin.sessionKey, label: origin.label, path: p,
      text: t(`${p}: izmaiņas neizdevās apvienot. Palika ${whoOf(origin)} versija, ${whoOf(theirsOrigin)} versija saglabāta hub mapē ${saved}`, `${p}: the changes could not be merged. The version of ${whoOf(origin)} stays, the version of ${whoOf(theirsOrigin)} is saved in the hub folder ${saved}`),
    });
    const note = `kopa: in ${p} the changes of ${whoOf(origin)} and ${whoOf(theirsOrigin)} could not be merged automatically. The version of ${whoOf(origin)} stays; the other one is saved in the hub data: ${saved}. Check the file.`;
    const keys = new Set([origin.sessionKey, theirsOrigin && theirsOrigin.sessionKey].filter(Boolean));
    for (const k of keys) sendInbox({ sessionKey: k }, 'kopa', note, { kind: 'info' });
  }

  async function doPut(c, m, o = {}) {
    const p = m.path;
    const buf = Buffer.from(typeof m.b64 === 'string' ? m.b64 : '', 'base64');
    if (buf.length > P.MAX_FILE_BYTES) return send(c, { t: 'error', message: t(`fails par lielu sinhronizācijai: ${p}`, `file too large to sync: ${p}`), reqId: m.reqId, path: p });
    const hash = P.sha1(buf);
    const origin = originOf(c, m.origin && m.origin.sessionKey);
    const st = aiMerges.get(p);
    // later saves from the computer whose text is being merged right now: newer states of that text
    if (st && st.machine === c.machine) { st.pending.push({ c, m }); return; }
    const cur = store.get(p);
    const plain = async () => { const e = await acceptPlain(c, m, p, buf, hash, origin, m.b64); notePut(p, c.machine, buf, hash, e.version); return e; };
    if (!cur || cur.deleted) return plain();
    if (cur.hash === hash) return send(c, { t: 'file.ack', path: p, version: cur.version, hash, reqId: m.reqId });
    if (m.baseVersion === cur.version) return plain();

    // stale base: the file changed on the hub since the version the sender names
    const curBuf = cur.buf;
    const theirsOrigin = cur.origin;
    let baseBuf = m.baseVersion != null ? store.historyBuf(p, m.baseVersion) : null;
    const lp = lastPut.get(lpKey(p, c.machine));
    const mine = lp && Date.now() - lp.ts < LAST_PUT_TTL && (m.baseVersion == null || m.baseVersion < lp.version) ? lp : null;
    if (mine) {
      // the hub still holds exactly what this computer sent last time: this is simply its next save
      if (mine.hash === cur.hash) return plain();
      if (MERGE_BASE === 'lastput') baseBuf = mine.buf;
    }
    const isText = P.isProbablyText(buf) && P.isProbablyText(curBuf) && (!baseBuf || P.isProbablyText(baseBuf));
    if (!isText) return plain(); // binary: last writer wins
    const ours = buf.toString('utf8');
    const theirs = curBuf.toString('utf8');
    const base = baseBuf ? baseBuf.toString('utf8') : '';
    const tMerge = Date.now();
    const r = await diff3Texts(ours, base, theirs, { union: !!baseBuf });
    if (r.clean) {
      mergeStats.clean++; mergeStats.lastMs = Date.now() - tMerge;
      if (r.secondPass) mergeStats.secondPass = (mergeStats.secondPass || 0) + 1;
      await acceptMerged(c, m, p, r.text, hash, origin, 'merge', theirsOrigin);
      notePut(p, c.machine, buf, hash, store.get(p).version);
      return;
    }
    if (ai.mode === 'off') return mergeLost(c, m, p, buf, hash, origin, curBuf, theirsOrigin);
    const x = { buf, hash, origin, ours, base, theirs, theirsVersion: cur.version, theirsOrigin, plan: r.plan, tMerge, round: o.round || 0 };
    if (x.round >= 1) {
      // Second attempt (the file changed under the first AI merge in a conflicting way): this time the
      // file's queue waits for the model, so nothing can get in between and nobody's text is dropped.
      let merged = null;
      try { merged = await aiMergeText(p, x); } catch (e) { log(t(`AI merge ${p} neizdevās: ${e.message}`, `AI merge ${p} failed: ${e.message}`)); }
      if (merged == null) return mergeLost(c, m, p, buf, hash, origin, curBuf, theirsOrigin);
      mergeStats.ai++; mergeStats.lastAiMs = Date.now() - tMerge;
      await acceptMerged(c, m, p, merged, hash, origin, 'ai_merge', theirsOrigin);
      notePut(p, c.machine, buf, hash, store.get(p).version);
      return;
    }
    if (st) { st.pending.push({ c, m }); return; } // one AI merge per file at a time; this one joins the follow-up
    startAiMerge(c, m, p, x);
  }

  async function aiMergeText(p, x) {
    const oursTask = x.origin.task;
    const ts = x.theirsOrigin && x.theirsOrigin.sessionKey && sessions.get(x.theirsOrigin.sessionKey);
    const theirsTask = ts ? ts.task : (x.theirsOrigin && x.theirsOrigin.task);
    // the model sees LF text; the result gets the file's own line endings back
    const plan = x.plan || eolPlan(x.ours, x.base, x.theirs);
    const n = (t) => (plan.normalize ? toLf(t) : t);
    const merged = await withTimeout(ai.mergeFile({ path: p, base: n(x.base), ours: n(x.ours), theirs: n(x.theirs), oursTask, theirsTask }), 25000, 'AI merge');
    return eolForResult(merged, x.ours, x.theirs);
  }

  function startAiMerge(c, m, p, x) {
    const st = { machine: c.machine, pending: [] };
    aiMerges.set(p, st);
    notePut(p, c.machine, x.buf, x.hash, Infinity); // its result version is not known yet
    const job = (async () => {
      let merged = null; let err = null;
      try { merged = await aiMergeText(p, x); } catch (e) { err = e; log(t(`AI merge ${p} neizdevās: ${e.message}`, `AI merge ${p} failed: ${e.message}`)); }
      if (closing) { aiMerges.delete(p); return; }
      await enqueue(p, () => finishAiMerge(c, m, p, x, st, merged, err));
    })();
    aiInflight.add(job);
    job.finally(() => aiInflight.delete(job));
  }

  async function finishAiMerge(c, m, p, x, st, merged, err) {
    if (aiMerges.get(p) === st) aiMerges.delete(p);
    const cur = store.get(p);
    let done = false;
    if (merged != null) {
      let text = merged;
      if (cur && !cur.deleted && cur.version !== x.theirsVersion) {
        // other people's clean saves went through while the model was working: carry them over
        const r2 = await diff3Texts(merged, x.theirs, cur.buf.toString('utf8'));
        text = r2.clean ? r2.text : null;
      }
      if (text != null) {
        mergeStats.ai++; mergeStats.lastAiMs = Date.now() - x.tMerge;
        await acceptMerged(c, m, p, text, x.hash, x.origin, 'ai_merge', (cur && cur.origin) || x.theirsOrigin);
        notePut(p, c.machine, x.buf, x.hash, store.get(p).version);
        done = true;
      }
    }
    if (!done) {
      lastPut.delete(lpKey(p, c.machine));
      if (merged != null) await doPut(c, m, { round: x.round + 1 }); // the file moved on in a conflicting way: once more against what is there now
      else if (cur && !cur.deleted) await mergeLost(c, m, p, x.buf, x.hash, x.origin, cur.buf, cur.origin || x.theirsOrigin);
      else { const e = await acceptPlain(c, m, p, x.buf, x.hash, x.origin, m.b64); notePut(p, c.machine, x.buf, x.hash, e.version); }
    }
    // Saves that waited: of each computer only the newest counts (it is the later state of the same file),
    // the earlier ones are answered as "contained" so their senders stop waiting for them.
    const newest = new Map();
    for (const w of st.pending) newest.set(w.c.machine, w);
    for (const w of st.pending) {
      if (newest.get(w.c.machine) === w) continue;
      const now = store.get(p);
      const h = P.sha1(Buffer.from(typeof w.m.b64 === 'string' ? w.m.b64 : '', 'base64'));
      send(w.c, { t: 'file.ack', path: p, version: now ? now.version : 0, hash: h, reqId: w.m.reqId, contained: true, superseded: true });
    }
    for (const w of st.pending) {
      if (newest.get(w.c.machine) !== w) continue;
      if (w.c.ws.readyState !== WebSocket.OPEN) continue; // it reconnects and reconciles from the manifest
      try { await doPut(w.c, w.m); } catch (e) { log(t(`faila ${p} kļūda: `, `file ${p} error: `) + (e && e.message)); }
    }
  }
  async function doDel(c, m) {
    const p = m.path;
    const cur = store.get(p);
    const origin = originOf(c, m.origin && m.origin.sessionKey);
    if (!cur || cur.deleted) return send(c, { t: 'file.ack', path: p, version: cur ? cur.version : 0, hash: null, deleted: true, reqId: m.reqId });
    if (m.baseVersion != null && m.baseVersion !== cur.version) {
      // edited by someone else meanwhile: the edit wins, restore at the deleter
      send(c, { t: 'file.update', path: p, version: cur.version, hash: cur.hash, b64: cur.buf.toString('base64'), origin: cur.origin, merged: false, reqId: m.reqId, restored: true });
      return;
    }
    const e = store.del(p, origin);
    for (const a of agents()) lastPut.delete(lpKey(p, a.machine));
    const msg = JSON.stringify({ t: 'file.deleted', path: p, version: e.version, origin });
    for (const a of agents()) if (a.machine !== c.machine) sendFile(a, p, msg);
    syncEvent(p, origin, t('dzēsa', 'deleted'));
    await store.durable(p);
    send(c, { t: 'file.ack', path: p, version: e.version, hash: null, deleted: true, reqId: m.reqId });
  }
  async function doGet(c, m) {
    const list = m.paths === '*' ? store.manifest().map((x) => x.path) : (Array.isArray(m.paths) ? m.paths : []);
    let batch = []; let size = 0;
    const flush = (done) => { send(c, { t: 'file.data', files: batch, reqId: m.reqId, done }); batch = []; size = 0; };
    for (let i = 0; i < list.length; i++) {
      const p = list[i];
      const f = store.get(p);
      if (!f || f.deleted) batch.push({ path: p, version: f ? f.version : 0, hash: null, deleted: true });
      else {
        const b64 = f.buf.toString('base64');
        batch.push({ path: p, version: f.version, hash: f.hash, b64 });
        size += b64.length;
      }
      if (size > 8 * 1024 * 1024) {
        flush(false);
        // let a slow link catch up instead of buffering the whole project in memory
        for (let w = 0; w < 1500 && congested(c) && c.ws.readyState === WebSocket.OPEN; w++) await new Promise((r) => setTimeout(r, 20));
        await new Promise((r) => setImmediate(r));
      }
    }
    flush(true);
  }

  // ---------- message handling ----------
  function handle(c, m) {
    const now = Date.now();
    switch (m.t) {
      case 'ping': return send(c, { t: 'pong', ts: now });
      case 'settings': {
        try {
          const st = m.conflictMode !== undefined ? setConflictMode(m.conflictMode, c.user) : settingsView();
          return send(c, { t: 'settings.ok', reqId: m.reqId, settings: st });
        } catch (e) { return send(c, { t: 'error', message: e.message, reqId: m.reqId }); }
      }
      case 'message': {
        const fromS = m.fromSessionKey && sessions.get(m.fromSessionKey);
        const from = fromS ? fromS.label : (c.role === 'dashboard' ? `${c.user} (panelis)` : c.user);
        const r = routeMessage(m.to, m.text, from, c.user, { via: c.role === 'dashboard' ? 'panel' : (fromS ? 'session' : 'cli'), fromLabel: fromS ? fromS.label : null });
        return send(c, { t: 'message.ok', reqId: m.reqId, id: r.id, delivered: r.delivered, queued: r.queued });
      }
    }
    if (c.role !== 'agent') return send(c, { t: 'error', message: t(`panelis nevar sūtīt ${m.t}`, `the panel cannot send ${m.t}`), reqId: m.reqId });
    switch (m.t) {
      case 'file.put':
      case 'file.del': {
        if (!validPath(m.path)) return send(c, { t: 'error', message: t(`nederīgs ceļš: ${m.path}`, `invalid path: ${m.path}`), reqId: m.reqId });
        return enqueue(m.path, () => (m.t === 'file.put' ? doPut(c, m) : doDel(c, m)));
      }
      case 'file.get': return doGet(c, m).catch((e) => send(c, { t: 'error', message: e.message, reqId: m.reqId }));
      case 'session.upsert': {
        const s = ensureSession(c, m.sessionKey, m);
        if (m.status === 'working' || m.status === 'idle') s.status = m.status;
        if (m.cwd) s.cwd = m.cwd;
        s.lastActivityAt = now;
        return scheduleState();
      }
      case 'session.end': return endSession(m.sessionKey);
      case 'activity': {
        const s = ensureSession(c, m.sessionKey, m);
        s.lastActivityAt = now;
        const kind = ['tool', 'tool_done', 'assistant_text', 'stop'].includes(m.kind) ? m.kind : 'tool';
        let text = '';
        if (kind === 'tool') {
          s.status = 'working';
          s.currentTool = m.tool || null;
          s.currentFile = m.file || null;
          if (m.file && P.EDIT_TOOLS.has(m.tool)) addRecent(s, m.file);
          text = `${m.tool || ''} ${m.file || m.text || ''}`.trim();
        } else if (kind === 'tool_done') {
          if (m.file && P.EDIT_TOOLS.has(m.tool)) addRecent(s, m.file);
          text = `${m.tool || ''} ✓ ${m.file || m.text || ''}`.trim();
        } else if (kind === 'assistant_text') {
          s.lastText = P.short(m.text, 400);
          text = s.lastText;
        } else {
          s.status = 'idle';
          s.currentTool = null;
          if (!s.parentKey) cs.endSoon(s.key);
          for (const k of sessions.values()) if (k.parentKey === s.key) { k.status = 'idle'; k.currentTool = null; }
          text = m.text || t('gatavs, gaida', 'done, idle');
        }
        emit(kind, { user: s.user, sessionKey: s.key, label: s.label, text: P.short(text, 400), tool: m.tool || undefined, path: m.file || undefined });
        return scheduleState();
      }
      case 'prompt': {
        const s = ensureSession(c, m.sessionKey, m);
        const prompt = String(m.prompt || '');
        s.status = 'working';
        s.lastActivityAt = now;
        if (!s.parentKey) cs.begin(s.key, { prompt: P.short(prompt, 600), label: s.label, user: s.user });
        if (!(m.noAnalyze && !prompt.trim()) && !isTagBlock(prompt)) emit('prompt', { user: s.user, sessionKey: s.key, label: s.label, text: P.short(prompt, 300) });
        // New agents say which prompt is the answer to a conflict question (m.answer) and dismiss a question
        // the user ignored. Older agents send neither: for them any prompt while a question is open is the answer.
        const open = (conflictMode === 'ask' || conflictMode === 'auto') && [...conflicts.values()].some((cf) => cf.sessionKey === s.key && cf.mode === 'ask' && now - cf.ts < 10 * 60 * 1000);
        const legacyAnswer = !m.kv && (open || now - s.ackedAt < 5000);
        if (m.answer || legacyAnswer) { trace('prompt', { session: s.label, text: P.short(prompt, 120), skipped: 'answer' }); scheduleState(); refreshGates(s); return; }
        if (!analyzable(prompt, m)) { // not a task: task, lastPrompt and any running analysis stay
          trace('prompt', { session: s.label, text: P.short(prompt, 120), skipped: 'not-a-task' });
          scheduleState(); refreshGates(s); return;
        }
        const prevLast = s.lastPrompt;
        const question = isQuestion(prompt);
        const prevAt = s.promptAt || 0;
        if (!question) {
          s.lastPrompt = P.short(prompt, 2000);
          s.promptAt = now; // decides who is "newer" when two instructions overlap
        }
        const mySeq = ++s.promptSeq;
        trace('prompt', { session: s.label, seq: mySeq, text: P.short(prompt, 120), mode: conflictMode, question: question || undefined });
        scheduleState();
        analyze(s, prompt, mySeq, prevLast, { at: now, prevAt, question });
        return;
      }
      case 'conflict.ack': {
        let cf = m.conflictId && conflicts.get(m.conflictId);
        if (!cf && m.sessionKey) cf = [...conflicts.values()].filter((x) => x.sessionKey === m.sessionKey).pop();
        const s = m.sessionKey && sessions.get(m.sessionKey);
        if (s) s.ackedAt = now;
        if (!cf) return;
        conflicts.delete(cf.id);
        const pk = pairKeyOf(cf.sessionKey, cf.withSessionKey);
        if (m.decision === 'dismiss') {
          // The user never answered: they typed a new instruction instead. The question is off and the new
          // prompt is analysed like any other. If the question was never even shown, forget that it was asked.
          const pc0 = pairCooldown.get(pk);
          if (pc0) { pc0.open = false; if (!m.seen && pc0.known) delete pc0.known[cf.sessionKey]; }
          if (s) s.ackedAt = 0;
          lastNoticeText.delete(cf.withSessionKey);
          broadcast({ t: 'conflict.cancel', conflictId: cf.id, sessionKey: cf.sessionKey, withSessionKey: cf.withSessionKey, reason: t('jauns uzdevums', 'new task') });
          emit('conflict_cancel', {
            user: cf.user, sessionKey: cf.sessionKey, label: cf.label, conflictId: cf.id, withSessionKey: cf.withSessionKey, withLabel: cf.withLabel,
            text: t(`${cf.label} ↔ ${cf.withLabel}: jautājums atcelts (${cf.label} deva jaunu uzdevumu)`, `${cf.label} ↔ ${cf.withLabel}: question dismissed (${cf.label} gave a new task)`),
          });
          trace('ack', { id: cf.id, session: cf.label, decision: 'dismiss', seen: !!m.seen });
          return;
        }
        const decision = m.decision === 'cancel' ? 'cancel' : 'proceed';
        trace('ack', { id: cf.id, session: cf.label, decision });
        // answered either way: the asker now knows about the other session's current work
        const pc = pairCooldown.get(pk) || { prompt: cf.prompt, by: cf.sessionKey, files: new Set() };
        pc.open = false; pc.settled = true; pc.ts = now; pc.decision = decision;
        // ...and the pair is at peace in both directions: the other session's follow-ups on that same work are
        // not asked back, as long as the asker's instruction stays the one that was just settled.
        pc.known = { ...(pc.known || {}), [cf.withSessionKey]: now };
        pairCooldown.set(pk, pc);
        emit('conflict_ack', {
          level: decision === 'proceed' ? 'warn' : 'info', user: cf.user, sessionKey: cf.sessionKey, label: cf.label,
          conflictId: cf.id, decision, withSessionKey: cf.withSessionKey, withLabel: cf.withLabel,
          text: decision === 'proceed' ? t(`${cf.label} tomēr turpina (pārklājas ar ${cf.withLabel})`, `${cf.label} goes ahead anyway (overlaps with ${cf.withLabel})`) : t(`${cf.label} atcēla (pārklājās ar ${cf.withLabel})`, `${cf.label} cancelled (overlapped with ${cf.withLabel})`),
        });
        sendInbox({ sessionKey: cf.withSessionKey }, cf.label, decision === 'proceed'
          ? `${cf.label} (${cf.user}) goes ahead anyway: "${cf.prompt}". Agree on which version stays.`
          : `${cf.label} (${cf.user}) cancelled their task that overlapped with yours.`, { kind: 'info', quiet: true });
        lastNoticeText.delete(cf.withSessionKey);
        return;
      }
      case 'claim': {
        if (!validPath(m.path)) return;
        const s = ensureSession(c, m.sessionKey, m);
        const ex = claims.get(m.path);
        if (ex && ex.sessionKey === s.key) { ex.lastTouch = now; if (!expired(ex, now)) return scheduleState(); }
        const prev = ex && !expired(ex, now) && ex.sessionKey !== s.key
          ? { sessionKey: ex.sessionKey, user: ex.user, label: (sessions.get(ex.sessionKey) || ex).label } : null;
        claims.set(m.path, { path: m.path, sessionKey: s.key, user: s.user, label: s.label, task: s.task, since: ex && ex.sessionKey === s.key ? ex.since : now, lastTouch: now, prev });
        addRecent(s, m.path);
        if (prev) emit('claim_overtake', { user: s.user, sessionKey: s.key, label: s.label, path: m.path, text: t(`${s.label} arī rediģē ${m.path} (kopā ar ${prev.label})`, `${s.label} is also editing ${m.path} (together with ${prev.label})`) });
        return scheduleState();
      }
      case 'release': {
        if (releaseClaims(m.sessionKey, m.path)) scheduleState();
        return;
      }
      case 'identity': { // git name/email of this user, for the author line of their commits
        const name = P.short(String(m.name || '').replace(/[<>\n\r]/g, ''), 80); const email = P.short(String(m.email || '').replace(/[<>\s]/g, ''), 120);
        if (name || email) { identities[lc(c.user)] = { name: name || c.user, email: email || undefined }; store.markDirty(); }
        return;
      }
      default:
        return send(c, { t: 'error', message: t(`nezināms ziņas tips: ${m.t}`, `unknown message type: ${m.t}`), reqId: m.reqId });
    }
  }

  // ---------------- invite / onboarding ----------------
  // Public base URL as the visitor reached us (tunnel / reverse proxy aware).
  function publicBase(req) {
    const first = (h) => String(req.headers[h] || '').split(',')[0].trim();
    let proto = first('x-forwarded-proto').toLowerCase();
    if (proto !== 'http' && proto !== 'https') proto = 'http';
    const valid = (h) => /^([A-Za-z0-9.-]+|\[[0-9A-Fa-f:.]+\])(:\d{1,5})?$/.test(h);
    const fwd = first('x-forwarded-host');
    if (valid(fwd)) {
      const base = `${proto}://${fwd}`;
      if (!/^(localhost|127\.|\[::1\])/.test(fwd)) lastPublic = { base, at: Date.now() };
      return base;
    }
    const host = first('host');
    return valid(host) ? `${proto}://${host}` : `http://localhost:${server.address().port}`;
  }
  function hostUser() {
    if (store.settings.hostName) return store.settings.hostName;
    const oldest = agents().sort((a, b) => a.since - b.since)[0];
    return oldest ? oldest.user : null;
  }
  function inviteInfo(req) {
    return {
      project, host: hostUser(), publicBase: publicBase(req),
      online: [...new Set(agents().map((a) => a.user))],
      files: store.manifest().length,
    };
  }

  // ---------------- HTTP + WS ----------------
  const tokenOk = (t) => typeof t === 'string' && t.length > 0 && (t === token || userKeyToUser.has(t));
  function reqToken(req, u) {
    const auth = req.headers.authorization || '';
    return u.searchParams.get('token') || req.headers['x-kopa-token'] || (auth.startsWith('Bearer ') ? auth.slice(7) : null);
  }
  function json(res, code, obj) {
    res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
    res.end(JSON.stringify(obj));
  }
  // ---- basic abuse limits for requests that arrive through the tunnel / a proxy ----
  // Direct loopback callers (the local CLI and agent) are never limited.
  const RATE = { windowMs: 10000, max: Number(env.KOPA_RATE_MAX) || 300, badWindowMs: 60000, badMax: Number(env.KOPA_RATE_BAD_MAX) || 30 };
  const rate = new Map(); // ip -> {n, resetAt, bad, badResetAt}
  function remoteIp(req) {
    const h = (n) => String(req.headers[n] || '').split(',')[0].trim();
    const fwd = h('cf-connecting-ip') || h('x-forwarded-for') || h('x-real-ip');
    if (fwd) return fwd.slice(0, 64);
    const a = String(req.socket.remoteAddress || '');
    return /^(::1|127\.|::ffff:127\.)/.test(a) ? null : a; // null = local, unlimited
  }
  function bucket(ip, now) {
    let b = rate.get(ip);
    if (!b) { b = { n: 0, resetAt: now + RATE.windowMs, bad: 0, badResetAt: now + RATE.badWindowMs }; rate.set(ip, b); }
    if (now > b.resetAt) { b.n = 0; b.resetAt = now + RATE.windowMs; }
    if (now > b.badResetAt) { b.bad = 0; b.badResetAt = now + RATE.badWindowMs; }
    if (rate.size > 5000) for (const [k, v] of rate) if (now > v.resetAt && now > v.badResetAt) rate.delete(k);
    return b;
  }
  // -> seconds to wait when the caller is over a limit, else 0
  function limited(req) {
    const ip = remoteIp(req);
    if (!ip) return 0;
    const now = Date.now();
    const b = bucket(ip, now);
    if (b.bad >= RATE.badMax) { net.rateLimited++; return Math.ceil((b.badResetAt - now) / 1000) || 1; }
    if (++b.n > RATE.max) { net.rateLimited++; return Math.ceil((b.resetAt - now) / 1000) || 1; }
    return 0;
  }
  function badToken(req) { const ip = remoteIp(req); if (ip) bucket(ip, Date.now()).bad++; }

  // ---- doctor: everything support needs in one JSON (never the token or the API key) ----
  async function doctor(req) {
    const now = Date.now();
    for (const c of conns) { c.pingSentAt = process.hrtime.bigint(); try { c.ws.ping(); } catch (_) {} }
    await new Promise((r) => setTimeout(r, 250));
    let bytes = 0; let files = 0; let deleted = 0;
    for (const f of store.files.values()) { if (f.deleted) deleted++; else { files++; bytes += f.buf.length; } }
    const st = ai.stats();
    const mem = process.memoryUsage();
    const connView = (c) => ({
      user: c.user, machine: c.machine, since: c.since, pingMs: c.pingMs == null ? null : c.pingMs, lastPongAgoMs: c.lastPongAt ? now - c.lastPongAt : null,
      bufferedBytes: c.ws.bufferedAmount, queuedFiles: c.fileQ ? c.fileQ.size : 0,
    });
    return {
      ok: true, project, version: P.VERSION, node: process.version, platform: process.platform,
      startedAt, uptimeMs: now - startedAt, port: server.address().port,
      publicBase: { seenNow: publicBase(req), lastTunnel: lastPublic },
      ai: {
        mode: ai.mode, describe: ai.describe(), keySource: ai.keySource(), slow: ai.slow(),
        lastAnalyze: st.analyze, lastMerge: st.merge, avgAnalyzeMs: st.ema, calls: st.calls, errors: st.errors,
        dropped: st.dropped, queued: st.queued, running: st.running, lastError: st.lastError,
      },
      settings: { ...settingsView(), hostName: store.settings.hostName || null },
      agents: agents().map(connView),
      dashboards: [...conns].filter((c) => c.role !== 'agent').map(connView),
      counts: {
        files, deletedFiles: deleted, bytes, sessions: sessions.size, claims: claims.size, events: events.length,
        openConflicts: conflicts.size, pendingPaths: pathQueues.size,
      },
      merges: { ...mergeStats },
      network: { ...net, highWaterBytes: HIGH_WATER },
      memory: { rssMb: Math.round(mem.rss / 1048576), heapMb: Math.round(mem.heapUsed / 1048576) },
      limits: { maxFileBytes: P.MAX_FILE_BYTES, claimLeaseMs: LEASE, agentGoneMs: GONE, maxOthersForAi: MAX_OTHERS },
      warnings: [
        ...events.filter((e) => e.level && e.level !== 'info').slice(-5).map((e) => ({ ts: e.ts, kind: e.kind, text: scrub(e.text) })),
        ...warnings.slice(-5).map((w) => ({ ts: w.ts, kind: 'log', text: w.text })),
      ].sort((a, b) => a.ts - b.ts).slice(-5),
    };
  }

  const indexPath = path.join(__dirname, 'public', 'index.html');
  const server = http.createServer(async (req, res) => {
    let u;
    try { u = new URL(req.url, 'http://localhost'); } catch (_) { return json(res, 400, { error: 'bad url' }); }
    const p = u.pathname.replace(/\/+$/, '') || '/';
    try {
      if (req.method === 'GET' && (p === '/' || p === '/index.html')) {
        let html;
        try {
          html = await fsp.readFile(indexPath, 'utf8');
          // One setting controls the whole product: tell the panel the language this hub runs in
          // (English by default, Latvian when `nogit lang lv` was used). The panel still lets a visitor
          // switch with the EN/LV toggle; this only sets the default they open on.
          const uiLang = require('../shared/lang').lang();
          html = html.replace('</head>', `<script>window.__NOGIT_LANG=${JSON.stringify(uiLang)}</script></head>`);
          html = Buffer.from(html);
        } catch (_) { html = Buffer.from(`<!doctype html><meta charset="utf-8"><title>kopa</title><body style="font-family:system-ui;background:#000;color:#eee;padding:2rem">${t(`kopa hub darbojas · projekts ${project}. Panelis vēl nav uzinstalēts.`, `nogit hub running · project ${project}. The panel is not installed yet.`)}</body>`); }
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
        return res.end(html);
      }
      if (p === '/health') return json(res, 200, { ok: true, project, version: P.VERSION });
      if (p === '/kopa.tgz' && (req.method === 'GET' || req.method === 'HEAD')) {
        // the tool's own npm package (no secrets) so a teammate can `npm i -g <hub>/kopa.tgz`; no token
        let file = null;
        try { file = typeof opts.tarballPath === 'function' ? await opts.tarballPath() : opts.tarballPath; } catch (_) { file = null; }
        let st = null;
        if (file) { try { st = await fsp.stat(file); } catch (_) { st = null; } }
        if (!st || !st.isFile()) {
          res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
          return res.end(t('kopa pakotne vēl nav gatava. Pamēģini pēc brīža vēlreiz.\n', 'The nogit package is not ready yet. Try again in a moment.\n'));
        }
        res.writeHead(200, {
          'content-type': 'application/gzip', 'content-length': st.size,
          'content-disposition': 'attachment; filename="kopa.tgz"', 'cache-control': 'no-store',
        });
        if (req.method === 'HEAD') return res.end();
        const rs = fs.createReadStream(file);
        rs.on('error', () => res.destroy());
        return rs.pipe(res);
      }
      if (p === '/favicon.ico') { res.writeHead(204); return res.end(); }
      if (p.startsWith('/api/') || p.startsWith('/i/')) {
        const wait = limited(req);
        if (wait) {
          res.writeHead(429, { 'content-type': 'application/json; charset=utf-8', 'retry-after': String(wait), 'cache-control': 'no-store' });
          return res.end(JSON.stringify({ error: t('pārāk daudz pieprasījumu, pamēģini pēc brīža', 'too many requests, try again in a moment'), retryAfter: wait }));
        }
        if (p.startsWith('/api/') && !tokenOk(reqToken(req, u))) { badToken(req); return json(res, 401, { error: t('nederīgs tokens', 'invalid token') }); }
      }
      if (p === '/api/invite' && req.method === 'GET') return json(res, 200, inviteInfo(req));
      if (p === '/api/doctor' && req.method === 'GET') return json(res, 200, await doctor(req));
      if (p === '/api/ai-test' && (req.method === 'POST' || req.method === 'GET')) {
        const r = await ai.test();
        scheduleState();
        return json(res, 200, r);
      }
      if (p.startsWith('/i/') && (req.method === 'GET' || req.method === 'HEAD')) {
        // one-line installers: curl -fsSL <base>/i/<token> | bash   ·   irm <base>/i/<token>.ps1 | iex
        let rest = '';
        try { rest = decodeURIComponent(p.slice(3)); } catch (_) {}
        const ps = !tokenOk(rest) && rest.endsWith('.ps1') && tokenOk(rest.slice(0, -4));
        if (!tokenOk(rest) && !ps) {
          badToken(req);
          res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
          return res.end(t('Saite nav derīga vai ir novecojusi. Palūdz jaunu ielūguma saiti.\n', 'The link is not valid or has expired. Ask for a new invite link.\n'));
        }
        const input = { base: publicBase(req), token, project, host: hostUser(), name: u.searchParams.get('as') };
        let body;
        if (ps) {
          // The script is pure ASCII. A BOM helps when it is saved and run from a file, but `irm | iex`
          // would hand the BOM to the parser as a stray first character, so PowerShell clients get none.
          const viaPowerShell = /powershell/i.test(String(req.headers['user-agent'] || ''));
          body = Buffer.from((viaPowerShell ? '' : '\ufeff') + invite.psInstaller(input).replace(/\r?\n/g, '\r\n'), 'utf8');
        } else body = Buffer.from(invite.bashInstaller(input), 'utf8');
        res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8', 'content-length': body.length, 'cache-control': 'no-store' });
        return res.end(req.method === 'HEAD' ? undefined : body);
      }
      if (p === '/api/decisions' && req.method === 'GET') {
        const n = Math.max(1, Math.min(100, Number(u.searchParams.get('n')) || 50));
        return json(res, 200, { ok: true, decisions: decisions.slice(0, n) });
      }
      if (p === '/api/changesets' && req.method === 'GET') {
        const n = Math.max(1, Math.min(300, Number(u.searchParams.get('n')) || 30));
        return json(res, 200, { ok: true, git: gitlog && store.settings.git !== 'off' ? { branch: gitlog.branch } : null, changesets: cs.list(n) });
      }
      if (p === '/api/changesets/undo' && req.method === 'POST') {
        let body = {};
        try { body = JSON.parse((await readBody(req)) || '{}'); } catch (_) { return json(res, 400, { error: 'bad json' }); }
        const who = String(body.from || 'cli').slice(0, 60);
        let seq = Number(body.seq);
        if (!seq) { // no number: this user's newest set that can still be undone
          const mine = cs.list(300).find((x) => x.kind !== 'undo' && !x.undone && x.status === 'closed' && lc(x.user) === lc(who));
          if (!mine) return json(res, 404, { error: t(`${who}: nav nevienas kopas, ko atcelt`, `${who}: no change set to undo`) });
          seq = mine.seq;
        }
        try { return json(res, 200, await undoChangeset(seq, who)); }
        catch (e) { return json(res, 409, { error: e.message }); }
      }
      if (p === '/api/changesets/restore' && req.method === 'POST') {
        let body = {};
        try { body = JSON.parse((await readBody(req)) || '{}'); } catch (_) { return json(res, 400, { error: 'bad json' }); }
        const who = String(body.from || 'cli').slice(0, 60);
        const seq = Number(body.seq);
        if (!seq) return json(res, 400, { error: 'seq required' });
        try { return json(res, 200, await restoreTo(seq, who)); }
        catch (e) { return json(res, 409, { error: e.message }); }
      }
      if (p === '/api/changesets/preview' && req.method === 'GET') {
        const seq = Number(u.searchParams.get('seq'));
        const files = previewOf(seq);
        if (!files) return json(res, 404, { error: t('kopas saturs vairs nav pieejams', 'the change set contents are no longer available') });
        return json(res, 200, { ok: true, seq, files });
      }
      if (p === '/api/trace' && req.method === 'GET') {
        const n = Math.max(1, Math.min(2000, Number(u.searchParams.get('n')) || 200));
        return json(res, 200, { version: P.VERSION, mode: conflictMode, ai: ai.mode, now: Date.now(), trace: traceRing.slice(-n) });
      }
      if (p === '/api/state' && req.method === 'GET') {
        return json(res, 200, { project, state: snapshot(), events: events.slice(-200), ai: aiView(), settings: settingsView() });
      }
      if (p === '/api/settings' && (req.method === 'POST' || req.method === 'GET')) {
        if (req.method === 'GET') return json(res, 200, { ok: true, settings: settingsView() });
        let body = {};
        try { body = JSON.parse((await readBody(req)) || '{}'); } catch (_) { return json(res, 400, { error: 'bad json' }); }
        try {
          const st = body.conflictMode !== undefined ? setConflictMode(body.conflictMode, String(body.from || 'cli').slice(0, 60)) : settingsView();
          return json(res, 200, { ok: true, settings: st });
        } catch (e) { return json(res, 400, { error: e.message }); }
      }
      if (p === '/api/message' && req.method === 'POST') {
        let body = {};
        try { body = JSON.parse((await readBody(req)) || '{}'); } catch (_) { return json(res, 400, { error: 'bad json' }); }
        const from = String(body.from || 'cli').slice(0, 60);
        // `from` may be a session label ("anna#2") or a session key may come along: then it is that session speaking
        const fromS = (body.fromSessionKey && sessions.get(String(body.fromSessionKey))) || [...sessions.values()].find((x) => lc(x.label) === lc(from)) || null;
        const via = ['panel', 'cli', 'session'].includes(body.via) ? body.via : (fromS ? 'session' : 'cli');
        try { return json(res, 200, routeMessage(body.to, body.text, fromS ? fromS.label : from, fromS ? fromS.user : from, { via, fromLabel: fromS ? fromS.label : null })); }
        catch (e) { return json(res, 400, { error: e.message }); }
      }
      return json(res, 404, { error: 'not found' });
    } catch (e) {
      try { json(res, 500, { error: e.message }); } catch (_) {}
    }
  });

  const wss = new WebSocketServer({ noServer: true, perMessageDeflate: false, maxPayload: 64 * 1024 * 1024 });
  server.on('upgrade', (req, socket, head) => {
    let u;
    try { u = new URL(req.url, 'http://localhost'); } catch (_) { return socket.destroy(); }
    if (!u.pathname.replace(/\/+$/, '').endsWith('/ws')) return socket.destroy();
    if (limited(req)) { socket.write('HTTP/1.1 429 Too Many Requests\r\nRetry-After: 10\r\nConnection: close\r\n\r\n'); return socket.destroy(); }
    wss.handleUpgrade(req, socket, head, (ws) => {
      const connToken = reqToken(req, u);
      if (!tokenOk(connToken)) { badToken(req); ws.close(4001, 'nederigs tokens'); return; }
      onConnection(ws, u, connToken);
    });
  });

  function onConnection(ws, u, connToken) {
    const role = u.searchParams.get('role') === 'agent' ? 'agent' : 'dashboard';
    // a per-user key pins the connection to that user (no impersonation); the master token trusts the ?user= name
    const pinned = keyUser(connToken);
    const user = pinned || String(u.searchParams.get('user') || (role === 'agent' ? 'nezināms' : 'panelis')).slice(0, 40);
    const machine = String(u.searchParams.get('machine') || `${user}-${P.randomToken(3)}`).slice(0, 80);
    const c = { ws, role, user, machine, since: Date.now(), alive: true };
    const wasOnline = role === 'agent' && agents().some((a) => a.machine === machine);
    conns.add(c);
    if (role === 'agent') {
      const gone = goneTimers.get(machine);
      if (gone) { clearTimeout(gone); goneTimers.delete(machine); }
      if (!wasOnline) emit('online', { user, text: t(`${user} pieslēdzās (${machine})`, `${user} connected (${machine})`) });
    }
    const welcome = {
      t: 'welcome', project, you: { user, machine, role }, state: snapshot(), events: events.slice(-200),
      ai: aiView(), claimLeaseMs: LEASE, settings: settingsView(), version: P.VERSION, features: { gate: true, dismiss: true, changesets: true, check: !!checks },
    };
    if (role === 'agent') { welcome.manifest = store.manifest(); welcome.deleted = store.deletedList(); }
    send(c, welcome);
    if (role === 'agent') {
      knownUsers[lc(user)] = Date.now();
      flushInbox(c);
    }
    scheduleState();
    ws.on('message', (data) => {
      let m;
      try { m = JSON.parse(data.toString()); } catch (_) { return send(c, { t: 'error', message: 'bad json' }); }
      if (!m || typeof m !== 'object') return;
      try { handle(c, m); } catch (e) { send(c, { t: 'error', message: e.message, reqId: m.reqId }); }
    });
    ws.on('pong', () => {
      c.alive = true;
      c.lastPongAt = Date.now();
      if (c.pingSentAt) { c.pingMs = Math.round(Number(process.hrtime.bigint() - c.pingSentAt) / 1e4) / 100; c.pingSentAt = null; }
    });
    ws.on('error', () => {});
    ws.on('close', () => {
      conns.delete(c);
      if (role === 'agent') { knownUsers[lc(user)] = Date.now(); store.markDirty(); }
      if (role === 'agent' && !agents().some((a) => a.machine === machine)) {
        emit('offline', { user, text: t(`${user} atvienojās (${machine})`, `${user} disconnected (${machine})`) });
        if (!closing) goneTimers.set(machine, setTimeout(() => removeMachine(machine), GONE));
      }
      scheduleState();
    });
  }

  // liveness pings (not state polling) + claim lease sweep
  const heartbeat = setInterval(() => {
    for (const c of conns) {
      if (!c.alive) { try { c.ws.terminate(); } catch (_) {} continue; }
      c.alive = false;
      c.pingSentAt = process.hrtime.bigint();
      try { c.ws.ping(); } catch (_) {}
    }
  }, 20000);
  heartbeat.unref();
  const sweep = setInterval(() => {
    const now = Date.now();
    cs.sweep();
    let changed = false;
    for (const [k, c] of claims) if (expired(c, now)) { claims.delete(k); changed = true; }
    if (changed) scheduleState();
  }, Math.max(50, Math.min(2000, Math.floor(LEASE / 2))));
  sweep.unref();

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, () => { server.off('error', reject); resolve(); });
  });
  const actualPort = server.address().port;

  async function close() {
    if (closing) return;
    closing = true;
    clearInterval(heartbeat); clearInterval(sweep);
    ai.close();
    try { cs.closeAll(); if (gitlog) await gitlog.idle(); if (checks) await checks.idle(); } catch (_) {}
    try { if (traceStream) traceStream.end(); } catch (_) {}
    for (const b of syncBurst.values()) if (b.timer) clearTimeout(b.timer);
    for (const c of conns) if (c.drainTimer) clearInterval(c.drainTimer);
    if (stateTimer) clearTimeout(stateTimer);
    for (const t of goneTimers.values()) clearTimeout(t);
    goneTimers.clear();
    for (const c of conns) { try { c.ws.terminate(); } catch (_) {} }
    conns.clear();
    await new Promise((r) => wss.close(() => r()));
    await new Promise((r) => { server.close(() => r()); if (server.closeAllConnections) server.closeAllConnections(); });
    await Promise.allSettled([...aiInflight]);
    await Promise.allSettled([...pathQueues.values()]);
    await store.close();
  }

  if (print) {
    const ip = lanIp();
    const lan = `http://${ip}:${actualPort}`;
    console.log(t(`
kopa hub darbojas · projekts: ${project}
  Lokāli:        http://localhost:${actualPort}
  Tīklā (LAN):   ${lan}
  Tokens:        ${token}
  Live panelis:  http://localhost:${actualPort}/?token=${token}
  AI:            ${ai.describe()}
  Konflikti:     ${CONFLICT_MODES[conflictMode]} (${conflictMode}); maini panelī vai --conflicts ask|latest|off
  Dati:          ${dataDir}

Katrs savā projekta mapē (nomaini vārdu):
  kopa init --hub ${lan} --token ${token} --name <vārds>
  kopa up

Ja otrs nav tavā tīklā: palaid tuneli  cloudflared tunnel --url http://localhost:${actualPort}
un --hub vietā liec iedoto https://….trycloudflare.com adresi.
`, `
nogit hub running · project: ${project}
  Local:         http://localhost:${actualPort}
  Network (LAN): ${lan}
  Token:         ${token}
  Live panel:    http://localhost:${actualPort}/?token=${token}
  AI:            ${ai.describe()}
  Conflicts:     ${CONFLICT_MODES[conflictMode]} (${conflictMode}); change it in the panel or with --conflicts auto|ask|latest|off
  Data:          ${dataDir}

Everyone, in their own project folder (change the name):
  kopa init --hub ${lan} --token ${token} --name <name>
  kopa up

If the other person is not on your network, start a tunnel:  cloudflared tunnel --url http://localhost:${actualPort}
and use the https://….trycloudflare.com address it gives you for --hub.
`));
    const stop = () => { close().finally(() => process.exit(0)); };
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
  }

  return {
    port: actualPort, token, project, dataDir, get ai() { return ai.mode; }, aiInfo: aiView, aiTest: () => ai.test(),
    getSettings: settingsView, setConflictMode, close,
    telemetrySnapshot() {
      const counts = tele; tele = {};
      const people = new Set(agents().map((a) => lc(a.user))).size;
      return { token, counts, sessions: [...sessions.values()].filter((x) => !x.parentKey).length, people };
    },
  };
}

module.exports = { start };
