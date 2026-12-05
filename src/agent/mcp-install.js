'use strict';
const { t } = require('../shared/lang');
// kopa mcp-install — add kopa as a local MCP server for the Claude desktop app (Cowork).
const fs = require('fs');
const os = require('os');
const path = require('path');
const { readConfig, findRoot, userError } = require('./config');
const home = require('./home');

function desktopConfigPath() {
  if (process.platform === 'win32') {
    const appData = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
    return path.join(appData, 'Claude', 'claude_desktop_config.json');
  }
  const home = process.env.HOME || os.homedir();
  if (process.platform === 'darwin') return path.join(home, 'Library', 'Application Support', 'Claude', 'claude_desktop_config.json');
  return path.join(home, '.config', 'Claude', 'claude_desktop_config.json');
}

function entryRoot(e) {
  if (!e || !Array.isArray(e.args)) return null;
  const i = e.args.indexOf('--root');
  return i >= 0 && e.args[i + 1] ? path.resolve(String(e.args[i + 1])) : null;
}

function isKopaEntry(e) {
  return !!(e && Array.isArray(e.args) && e.args.some((a) => /kopa(\.js)?$/i.test(path.basename(String(a)))) && e.args.includes('mcp'));
}

function safeName(s) {
  return String(s).toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '') || 'projekts';
}

async function run(args = {}) {
  const root = findRoot(args.root && args.root !== true ? path.resolve(String(args.root)) : process.cwd());
  if (!root || !readConfig(root)) throw userError(t('kopa mcp-install: nav atrasts .kopa/config.json — vispirms palaid kopa init šajā projekta mapē (vai norādi --root).', 'kopa mcp-install: .kopa/config.json not found. Run kopa init in this project folder first (or pass --root).'));
  const file = args.config && args.config !== true ? path.resolve(String(args.config)) : desktopConfigPath();
  // Running as the plugin's single-file bundle: plugin paths change with every update, so the desktop app
  // gets a stable copy in ~/.kopa. Otherwise reference the installed bin/kopa.js.
  let binPath = path.resolve(__dirname, '..', '..', 'bin', 'kopa.js');
  const self = process.argv[1] ? path.resolve(process.argv[1]) : '';
  if (/kopa\.cjs$/i.test(self)) {
    const stable = path.join(home.kopaHome(), 'kopa.cjs');
    if (self !== stable) {
      fs.mkdirSync(path.dirname(stable), { recursive: true });
      fs.copyFileSync(self, stable);
    }
    binPath = stable;
  }
  const entry = { command: process.execPath, args: [binPath, 'mcp', '--root', root] };

  let cfg = {};
  let backup = null;
  if (fs.existsSync(file)) {
    const raw = fs.readFileSync(file, 'utf8');
    try {
      cfg = raw.trim() ? JSON.parse(raw) : {};
    } catch (e) {
      throw userError(t(`${file} nav derīgs JSON — izlabo to vai izdzēs un palaid vēlreiz (${e.message})`, `${file} is not valid JSON: fix or delete it and run again (${e.message})`));
    }
    if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) cfg = {};
    backup = `${file}.bak-${Date.now()}`;
    fs.copyFileSync(file, backup);
  }
  const servers = cfg.mcpServers && typeof cfg.mcpServers === 'object' ? cfg.mcpServers : {};

  // drop older kopa entries for this same project (it becomes "kopa")
  for (const [name, e] of Object.entries(servers)) {
    if (name !== 'kopa' && /^kopa(-|$)/.test(name) && isKopaEntry(e) && entryRoot(e) === root) delete servers[name];
  }
  // keep a previous project's "kopa" as kopa-<folder>
  const prev = servers.kopa;
  if (prev && entryRoot(prev) && entryRoot(prev) !== root) {
    let name = 'kopa-' + safeName(path.basename(entryRoot(prev)));
    let i = 2;
    while (servers[name]) name = `kopa-${safeName(path.basename(entryRoot(prev)))}-${i++}`;
    servers[name] = prev;
  }
  servers.kopa = entry;
  cfg.mcpServers = servers;

  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(cfg, null, 2) + '\n');

  if (!args.quiet) {
    process.stdout.write([
      t('✓ kopa pievienota Claude desktop app MCP serveriem', '✓ nogit added to the Claude desktop app MCP servers'),
      t(`  konfigurācija: ${file}`, `  config: ${file}`),
      backup ? t(`  rezerves kopija: ${backup}`, `  backup: ${backup}`) : t('  (jauns konfigurācijas fails)', '  (new config file)'),
      t(`  projekts: ${root}`, `  project: ${root}`),
      '',
      t('Restartē Claude desktop app; Cowork redzēs rīkus kopa_*', 'Restart the Claude desktop app; Cowork will see the kopa_* tools'),
      (readConfig(root) || {}).mode === 'plugin' ? t('(kopa aģents palaižas pats; nekas papildus nav jādara)', '(the nogit agent starts by itself; nothing else to do)') : t('(kopa up šajā mapē jāatstāj palaists)', '(keep kopa up running in this folder)'),
      '',
      t('Ieraksts:', 'Entry:'),
      JSON.stringify({ mcpServers: { kopa: entry } }, null, 2),
      '',
    ].join('\n'));
  }
  return { file, backup, entry, servers: Object.keys(servers) };
}

module.exports = { run, desktopConfigPath };
