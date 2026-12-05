'use strict';
const { t } = require('../shared/lang');
// The safety net. After a change set closes, run ONE cheap check in the host's real project folder and
// say, in plain words, whether the app still works. No configuration: we detect the stack. On a break the
// change set is marked ✗ and the person who made it is told once, in human language, that it broke and
// that nogit can undo it.
//
// Speed is a rule (checks run after every prompt): at most one run at a time per project, the newest
// request wins, each run has a hard timeout, and we prefer the fastest signal we can find:
//   1. .nogit/checks.json  { "command": "...", "timeoutSec": 60, "paths": ["glob", ...] }
//   2. a "typecheck" script in package.json         (npm run typecheck)
//   3. a local TypeScript compiler + tsconfig.json  (tsc --noEmit)
//   4. "does the dev server start"                  (Next.js / Vite / a dev|start script / node <main>)
// If none of these fit (e.g. a teammate without node_modules) there is simply no badge — never a false alarm.
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
let picomatch = null;
try { picomatch = require('picomatch'); } catch (_) { picomatch = null; }

const DEFAULT_CMD_TIMEOUT_MS = Number(process.env.KOPA_CHECK_TIMEOUT_MS) || 60 * 1000;
const DEFAULT_DEV_TIMEOUT_MS = Number(process.env.KOPA_CHECK_DEV_MS) || 12 * 1000;
const READY_RE = /(ready in|compiled|listening on|local:\s+http|localhost:\d|server (?:running|started|listening)|vite\s+v|started server|waiting for file changes)/i;

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (_) { return null; }
}
function hasDep(pkg, name) {
  if (!pkg) return false;
  return !!((pkg.dependencies && pkg.dependencies[name]) || (pkg.devDependencies && pkg.devDependencies[name]));
}
function binExists(root, name) {
  const base = path.join(root, 'node_modules', '.bin', name);
  return fs.existsSync(base) || fs.existsSync(base + '.cmd') || fs.existsSync(base + '.CMD');
}
const npmCmd = () => (process.platform === 'win32' ? 'npm.cmd' : 'npm');

// What would we run for `root`? Pure (no side effects) so it is easy to test. Returns null when nothing fits.
// { kind: 'custom'|'typecheck'|'tsc'|'devstart', label, command, args, timeoutMs, dev:boolean, paths?:[globs], framework? }
function detectCheck(root) {
  if (!root) return null;
  const custom = readJson(path.join(root, '.nogit', 'checks.json'));
  if (custom && typeof custom.command === 'string' && custom.command.trim()) {
    return {
      kind: 'custom', label: t('tava pārbaude', 'your check'),
      command: custom.command.trim(), args: null, shell: true,
      timeoutMs: Number(custom.timeoutSec) > 0 ? Number(custom.timeoutSec) * 1000 : DEFAULT_CMD_TIMEOUT_MS,
      dev: false, paths: Array.isArray(custom.paths) ? custom.paths.filter((x) => typeof x === 'string') : null,
    };
  }
  const pkg = readJson(path.join(root, 'package.json'));
  const scripts = (pkg && pkg.scripts) || {};
  if (scripts.typecheck) {
    return { kind: 'typecheck', label: t('tipu pārbaude', 'type check'), command: npmCmd(), args: ['run', '--silent', 'typecheck'], timeoutMs: DEFAULT_CMD_TIMEOUT_MS, dev: false };
  }
  if (fs.existsSync(path.join(root, 'tsconfig.json')) && binExists(root, 'tsc')) {
    return { kind: 'tsc', label: t('tipu pārbaude', 'type check'), command: npmCmd(), args: ['exec', '--no', '--', 'tsc', '--noEmit'], timeoutMs: DEFAULT_CMD_TIMEOUT_MS, dev: false };
  }
  // "does the dev server start" — the universal fallback for vibe stacks
  const framework = hasDep(pkg, 'next') ? 'next' : hasDep(pkg, 'vite') ? 'vite' : null;
  let dev = null;
  if (scripts.dev) dev = { command: npmCmd(), args: ['run', '--silent', 'dev'] };
  else if (framework === 'next' && binExists(root, 'next')) dev = { command: npmCmd(), args: ['exec', '--no', '--', 'next', 'dev'] };
  else if (framework === 'vite' && binExists(root, 'vite')) dev = { command: npmCmd(), args: ['exec', '--no', '--', 'vite'] };
  else if (scripts.start) dev = { command: npmCmd(), args: ['run', '--silent', 'start'] };
  else if (pkg && pkg.main && fs.existsSync(path.join(root, pkg.main))) dev = { command: process.execPath, args: [pkg.main] };
  if (dev) {
    return { kind: 'devstart', label: t('vai lietotne startē', 'whether the app starts'), command: dev.command, args: dev.args, timeoutMs: DEFAULT_DEV_TIMEOUT_MS, dev: true, framework };
  }
  return null;
}

