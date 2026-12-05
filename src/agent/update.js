'use strict';
const { t } = require('../shared/lang');
// nogit update — replace the installed plugin copy (~/.kopa/plugin) with the latest build from GitHub.
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const https = require('https');
const { spawnSync } = require('child_process');
const home = require('./home');
const ui = require('./ui');
const versionMod = require('./version');
const upgrade = require('./upgrade');
const { userError } = require('./config');

const TEAM_LINE = t('Visiem komandā vajag vienu versiju: katram jāpalaiž /nogit:update arī savā datorā.', 'Everyone on the team needs the same version: each person runs /nogit:update on their own computer too.');

// The agent that is running right now must not be older than the newest kopa on this machine: the copy in
// ~/.kopa/plugin (`stamp`, just installed) or this very CLI, whichever is newer. An older agent is replaced
// (hub, projects and the public address stay); an agent that is not running is not started.
async function refreshAgent(target, stamp) {
  try {
    const self = versionMod.info();
    const script = path.join(target, 'dist', 'kopa.cjs');
    const fromTarget = !!(stamp && fs.existsSync(script) && upgrade.cmp(stamp, self) > 0);
    return await require('./ctl').freshAgent({ spawn: false, budgetMs: 8000, want: fromTarget ? stamp : self, script: fromTarget ? script : undefined });
  } catch (_) { return { running: false, agent: null, replaced: null, failed: false }; }
}
function agentLines(u, result, fa) {
  if (fa.replaced) {
    result.agent = { from: fa.replaced.from, to: fa.replaced.to };
    u.ok(`${t('Fona process', 'Background process')}: ${upgrade.notice(fa.replaced.from, fa.replaced.to)}`);
  } else if (fa.failed) {
    result.agentStale = true;
    u.warn(t('Fona process vēl darbojas ar veco versiju: ieraksti /nogit:stop un atver Claude no jauna.', 'The background process still runs the old version: type /nogit:stop and open Claude again.'));
  }
}

const DEFAULT_URL = 'https://github.com/RudolfsSuklais/nogit/archive/refs/heads/main.tar.gz';

function download(url, dest, { timeoutMs = 30000, redirects = 5 } = {}) {
  return new Promise((resolve, reject) => {
    let u;
    try { u = new URL(url); } catch (_) { return reject(userError(t('Nederīga atjauninājuma adrese: ', 'Invalid update address: ') + url)); }
    const mod = u.protocol === 'http:' ? http : https;
    const req = mod.get(u, { headers: { 'user-agent': 'kopa-update', accept: '*/*' } }, (res) => {
      if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location) {
        res.resume();
        if (redirects <= 0) return reject(userError(t('Pārāk daudz pāradresāciju, lejupielādējot atjauninājumu.', 'Too many redirects while downloading the update.')));
        return resolve(download(new URL(res.headers.location, u).toString(), dest, { timeoutMs, redirects: redirects - 1 }));
      }
      if (res.statusCode !== 200) { res.resume(); return reject(userError(t('Atjauninājumu neizdevās lejupielādēt', 'Could not download the update') + ` (HTTP ${res.statusCode}).`)); }
      const f = fs.createWriteStream(dest);
      res.pipe(f);
      f.on('finish', () => f.close(() => resolve(dest)));
      f.on('error', reject);
      res.on('error', reject);
    });
    req.setTimeout(timeoutMs, () => req.destroy(userError(t('Atjauninājuma lejupielāde aizņēma pārāk ilgu laiku (nav interneta?).', 'The update download took too long (no internet?).'))));
    req.on('error', (e) => reject(e.userFacing ? e : userError(t('Atjauninājumu neizdevās lejupielādēt', 'Could not download the update') + ` (${e.code || e.message}).`)));
  });
}

// The archive is either the repo (…/plugin/dist/kopa.cjs) or the plugin folder itself.
function findPlugin(dir) {
  const ok = (p) => fs.existsSync(path.join(p, 'dist', 'kopa.cjs')) && fs.existsSync(path.join(p, '.claude-plugin', 'plugin.json'));
  const cands = [dir, path.join(dir, 'plugin')];
  try {
    for (const d of fs.readdirSync(dir, { withFileTypes: true })) {
      if (d.isDirectory()) cands.push(path.join(dir, d.name), path.join(dir, d.name, 'plugin'));
    }
  } catch (_) {}
  return cands.find(ok) || null;
}

