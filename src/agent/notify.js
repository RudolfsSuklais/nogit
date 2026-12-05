'use strict';
const { t } = require('../shared/lang');
// "Only ping me when it matters." Local desktop notifications (and an optional webhook) for the few things
// a teammate actually needs to see: your agent broke someone's code, a session is blocked waiting for you,
// a teammate's agent finished something in your area. Coalesced (max one per key per 20 s) and off by
// default for the noisy stuff: `nogit notify on | off | errors` (errors = errors + blocked, the default).
//
// The low-level sender is injectable so tests use a fake that just records what would have been sent.
const { spawn } = require('child_process');
const home = require('./home');

const KINDS = { error: 3, blocked: 2, info: 1 }; // higher = more important
const COALESCE_MS = 20 * 1000;

// What the current setting lets through. 'on' = everything, 'errors' = errors + blocked (default), 'off' = nothing.
function passes(mode, kind) {
  if (mode === 'off') return false;
  if (mode === 'on') return true;
  return (KINDS[kind] || 0) >= KINDS.blocked; // 'errors' (the default): error + blocked
}

// Read/write the setting on this computer (~/.kopa/agent.json): { notify: 'on'|'off'|'errors', notifyWebhook }
function getSettings() {
  const st = home.readState();
  const mode = ['on', 'off', 'errors'].includes(st.notify) ? st.notify : 'errors';
  return { mode, webhook: typeof st.notifyWebhook === 'string' ? st.notifyWebhook : '' };
}
function setSettings(patch) {
  const st = home.readState();
  if (patch.mode) st.notify = patch.mode;
  if ('webhook' in patch) { if (patch.webhook) st.notifyWebhook = patch.webhook; else delete st.notifyWebhook; }
  home.writeState(st);
  return getSettings();
}

// Real desktop notification: macOS osascript, Windows PowerShell toast, Linux notify-send. Best effort:
// if the tool is missing or fails, skip silently.
function desktopNotify(title, body) {
  try {
    if (process.platform === 'darwin') {
      const esc = (s) => String(s).replace(/["\\]/g, '\\$&');
      spawn('osascript', ['-e', `display notification "${esc(body)}" with title "${esc(title)}"`], { stdio: 'ignore', windowsHide: true }).on('error', () => {});
    } else if (process.platform === 'win32') {
      const esc = (s) => String(s).replace(/'/g, "''");
      const ps = `[void][Windows.UI.Notifications.ToastNotificationManager,Windows.UI.Notifications,ContentType=WindowsRuntime];`
        + `$t=[Windows.UI.Notifications.ToastNotificationManager]::GetTemplateContent([Windows.UI.Notifications.ToastTemplateType]::ToastText02);`
        + `$x=$t.GetElementsByTagName('text');$x.Item(0).AppendChild($t.CreateTextNode('${esc(title)}'))|Out-Null;$x.Item(1).AppendChild($t.CreateTextNode('${esc(body)}'))|Out-Null;`
        + `[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier('nogit').Show([Windows.UI.Notifications.ToastNotification]::new($t))`;
      spawn('powershell', ['-NoProfile', '-NonInteractive', '-Command', ps], { stdio: 'ignore', windowsHide: true }).on('error', () => {});
    } else {
      spawn('notify-send', ['-a', 'nogit', String(title), String(body)], { stdio: 'ignore' }).on('error', () => {});
    }
  } catch (_) { /* skip silently */ }
}

function webhookPost(url, payload) {
  try {
    const body = JSON.stringify(payload);
    // a Slack/ntfy-friendly shape: { text } plus the raw fields
    fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text: `${payload.title}: ${payload.body}`, ...payload }) })
      .catch(() => {});
  } catch (_) {}
}

// settings: () => {mode, webhook} (defaults to the saved ones). desktop/webhook: injectable senders (tests).
// now: injectable clock (tests).
function createNotifier({ settings = getSettings, desktop = desktopNotify, webhook = webhookPost, now = Date.now } = {}) {
  const last = new Map(); // key -> ts of the last ping with this key
  // fire({ key, kind:'error'|'blocked'|'info', title, body }). Returns the sent object, or null when
  // suppressed by the setting or coalesced. Never throws.
  function fire(ev) {
    try {
      const s = settings();
      const kind = ev.kind || 'info';
      if (!passes(s.mode, kind)) return null;
      const key = ev.key || (ev.title + '|' + ev.body);
      const t0 = now();
      const prev = last.get(key);
      if (prev && t0 - prev < COALESCE_MS) return null; // don't spam: one per key per 20 s
      last.set(key, t0);
      const payload = { kind, title: ev.title || 'nogit', body: ev.body || '', key, ts: t0 };
      desktop(payload.title, payload.body);
      if (s.webhook) webhook(s.webhook, payload);
      return payload;
    } catch (_) { return null; }
  }
  return { fire };
}

// CLI: nogit notify [on|off|errors] [--webhook <url>|--webhook ""]
async function cli(args = {}) {
  const ui = require('./ui');
  const { userError } = require('./config');
  const u = ui.make();
  const want = String((args._ || [])[0] || '').toLowerCase();
  if ('webhook' in args) setSettings({ webhook: args.webhook === true ? '' : String(args.webhook) });
  if (want) {
    if (!['on', 'off', 'errors'].includes(want)) throw userError(t('Lietošana: nogit notify <on|off|errors> [--webhook <url>]', 'Usage: nogit notify <on|off|errors> [--webhook <url>]'));
    setSettings({ mode: want });
  }
  const s = getSettings();
  if (args.json) { process.stdout.write(JSON.stringify({ ok: true, ...s }, null, 2) + '\n'); return s; }
  const name = { on: t('viss', 'everything'), off: t('nekas', 'nothing'), errors: t('kļūdas un kad tev jārīkojas', 'errors and when something needs you') };
  u.head(t('paziņojumi', 'notifications'))
    .line(`${t('Pašlaik', 'Now')}: ${u.c.bold(name[s.mode])} (${s.mode})`)
    .line(s.webhook ? `${t('Webhook', 'Webhook')}: ${u.c.dim(s.webhook)}` : u.c.dim(t('Webhook nav (Slack/ntfy/telefons): nogit notify --webhook <url>', 'No webhook (Slack/ntfy/phone): nogit notify --webhook <url>')))
    .line(u.c.dim(t('Mainīt: nogit notify on | off | errors', 'Change: nogit notify on | off | errors')))
    .print();
  return s;
}

module.exports = { createNotifier, getSettings, setSettings, passes, cli, desktopNotify };