function killTree(child) {
  if (!child || child.killed || child.exitCode != null) return;
  try {
    if (process.platform === 'win32') spawn('taskkill', ['/pid', String(child.pid), '/t', '/f'], { windowsHide: true, stdio: 'ignore' });
    else process.kill(-child.pid, 'SIGKILL'); // whole process group (child was spawned detached)
  } catch (_) {
    try { child.kill('SIGKILL'); } catch (__) {}
  }
}

// Run the detected check once. Resolves { ok, kind, label, detail, startedMs } or { kind:'none' } when
// nothing fits or the project has no dependencies installed yet (then `ok` is null = no badge).
function runCheck(root, { log = () => {} } = {}) {
  return new Promise((resolve) => {
    const c = detectCheck(root);
    if (!c) return resolve({ kind: 'none', ok: null });
    // a check that needs dependencies but the folder has none: skip rather than fail
    if ((c.kind === 'tsc' || c.kind === 'devstart' || c.kind === 'typecheck') && !fs.existsSync(path.join(root, 'node_modules'))) {
      return resolve({ kind: 'none', ok: null, reason: 'no-node-modules' });
    }
    const t0 = Date.now();
    let child;
    try {
      child = spawn(c.command, c.args || [], {
        cwd: root, shell: c.shell || process.platform === 'win32', windowsHide: true,
        detached: process.platform !== 'win32', // own process group so a dev server and its children die together
        env: { ...process.env, FORCE_COLOR: '0', CI: '1', BROWSER: 'none' },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (e) { return resolve({ kind: c.kind, ok: null, detail: e.message }); }
    let out = '';
    let done = false;
    const finish = (r) => { if (done) return; done = true; clearTimeout(timer); resolve({ kind: c.kind, label: c.label, startedMs: Date.now() - t0, ...r }); };
    const grab = (d) => { out += d; if (out.length > 16000) out = out.slice(-16000); if (c.dev && READY_RE.test(out)) { killTree(child); finish({ ok: true, detail: null }); } };
    if (child.stdout) child.stdout.on('data', grab);
    if (child.stderr) child.stderr.on('data', grab);
    child.on('error', (e) => finish({ ok: null, detail: e.message }));
    child.on('exit', (code) => {
      if (c.dev) finish({ ok: code === 0 || code == null, detail: code ? lastLines(out) : null }); // a dev server that exits early (non-zero) is broken
      else finish({ ok: code === 0, detail: code === 0 ? null : lastLines(out) });
    });
    const timer = setTimeout(() => {
      killTree(child);
      // for a dev server, surviving to the timeout means it started fine; for a build/typecheck it means too slow
      if (c.dev) finish({ ok: true, detail: null });
      else finish({ ok: null, detail: t('pārbaude bija par lēnu', 'the check was too slow') });
    }, c.timeoutMs);
    if (timer.unref) timer.unref();
  });
}

function lastLines(s, n = 6) {
  return String(s || '').split(/\r?\n/).filter((l) => l.trim()).slice(-n).join('\n').slice(0, 600);
}

// A short, plain-English (or Latvian) line for the person whose change set it was.
function humanMessage(result, { page } = {}) {
  const where = page ? t(` (${page})`, ` (${page})`) : '';
  if (result.ok === false) return t(`Tava pēdējā izmaiņa salauza lietotni${where}. Varu to atsaukt vai pamēģināt salabot.`, `Your last change broke the app${where}. I can undo it or try to fix it.`);
  if (result.ok === true) return t('Lietotne joprojām strādā.', 'The app still works.');
  return null;
}

// Wire a project root to the hub: call runFor(meta) whenever a change set closes; it coalesces, runs the
// check, remembers the result per change set, and calls onResult(meta, result, { changed, firstBreak }).
// `changed` is true when works<->broke flipped since the last run (used to avoid spamming the same break).
function createChecks({ root, log = () => {}, onResult = () => {} }) {
  let running = false;
  let pending = null; // the newest meta waiting while a run is in flight
  let lastOk = null; // last ok value we reported (null/true/false)
  const bySeq = new Map(); // seq -> result

  async function cycle() {
    if (running) return;
    const meta = pending; pending = null;
    if (!meta) return;
    running = true;
    let result;
    try { result = await runCheck(root, { log }); }
    catch (e) { result = { kind: 'none', ok: null, detail: e.message }; }
    running = false;
    if (result.ok != null) {
      bySeq.set(meta.seq, { ok: result.ok, kind: result.kind, at: Date.now(), detail: result.detail || null });
      const firstBreak = result.ok === false && lastOk !== false;
      const changed = result.ok !== lastOk;
      lastOk = result.ok;
      try { onResult(meta, result, { changed, firstBreak }); } catch (e) { log('checks onResult: ' + e.message); }
    }
    if (pending) cycle();
  }

  return {
    // newest change set wins; a run already in flight finishes, then the newest pending one runs once
    runFor(meta) { if (!meta) return; pending = meta; cycle(); },
    resultFor(seq) { return bySeq.get(Number(seq)) || null; },
    lastOk: () => lastOk,
    detect: () => detectCheck(root),
    idle: async () => { while (running || pending) await new Promise((r) => setTimeout(r, 20)); },
  };
}

module.exports = { createChecks, detectCheck, runCheck, humanMessage, killTree };
