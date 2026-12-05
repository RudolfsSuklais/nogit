'use strict';
const { t } = require('../shared/lang');
// nogit ship [-m "message"] [--force] [--json]
// The exit from nogit: run the build check one last time, then capture the current project in git (init if
// needed) with one commit, so the work can leave nogit and go to GitHub or a deploy. Refuses to ship a
// broken app unless --force. Never commits the .kopa config or .env secrets.
const path = require('path');
const fs = require('fs');
const { execFileSync } = require('child_process');
const home = require('./home');
const { runCheck } = require('../hub/checks');

function rootOf(args) {
  return path.resolve(args.cwd && args.cwd !== true ? String(args.cwd) : process.cwd());
}
function git(root, gitArgs, extra = {}) {
  return String(execFileSync('git', gitArgs, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], ...extra }) || '').trim();
}
function hasGit() {
  try { execFileSync('git', ['--version'], { stdio: 'ignore' }); return true; } catch (_) { return false; }
}
function commit(root, msg) {
  // fall back to a local identity if the machine has none, so ship never dies on a missing git config
  try { git(root, ['commit', '-m', msg, '--no-verify']); }
  catch (_) { git(root, ['-c', 'user.email=nogit@local', '-c', 'user.name=nogit', 'commit', '-m', msg, '--no-verify']); }
  return git(root, ['rev-parse', '--short', 'HEAD']);
}

// Keep secrets and junk out of the very first commit. Only create .gitignore when there is none; when one
// exists, append the two lines that protect secrets (.kopa config/token, .env) if they are missing.
function guardIgnores(root) {
  const p = path.join(root, '.gitignore');
  if (!fs.existsSync(p)) {
    fs.writeFileSync(p, ['node_modules/', '.kopa/', '.env', '.env.*', 'kopa-hub-data/', ''].join('\n'));
    return;
  }
  const cur = fs.readFileSync(p, 'utf8');
  const add = [];
  if (!/^\.kopa\/?\s*$/m.test(cur)) add.push('.kopa/');
  if (!/^\.env(\b|\*|\.)/m.test(cur)) add.push('.env', '.env.*');
  if (add.length) fs.appendFileSync(p, (cur.endsWith('\n') ? '' : '\n') + add.join('\n') + '\n');
}

async function ship(args = {}) {
  const root = rootOf(args);
  const json = !!args.json;
  const force = !!args.force || !!args.f;
  const out = { root };

  if (!json) console.log(t('Pārbaudu projektu pirms nosūtīšanas…', 'Checking the project before shipping…'));
  const check = await runCheck(root, { log: () => {} });
  out.check = { ok: check.ok, kind: check.kind };

  if (check.ok === false && !force) {
    out.ok = false; out.reason = 'broken'; out.detail = check.detail || null;
    process.exitCode = 1;
    if (json) return void console.log(JSON.stringify(out));
    console.log(t('Lietotne ir salūzusi, tāpēc neko nenosūtīju.', 'The app is broken, so nothing was shipped.'));
    if (check.detail) console.log('\n' + check.detail);
    console.log('\n' + t('Salabo to un mēģini vēlreiz, vai "nogit ship --force" lai nosūtītu tāpat.',
      'Fix it and try again, or "nogit ship --force" to ship anyway.'));
    process.exitCode = 1;
    return;
  }

  if (!hasGit()) {
    out.ok = false; out.reason = 'no-git';
    process.exitCode = 1;
    if (json) return void console.log(JSON.stringify(out));
    console.log(t('Nav atrasts git. Instalē to un mēģini vēlreiz.', 'git was not found. Install it and try again.'));
    process.exitCode = 1;
    return;
  }

  const fresh = !fs.existsSync(path.join(root, '.git'));
  if (fresh) git(root, ['init', '-q']);
  guardIgnores(root);
  git(root, ['add', '-A']);

  const dirty = git(root, ['status', '--porcelain']);
  let hash = null, committed = false;
  if (dirty) {
    const msg = (typeof args.message === 'string' && args.message) ||
      (typeof args.m === 'string' && args.m) ||
      t('Nosūtīts ar nogit', 'Shipped with nogit');
    hash = commit(root, msg);
    committed = true;
  } else {
    try { hash = git(root, ['rev-parse', '--short', 'HEAD']); } catch (_) { hash = null; }
  }
  out.initialized = fresh; out.committed = committed; out.commit = hash;

  try {
    const found = home.findProject(root);
    require('./telemetry').track('ship', { token: found && found.cfg && found.cfg.token });
  } catch (_) { /* telemetry is best-effort */ }

  let hasRemote = false;
  try { hasRemote = !!git(root, ['remote']); } catch (_) { /* ignore */ }
  out.ok = true; out.hasRemote = hasRemote;

  if (json) return void console.log(JSON.stringify(out));

  if (committed) console.log(t(`Nofiksēts git (${hash}).`, `Captured in git (${hash}).`));
  else console.log(t('Nekas jauns, ko fiksēt — projekts jau ir git.', 'Nothing new to capture — the project is already in git.'));
  if (check.ok === true) console.log(t('Build pārbaude: strādā.', 'Build check: passing.'));

  console.log('');
  if (hasRemote) {
    console.log(t('Nākamais solis:  git push', 'Next step:  git push'));
  } else {
    console.log(t('Lai aizsūtītu uz GitHub:', 'To send it to GitHub:'));
    console.log('  git remote add origin <url>');
    console.log('  git push -u origin HEAD');
  }
}

module.exports = { ship };
