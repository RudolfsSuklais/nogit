'use strict';
const { t } = require('../shared/lang');
// Anonymous, opt-out usage events, so we can see whether nogit actually gets used by test teams.
//
// Sent per event: a random install id (this computer), a one-way HASH of the project token, the event name,
// a timestamp, and the plugin version. NOTHING else: never code, file names or contents, prompts, names,
// e-mails, hub addresses or tokens. The server stores no IP.
// Events: install, start, join, session_active (at most once per day per session), undo, check_failed, ship.
// Fire-and-forget with a short timeout; failures are silent and never slow anything down.
// Off with: NOGIT_TELEMETRY=0 (or KOPA_TELEMETRY=0, or DO_NOT_TRACK=1), or `nogit telemetry off`.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const home = require('./home');
const versionMod = require('./version');

const ENDPOINT = process.env.NOGIT_TELEMETRY_URL || 'https://nogit.wtf/api/telemetry';
const EVENTS = ['install', 'start', 'join', 'session_active', 'undo', 'check_failed', 'ship'];
const NOTICE = t(
  'nogit sūta anonīmu statistiku (nejaušs ID, event tips, versija — nekad kodu, failus, promptus vai vārdus). Izslēgt: NOGIT_TELEMETRY=0 vai /nogit:telemetry off. Sīkāk: https://nogit.wtf/privacy',
  'nogit sends anonymous usage events (a random id, the event type, the version; never code, files, prompts or names). Turn off: NOGIT_TELEMETRY=0 or /nogit:telemetry off. Details: https://nogit.wtf/privacy');

const file = () => path.join(home.kopaHome(), 'telemetry.json');
function readState() { try { return JSON.parse(fs.readFileSync(file(), 'utf8')) || {}; } catch (_) { return {}; } }
function writeState(st) { try { fs.mkdirSync(home.kopaHome(), { recursive: true }); fs.writeFileSync(file(), JSON.stringify(st, null, 2)); } catch (_) {} }
function envOff() {
  const v = (x) => String(process.env[x] || '').toLowerCase();
  return ['0', 'false', 'off', 'no'].includes(v('NOGIT_TELEMETRY')) || ['0', 'false', 'off', 'no'].includes(v('KOPA_TELEMETRY')) || v('DO_NOT_TRACK') === '1';
}
function enabled() { return !envOff() && readState().enabled !== false; }
function installId() {
  const st = readState();
  if (!st.id) { st.id = crypto.randomUUID(); writeState(st); }
  return st.id;
}
// one-way hash of the project token, so projects can be counted without the token ever leaving the machine
const projectId = (token) => (token ? crypto.createHash('sha256').update('nogit-project:' + String(token)).digest('hex').slice(0, 16) : null);

// Shown once per computer, in the first `start`.
function noticeOnce() {
  if (envOff() || readState().enabled === false) return null;
  const st = readState();
  if (st.noticed) return null;
  st.noticed = new Date().toISOString();
  writeState(st);
  return NOTICE;
}

// POST one event, fire-and-forget. `send` is injectable for tests. Never throws, never awaited by callers.
function postEvent(payload, send) {
  try {
    if (send) { send(payload); return; }
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), Number(process.env.NOGIT_TELEMETRY_TIMEOUT_MS) || 3000);
    fetch(ENDPOINT, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload), signal: ac.signal, keepalive: true })
      .then(() => {}, () => {})
      .finally(() => clearTimeout(timer));
  } catch (_) { /* fail silently */ }
}

// track(event, { token, sessionKey, send }). Returns the payload that was (or would be) sent, or null when
// suppressed (disabled, unknown event, or a session_active already counted today for this session).
function track(event, opts = {}) {
  if (!EVENTS.includes(event)) return null;
  if (!enabled()) return null;
  // install fires at most once per computer
  if (event === 'install') { const st = readState(); if (st.installed) return null; st.installed = new Date().toISOString(); writeState(st); }
  // session_active: at most once per day per session
  if (event === 'session_active') {
    const day = new Date().toISOString().slice(0, 10);
    const key = (opts.sessionKey || 'main') + '@' + day;
    const st = readState();
    const seen = st.activeDays || (st.activeDays = {});
    if (seen[key]) return null;
    seen[key] = true;
    // keep this map small: only today's keys
    for (const k of Object.keys(seen)) if (!k.endsWith('@' + day)) delete seen[k];
    writeState(st);
  }
  const payload = { install: installId(), project: projectId(opts.token), event, ts: new Date().toISOString(), version: versionMod.info().version };
  postEvent(payload, opts.send);
  return payload;
}

// `nogit telemetry [on|off|status]`
function cli(args = {}) {
  const want = String((args._ || [])[0] || '').toLowerCase();
  const st = readState();
  if (want === 'off' || want === 'on') { st.enabled = want === 'on'; writeState(st); }
  const on = enabled();
  const why = envOff() ? t(' (izslēgta ar vides mainīgo)', ' (turned off by an environment variable)') : '';
  if (args.json) { process.stdout.write(JSON.stringify({ ok: true, enabled: on }, null, 2) + '\n'); return { enabled: on }; }
  process.stdout.write(t(
    `Anonīmā statistika: ${on ? 'ieslēgta' : 'izslēgta'}${why}.\n${on ? 'Izslēgt: nogit telemetry off' : 'Ieslēgt: nogit telemetry on'}\nSūta nejaušu ID, event tipu, versiju un laiku. Nekad kodu, failus, promptus, vārdus vai e-pastus.\n`,
    `Anonymous usage events: ${on ? 'on' : 'off'}${why}.\n${on ? 'Turn off: nogit telemetry off' : 'Turn on: nogit telemetry on'}\nSends a random id, the event type, the version and a timestamp. Never code, files, prompts, names or emails.\n`));
  return { enabled: on };
}

module.exports = { track, cli, noticeOnce, enabled, projectId, installId, NOTICE, ENDPOINT, EVENTS };
