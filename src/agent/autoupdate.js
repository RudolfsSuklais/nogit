'use strict';
const { t } = require('../shared/lang');
// The machine agent keeps kopa up to date by itself, so nobody has to type update commands.
//
// Every SELF_UPDATE_MS (first check shortly after start) it:
//   1. asks Claude Code to refresh the kopa marketplace and update the plugin in each connected project
//      (`claude plugin marketplace update kopa-tools`, `claude plugin update kopa@kopa-tools --scope local`),
//   2. looks in the plugin cache for a kopa newer than itself and, when no session is in the middle of a
//      turn, hands over to it (`kopa agent --takeover`): the newer agent takes the port, restores the hub
//      and the projects, and keeps the tunnel address. Hooks, the hub and the coordinator all live in the
//      agent, so the new logic is live at once, without restarting Claude.
// Only an agent that itself runs from Claude Code's plugin cache does this (never a dev or test checkout).
const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const versionMod = require('./version');
const upgrade = require('./upgrade');
const home = require('./home');

const MARKETPLACE = 'kopa-tools';
const PLUGIN = 'kopa@kopa-tools';

function cacheDirOf(script) {
  // <...>/plugins/cache/kopa-tools/kopa/<version>/dist/kopa.cjs  ->  <...>/plugins/cache/kopa-tools/kopa
  if (!script || !/kopa\.cjs$/.test(script)) return null;
  const dir = path.dirname(path.dirname(path.dirname(path.resolve(script))));
  return /[\\/]plugins[\\/]cache[\\/]/.test(dir + path.sep) || process.env.KOPA_SELF_UPDATE_ANY_PATH ? dir : null;
}

// the newest kopa bundle in the cache: { script, version, built } or null
function newestInCache(dir) {
  let best = null;
  let names = [];
  try { names = fs.readdirSync(dir); } catch (_) { return null; }
  for (const n of names) {
    const script = path.join(dir, n, 'dist', 'kopa.cjs');
    const stamp = versionMod.readStamp(path.join(dir, n, 'dist', 'version.json'));
    if (!stamp || !fs.existsSync(script)) continue;
    if (!best || upgrade.cmp(stamp, best) > 0) best = { ...stamp, script };
  }
  return best;
}

function runClaude(args, cwd, timeoutMs = 120000) {
  const bin = process.env.KOPA_CLAUDE_BIN || 'claude';
  const isJs = /\.js$/.test(bin);
  return new Promise((resolve) => {
    execFile(isJs ? process.execPath : bin, isJs ? [bin, ...args] : args, {
      cwd, timeout: timeoutMs, windowsHide: true, shell: !isJs && process.platform === 'win32',
      env: { ...process.env, KOPA_COORDINATOR: '1', CLAUDE_CODE_PLUGIN_PREFER_HTTPS: process.env.CLAUDE_CODE_PLUGIN_PREFER_HTTPS || '1' },
    }, (err, stdout, stderr) => resolve({ ok: !err, out: String(stdout || '') + String(stderr || ''), err: err && err.message }));
  });
}

function start({ port, script, roots, busy, log }) {
  const every = Number(process.env.KOPA_SELF_UPDATE_MS) || 30 * 60 * 1000;
  const firstAfter = Number(process.env.KOPA_SELF_UPDATE_FIRST_MS) || 20 * 1000;
  const dir = cacheDirOf(script);
  if (process.env.KOPA_NO_SELF_UPDATE || !dir) return { stop() {}, checkNow: async () => null };
  const me = versionMod.info();
  let timer = null; let running = false; let stopped = false; let handedOver = false;

  async function check() {
    if (running || stopped || handedOver) return null;
    running = true;
    try {
      const rs = [...new Set((roots() || []).filter(Boolean))];
      if (rs.length) {
        const m = await runClaude(['plugin', 'marketplace', 'update', MARKETPLACE], rs[0]);
        if (!m.ok) log(t('pašatjaunināšana: marketplace update neizdevās', 'self-update: marketplace update failed') + ` (${(m.err || m.out).trim().slice(0, 160)})`);
        for (const r of rs) {
          const u = await runClaude(['plugin', 'update', PLUGIN, '--scope', 'local'], r);
          if (!u.ok) log(t(`pašatjaunināšana: plugin update ${r} neizdevās`, `self-update: plugin update ${r} failed`) + ` (${(u.err || u.out).trim().slice(0, 160)})`);
        }
      }
      const best = newestInCache(dir);
      if (!best || upgrade.cmp(best, me) <= 0) return null;
      // never in the middle of someone's turn: the hand-over drops the hub for about a second
      if (busy()) { log(t(`pašatjaunināšana: atrasts ${versionMod.label(best)}, gaidu, kamēr sesijas beidz gājienu`, `self-update: found ${versionMod.label(best)}, waiting for sessions to finish their turn`)); setTimeout(() => { check(); }, 15000).unref(); return null; }
      log(t(`pašatjaunināšana: ${versionMod.label(me)} → ${versionMod.label(best)}, nododu darbu jaunajam fona procesam`, `self-update: ${versionMod.label(me)} → ${versionMod.label(best)}, handing over to the new background process`));
      handedOver = home.spawnAgent(port, { script: best.script, takeover: true });
      if (!handedOver) log(t('pašatjaunināšana: jauno fona procesu neizdevās palaist', 'self-update: could not start the new background process'));
      return handedOver ? best : null;
    } catch (e) { log(t('pašatjaunināšanas kļūda: ', 'self-update error: ') + ((e && e.message) || e)); return null; }
    finally { running = false; }
  }
  const first = setTimeout(() => { check(); timer = setInterval(() => { check(); }, every); if (timer.unref) timer.unref(); }, firstAfter);
  if (first.unref) first.unref();
  return { stop() { stopped = true; clearTimeout(first); if (timer) clearInterval(timer); }, checkNow: check };
}

module.exports = { start, newestInCache, cacheDirOf };
