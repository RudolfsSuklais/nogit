'use strict';
// Builds the installable plugin: plugin/dist/kopa.cjs + plugin/dist/public/index.html.
const fs = require('fs');
const path = require('path');
const esbuild = require('esbuild');
const root = path.resolve(__dirname, '..');
// The plugin is built in place (plugin/dist is committed, so the repo is installable as a marketplace).
const out = path.join(root, 'plugin');
fs.rmSync(path.join(out, 'dist'), { recursive: true, force: true });
fs.mkdirSync(path.join(out, 'dist', 'public'), { recursive: true });
esbuild.buildSync({
  entryPoints: [path.join(root, 'bin', 'kopa.js')],
  outfile: path.join(out, 'dist', 'kopa.cjs'),
  bundle: true, platform: 'node', format: 'cjs', target: 'node18',
  external: ['fsevents', 'bufferutil', 'utf-8-validate'],
  logLevel: 'warning', legalComments: 'none',
});
fs.copyFileSync(path.join(root, 'src', 'hub', 'public', 'index.html'), path.join(out, 'dist', 'public', 'index.html'));
// build stamp: `kopa status|doctor|update` show it, and `kopa update` compares it
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
const stamp = { version: pkg.version, built: process.env.KOPA_BUILD_STAMP || new Date().toISOString().replace(/\.\d+Z$/, 'Z') };
fs.writeFileSync(path.join(out, 'dist', 'version.json'), JSON.stringify(stamp, null, 2) + '\n');
const kb = (f) => Math.round(fs.statSync(f).size / 1024) + ' KB';
console.log('built', out, '| kopa.cjs', kb(path.join(out, 'dist', 'kopa.cjs')), '|', stamp.version, stamp.built);
// keep the plugin manifest version in step with package.json
{
  const mf = path.join(out, '.claude-plugin', 'plugin.json');
  const j = JSON.parse(fs.readFileSync(mf, 'utf8'));
  const v = require(path.join(root, 'package.json')).version;
  if (j.version !== v) { j.version = v; fs.writeFileSync(mf, JSON.stringify(j, null, 2) + '\n'); }
}
