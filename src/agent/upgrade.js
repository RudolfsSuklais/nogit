'use strict';
// Stale-agent detection and replacement.
// The machine agent outlives plugin updates: Claude Code installs a new plugin version into a new folder,
// but the agent started by the old version keeps the port, so none of the new hook or hub code would run.
// Any caller that is NEWER than the running agent (SessionStart hook, start/join/status/update) replaces it:
// it spawns `kopa agent --takeover` from its own script, and that new agent asks the old one to stop
// (keeping the tunnel), takes the port and restores hub + projects from agent.json.
// Never a downgrade: an agent that is the same or newer is left alone, so two plugin versions on one
// machine cannot restart each other in turns.
// Core modules only: loaded by the SessionStart hook shim.
const home = require('./home');
const versionMod = require('./version');
const { t } = require('../shared/lang');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function nums(v) {
  return String(v == null ? '' : v).split(/[.+-]/).slice(0, 3).map((x) => parseInt(x, 10) || 0).concat([0, 0, 0]).slice(0, 3);
}

// Order of two {version, built}: < 0 when a is older than b, 0 when they are the same, > 0 when a is newer.
// The build time only breaks a tie between equal versions, and only when both sides have one
// (a copy running from source has none and is never "newer" than a bundle of the same version).
function cmp(a, b) {
  const x = nums(a && a.version);
  const y = nums(b && b.version);
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] < y[i] ? -1 : 1;
  const ta = a && a.built ? Date.parse(a.built) : NaN;
  const tb = b && b.built ? Date.parse(b.built) : NaN;
  if (Number.isNaN(ta) || Number.isNaN(tb) || ta === tb) return 0;
  return ta < tb ? -1 : 1;
}

const pick = (v) => ({ version: v && v.version ? String(v.version) : '?', built: (v && v.built) || null });

// "kopa atjaunināts 0.2.2 → 0.2.5" (same version, newer build: the build times tell them apart)
function notice(from, to) {
  const a = pick(from);
  const b = pick(to);
  if (a.version === '?') return t(`kopa atjaunināts uz ${b.version}`, `nogit updated to ${b.version}`);
  if (a.version !== b.version) return t(`kopa atjaunināts ${a.version} → ${b.version}`, `nogit updated ${a.version} → ${b.version}`);
  return t(`kopa atjaunināts ${versionMod.label(a)} → ${versionMod.label(b)}`, `nogit updated ${versionMod.label(a)} → ${versionMod.label(b)}`);
}

// Make sure the agent on `port` is not older than `want` (default: this very code).
//   running   an agent answers on the port when we return
//   agent     its last ping reply ({version, built, pid, ...}) or null
//   replaced  {from, to} when an older agent was replaced (by us or by a parallel caller), else null
//   failed    an older agent is still there (nothing is broken: callers go on with it)
// Never throws and never takes much longer than budgetMs.
async function ensureCurrent(port, { budgetMs = 5000, want, script, spawnIfDown = true, who = 'cli' } = {}) {
  const res = { running: false, agent: null, replaced: null, failed: false };
  const t0 = Date.now();
  const left = () => budgetMs - (Date.now() - t0);
  try {
    want = pick(want || versionMod.info());
    const cur = await home.pingInfo(port, Math.max(150, Math.min(700, budgetMs)));
    if (!cur) {
      if (!spawnIfDown) return res;
      if (script) {
        if (!home.spawnAgent(port, { script })) return res;
        while (left() > 0 && !res.agent) { await sleep(80); res.agent = await home.pingInfo(port, 400); }
      } else if (await home.ensureAgent(port, Math.max(500, left()))) {
        res.agent = await home.pingInfo(port, 400);
      }
      res.running = !!res.agent;
      return res;
    }
    res.running = true;
    res.agent = cur;
    if (cmp(want, cur) <= 0) return res; // same or newer: never downgrade
    if (process.env.KOPA_NO_AUTO_UPGRADE) return res;
    if (left() < 500) { res.failed = true; home.logLine(who, t(`fona process ${versionMod.label(pick(cur))} ir vecāks par ${versionMod.label(want)}, bet nomaiņai nepietiek laika`, `background process ${versionMod.label(pick(cur))} is older than ${versionMod.label(want)}, but there is no time left to replace it`)); return res; }
    home.logLine(who, t(`fona process ${versionMod.label(pick(cur))} (pid ${cur.pid}) ir vecāks par ${versionMod.label(want)}: nomainu`, `background process ${versionMod.label(pick(cur))} (pid ${cur.pid}) is older than ${versionMod.label(want)}: replacing it`));
    if (!home.spawnAgent(port, { script, takeover: true })) { res.failed = true; home.logLine(who, t('jauno fona procesu neizdevās palaist', 'could not start the new background process')); return res; }
    let fresh = null;
    while (left() > 0) {
      await sleep(60);
      const info = await home.pingInfo(port, 300);
      if (!info) { res.running = false; continue; }
      res.running = true;
      res.agent = info;
      if (cmp(info, want) >= 0) {
        fresh = info;
        if (info.ready !== false) break; // ready:false = still restoring hub and projects
      }
    }
    if (fresh) {
      res.replaced = { from: pick(cur), to: pick(fresh) };
      home.logLine(who, notice(cur, fresh));
    } else {
      res.failed = true;
      home.logLine(who, t(`fona procesu neizdevās nomainīt ${Math.round(budgetMs / 100) / 10} s laikā; turpinu ar ${res.agent ? versionMod.label(pick(res.agent)) : 'neko'}`, `could not replace the background process within ${Math.round(budgetMs / 100) / 10} s; going on with ${res.agent ? versionMod.label(pick(res.agent)) : 'nothing'}`));
    }
    return res;
  } catch (e) {
    home.logLine(who, t('nomaiņas kļūda: ', 'replace error: ') + ((e && e.message) || e));
    res.failed = true;
    return res;
  }
}

module.exports = { cmp, notice, pick, ensureCurrent };