async function run(args = {}) {
  const u = ui.make();
  const target = path.join(home.kopaHome(), 'plugin');
  const self = process.argv[1] ? path.resolve(process.argv[1]) : '';
  const before = versionMod.readStamp(path.join(target, 'dist', 'version.json')) || (self.startsWith(target + path.sep) ? versionMod.info() : null);
  const result = { ok: true, target, before, after: null, updated: false };
  const finish = (text) => { process.stdout.write(args.json ? JSON.stringify(result, null, 2) + '\n' : String(text)); return result; };

  // installed straight from a GitHub marketplace: Claude Code keeps that copy current by itself
  if (!args.force && !fs.existsSync(path.join(target, 'dist', 'kopa.cjs'))) {
    result.managed = true;
    u.head(t('atjaunināšana', 'update'))
      .line(t('Šis spraudnis ir instalēts no kataloga. Atjaunini to ar šīm komandām:', 'This plugin was installed from a marketplace. Update it with these commands:'))
      .line('  claude plugin marketplace update nogit-tools')
      .line('  claude plugin update nogit@nogit-tools --scope local')
      .line('')
      .line(u.c.dim(t('Ja agrāk instalēji veco kopa versiju, pārej uz nogit:', 'If you installed the old kopa version before, switch to nogit:')))
      .line(u.c.dim('  claude plugin uninstall kopa'))
      .line(u.c.dim('  claude plugin marketplace remove kopa-tools'))
      .line(u.c.dim('  claude plugin marketplace add RudolfsSuklais/nogit'))
      .line(u.c.dim('  claude plugin install nogit@nogit-tools --scope local'))
      .line(u.c.dim(`${t('Pašreizējā versija', 'Current version')}: ${versionMod.label()}`));
    // an agent left over from an older plugin version is replaced by this one right away
    agentLines(u, result, await refreshAgent(target, null));
    u.line(u.c.dim(TEAM_LINE));
    return finish(u);
  }

  const url = (typeof args.url === 'string' && args.url) || process.env.KOPA_UPDATE_URL || DEFAULT_URL;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kopa-update-'));
  try {
    const tgz = await download(url, path.join(tmp, 'kopa.tgz'));
    const ex = path.join(tmp, 'x');
    fs.mkdirSync(ex);
    const tr = spawnSync('tar', ['-xzf', tgz, '-C', ex], { windowsHide: true, timeout: 60000 });
    if (tr.error || tr.status !== 0) throw userError(t('Arhīvu neizdevās atpakot (vajag komandu tar).', 'Could not unpack the archive (the tar command is needed).'));
    const src = findPlugin(ex);
    if (!src) throw userError(t('Lejupielādētajā arhīvā nav kopa spraudņa (trūkst plugin/dist/kopa.cjs).', 'The downloaded archive has no nogit plugin (plugin/dist/kopa.cjs is missing).'));
    const after = versionMod.readStamp(path.join(src, 'dist', 'version.json'));
    result.after = after;
    if (!args.force && before && after && before.version === after.version && before.built === after.built) {
      result.current = true;
      u.head(t('atjaunināšana', 'update')).ok(`${t('Tev jau ir jaunākā versija', 'You already have the latest version')}: ${versionMod.label(after)}`);
      // the files are current, but the agent may still be one that an older version started
      agentLines(u, result, await refreshAgent(target, after));
      if (result.agent) u.line(u.c.dim(TEAM_LINE));
      return finish(u);
    }
    // the bundle is a plain file, not locked by the running agent: new files first, then the agent is replaced
    // by the new version (hub, projects and the public address stay; an agent that is not running stays off)
    fs.mkdirSync(target, { recursive: true });
    fs.cpSync(src, target, { recursive: true, force: true });
    result.updated = true;
    u.head(t('atjaunināšana', 'update')).ok(`${t('Atjaunināts', 'Updated')}${before ? `: ${versionMod.label(before)} → ` : ': '}${after ? versionMod.label(after) : t('jaunākā versija', 'latest version')}`);
    agentLines(u, result, await refreshAgent(target, after || versionMod.readStamp(path.join(target, 'dist', 'version.json'))));
    u.line(t('Aizver un atver Claude sesijas, lai ielādētu jauno versiju.', 'Close and reopen your Claude sessions to load the new version.'));
    u.line(u.c.dim(TEAM_LINE));
    return finish(u);
  } finally {
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_) {}
  }
}

module.exports = { run, findPlugin, DEFAULT_URL };
