'use strict';
const { t } = require('../shared/lang');
// kopa init — connect the current project folder: .kopa/config.json + Claude Code HTTP hooks.
const fs = require('fs');
const net = require('net');
const path = require('path');
const { DEFAULT_HOOK_PORT, HOOK_PATH_PREFIX, randomToken } = require('../shared/protocol');
const { readConfig, writeConfig, httpBase, userError } = require('./config');

const HOOK_EVENTS = [
  ['SessionStart', false],
  ['UserPromptSubmit', false],
  ['PreToolUse', true],
  ['PostToolUse', true],
  ['Stop', false],
  ['SubagentStop', false],
  ['SessionEnd', false],
];

function portFree(port) {
  return new Promise((resolve) => {
    const s = net.createServer();
    s.once('error', () => resolve(false));
    s.listen(port, '127.0.0.1', () => s.close(() => resolve(true)));
  });
}

async function pickPort(start) {
  for (let p = start; p < start + 60; p++) if (await portFree(p)) return p;
  return start;
}

const KOPA_BIN = path.resolve(__dirname, '..', '..', 'bin', 'kopa.js');

// Is this hook entry one that kopa wrote (any version)?
function isKopaHook(h) {
  if (!h || typeof h !== 'object') return false;
  if (typeof h.url === 'string' && h.url.includes(HOOK_PATH_PREFIX)) return true;
  if (Array.isArray(h.args) && (h.args.includes('hook') || h.args.includes('wait')) && h.args.some((a) => /^kopa(\.js|\.cjs)?$/i.test(path.basename(String(a))))) return true;
  if (typeof h.command === 'string' && /kopa(\.js|\.cjs)?["']?\s+(hook|wait)(\s|$)/i.test(h.command)) return true;
  return false;
}

function mergeHooks(settings, port) {
  const out = settings && typeof settings === 'object' ? settings : {};
  out.hooks = out.hooks && typeof out.hooks === 'object' ? out.hooks : {};
  for (const [event, matcher] of HOOK_EVENTS) {
    const groups = Array.isArray(out.hooks[event]) ? out.hooks[event] : [];
    const kept = groups
      .map((g) => (g && Array.isArray(g.hooks) ? { ...g, hooks: g.hooks.filter((h) => !isKopaHook(h)) } : g))
      .filter((g) => g && (!Array.isArray(g.hooks) || g.hooks.length > 0));
    // SessionStart supports only command/mcp_tool hooks -> exec-form command (no shell; Windows/macOS/Linux)
    const hook = event === 'SessionStart'
      ? { type: 'command', command: process.execPath, args: [KOPA_BIN, 'hook', 'SessionStart', '--port', String(port)], timeout: 5 }
      : { type: 'http', url: `http://127.0.0.1:${port}${HOOK_PATH_PREFIX}${event}`, timeout: 3 };
    const ours = { hooks: [hook] };
    // idle wake: a background hook that wakes the stopped session when a teammate's message arrives
    if (event === 'Stop') ours.hooks.push({ type: 'command', command: process.execPath, args: [KOPA_BIN, 'wait', '--port', String(port)], asyncRewake: true, timeout: 43200 });
    if (matcher) ours.matcher = '*';
    kept.push(ours);
    out.hooks[event] = kept;
  }
  return out;
}

// Shared ignore file (synced to everyone) with a starter template.
function writeKopaignore(root) {
  const kopaignore = path.join(root, '.kopaignore');
  if (fs.existsSync(kopaignore)) return false;
  fs.writeFileSync(kopaignore, [
    t('# kopa: faili, ko NEsinhronizēt (glob, kā .gitignore). Noklusēti jau izlaisti: .git node_modules vendor dist build .next .env* *.log',
      '# nogit: files NOT to sync (globs, like .gitignore). Skipped by default: .git node_modules vendor dist build .next .env* *.log'),
    t('# Rinda ar ! sākumā atkal ieslēdz noklusēti izlaistu, piem. lai .env sinhronizētos:',
      '# A line starting with ! turns a default skip back on, e.g. to sync .env:'),
    '# !.env',
    '',
  ].join('\n'));
  return true;
}

// Plugin mode: hooks come from the plugin, so remove the entries `kopa init` wrote (they would fire twice).
function removeKopaHooks(root) {
  const file = path.join(root, '.claude', 'settings.local.json');
  let settings;
  try { settings = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (_) { return false; }
  if (!settings || typeof settings !== 'object' || !settings.hooks || typeof settings.hooks !== 'object') return false;
  let changed = false;
  for (const event of Object.keys(settings.hooks)) {
    const groups = settings.hooks[event];
    if (!Array.isArray(groups)) continue;
    const kept = [];
    for (const g of groups) {
      if (g && Array.isArray(g.hooks)) {
        const hooks = g.hooks.filter((h) => !isKopaHook(h));
        if (hooks.length !== g.hooks.length) changed = true;
        if (hooks.length) kept.push({ ...g, hooks });
      } else kept.push(g);
    }
    if (kept.length) settings.hooks[event] = kept; else delete settings.hooks[event];
  }
  if (!changed) return false;
  if (!Object.keys(settings.hooks).length) delete settings.hooks;
  fs.writeFileSync(file, JSON.stringify(settings, null, 2) + '\n');
  return true;
}

function ensureLines(file, lines) {
  let txt = '';
  try { txt = fs.readFileSync(file, 'utf8'); } catch (_) { return false; }
  const have = new Set(txt.split(/\r?\n/).map((l) => l.trim()));
  const add = lines.filter((l) => !have.has(l));
  if (!add.length) return false;
  fs.writeFileSync(file, txt + (txt.endsWith('\n') || !txt ? '' : '\n') + add.join('\n') + '\n');
  return true;
}

async function checkHub(hub, token) {
  try {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), 3000);
    const r = await fetch(`${httpBase(hub)}/api/state?token=${encodeURIComponent(token)}`, { signal: ac.signal });
    clearTimeout(timer);
    if (r.status === 401) return t('nepareizs token', 'wrong token');
    return r.ok ? 'ok' : `HTTP ${r.status}`;
  } catch (e) {
    return t('nav sasniedzams (', 'not reachable (') + (e.cause && e.cause.code || e.name || e.message) + ')';
  }
}

async function run(args = {}) {
  const root = path.resolve(args.root || process.cwd());
  const prev = readConfig(root) || {};
  const hub = args.hub || prev.hub;
  const token = args.token || prev.token;
  const user = String(args.name || args.user || prev.user || '').trim().toLowerCase();
  if (!hub || !token || !user || hub === true || token === true || user === 'true') {
    throw userError(t('Lietošana: kopa init --hub <url> --token <token> --name <tavs vārds>', 'Usage: kopa init --hub <url> --token <token> --name <your name>'));
  }
  try { new URL(hub); } catch (_) { throw userError(t('Nederīgs --hub URL: ', 'Invalid --hub URL: ') + hub); }
  if (!/^[a-z0-9._-]+$/i.test(user)) throw userError(t('--name drīkst saturēt tikai burtus bez garumzīmēm, ciparus, . _ -', '--name may only contain plain letters, digits, . _ -'));

  let hookPort;
  if (args['hook-port']) hookPort = Number(args['hook-port']);
  else if (prev.hookPort) hookPort = prev.hookPort;
  else hookPort = await pickPort(DEFAULT_HOOK_PORT);
  if (!Number.isInteger(hookPort) || hookPort < 1 || hookPort > 65535) throw userError(t('Nederīgs --hook-port', 'Invalid --hook-port'));

  const cfg = {
    hub: httpBase(hub),
    token: String(token),
    user,
    machine: prev.machine && prev.user === user ? prev.machine : `${user}-${randomToken(3)}`,
    hookPort,
  };
  const claimMode = args['claim-mode'] || prev.claimMode;
  if (claimMode === 'ask' || claimMode === 'info') cfg.claimMode = claimMode;
  writeConfig(root, cfg);

  // Claude Code hooks -> .claude/settings.local.json (merge, never clobber)
  const claudeDir = path.join(root, '.claude');
  const settingsFile = path.join(claudeDir, 'settings.local.json');
  fs.mkdirSync(claudeDir, { recursive: true });
  let settings = {};
  if (fs.existsSync(settingsFile)) {
    const raw = fs.readFileSync(settingsFile, 'utf8');
    try {
      settings = raw.trim() ? JSON.parse(raw) : {};
    } catch (e) {
      throw userError(t(`${settingsFile} nav derīgs JSON — izlabo to un palaid kopa init vēlreiz (${e.message})`, `${settingsFile} is not valid JSON: fix it and run kopa init again (${e.message})`));
    }
  }
  settings = mergeHooks(settings, hookPort);
  fs.writeFileSync(settingsFile, JSON.stringify(settings, null, 2) + '\n');

  // keep local-only files out of git, if the project uses git
  ensureLines(path.join(root, '.gitignore'), ['.kopa/', '.claude/settings.local.json']);

  writeKopaignore(root);

  if (args.quiet || args._quiet) return cfg;
  const hubState = await checkHub(cfg.hub, cfg.token);
  const lines = t([
    `✓ kopa pieslēgta: ${root}`,
    `  lietotājs: ${user} · mašīna: ${cfg.machine} · hook ports: ${hookPort}`,
    `  hub: ${cfg.hub} → ${hubState === 'ok' ? '✓ sasniedzams' : '⚠ ' + hubState}`,
    `  Claude Code hooks ierakstīti: .claude/settings.local.json`,
    '',
    'Tālāk:',
    '  1) šajā mapē palaid:   kopa up      (atstāj logu vaļā — tas sinhronizē failus un atbild hooks)',
    '  2) citā terminālī šeit: claude       (cik sesijas vajag; katra parādīsies live panelī)',
    '  Pirmajā reizē Claude Code pajautās, vai uzticies šai mapei: atbildi Jā (citādi kopa hooks nestrādā).',
    `  Live panelis: ${cfg.hub}/?token=${cfg.token}`,
    '',
  ].join('\n'), [
    `✓ nogit connected: ${root}`,
    `  user: ${user} · machine: ${cfg.machine} · hook port: ${hookPort}`,
    `  hub: ${cfg.hub} → ${hubState === 'ok' ? '✓ reachable' : '⚠ ' + hubState}`,
    `  Claude Code hooks written: .claude/settings.local.json`,
    '',
    'Next:',
    '  1) in this folder run:  kopa up      (keep the window open: it syncs files and answers hooks)',
    '  2) in another terminal: claude       (as many sessions as you need; each shows up in the live panel)',
    '  The first time, Claude Code asks whether you trust this folder: answer Yes (otherwise nogit hooks do not work).',
    `  Live panel: ${cfg.hub}/?token=${cfg.token}`,
    '',
  ].join('\n'));
  process.stdout.write(lines);
  return cfg;
}

module.exports = { run, mergeHooks, isKopaHook, writeKopaignore, removeKopaHooks, ensureLines };
