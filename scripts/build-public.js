'use strict';
// Builds the PUBLIC distribution: a built-only, obfuscated plugin for the public repo (RudolfsSuklais/nogit).
// The source stays in this private repo; only the result of this script is published.
//
//   node scripts/build-public.js            -> writes ../nogit-public
//   node scripts/build-public.js <out-dir>
//
// Output: <out>/.claude-plugin/marketplace.json, <out>/plugin/** (manifest, hooks, skills, obfuscated dist),
// <out>/README.md. No src, tests, SPEC.md, scripts, package.json or Latvian docs.
const fs = require('fs');
const path = require('path');
const O = require('javascript-obfuscator');

const root = path.resolve(__dirname, '..');
const out = path.resolve(process.argv[2] || path.join(root, '..', 'nogit-public'));
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
const REPO = process.env.NOGIT_REPO || 'RudolfsSuklais/nogit';

// 1. a fresh clean build of the plugin
require('child_process').execFileSync(process.execPath, [path.join(root, 'scripts', 'build-plugin.js')], { stdio: 'ignore', env: process.env });

// 2. assemble the output tree from the freshly built plugin
fs.rmSync(out, { recursive: true, force: true });
const copy = (from, to) => { fs.mkdirSync(path.dirname(to), { recursive: true }); fs.copyFileSync(from, to); };
const walk = (dir, base = dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
  const p = path.join(dir, e.name);
  return e.isDirectory() ? walk(p, base) : [path.relative(base, p)];
});
const pluginSrc = path.join(root, 'plugin');
for (const rel of walk(pluginSrc)) copy(path.join(pluginSrc, rel), path.join(out, 'plugin', rel));

// 3. obfuscate the one bundle (identifier mangling + string array; no property renaming, no logic change)
const bundle = path.join(out, 'plugin', 'dist', 'kopa.cjs');
const code = fs.readFileSync(bundle, 'utf8');
const res = O.obfuscate(code, {
  compact: true, target: 'node', identifierNamesGenerator: 'mangled',
  renameGlobals: false, renameProperties: false,
  stringArray: true, stringArrayThreshold: 0.7, stringArrayEncoding: ['base64'], stringArrayRotate: true, stringArrayShuffle: true,
  controlFlowFlattening: false, deadCodeInjection: false, selfDefending: false, debugProtection: false, simplify: true,
});
let obf = res.getObfuscatedCode();
const banner = '// nogit ' + pkg.version + ' — compiled bundle. Source is not public.\n';
// a shebang is only valid on line 1, so the banner goes after it
obf = /^#!/.test(obf) ? obf.replace(/^(#![^\n]*\n)/, '$1' + banner) : banner + obf;
fs.writeFileSync(bundle, obf);

// 4. English-only plugin manifest
{
  const mf = path.join(out, 'plugin', '.claude-plugin', 'plugin.json');
  const j = JSON.parse(fs.readFileSync(mf, 'utf8'));
  j.name = 'nogit';
  j.description = 'Several Claude Code sessions, yours or your teammates, on one project folder at once: live file sync, a team lead agent that resolves overlaps, change sets with undo. A free Claude Code plugin.';
  fs.writeFileSync(mf, JSON.stringify(j, null, 2) + '\n');
}

// 5. marketplace at the repo root: the plugin lives in ./plugin of this same repo
fs.rmSync(path.join(out, 'plugin', '.claude-plugin', 'marketplace.json'), { force: true });
fs.mkdirSync(path.join(out, '.claude-plugin'), { recursive: true });
fs.writeFileSync(path.join(out, '.claude-plugin', 'marketplace.json'), JSON.stringify({
  name: 'nogit-tools',
  description: 'nogit: a free Claude Code plugin for building one project together, live',
  owner: { name: 'Rudolfs Suklais' },
  plugins: [{ name: 'nogit', source: './plugin', description: 'Build one project together, live: instant file sync, automatic merges, change sets with undo, and a warning when two sessions are about to do the same thing. A free Claude Code plugin.' }],
}, null, 2) + '\n');

// 6. README with the public install line
let readme = fs.readFileSync(path.join(root, 'README.md'), 'utf8');
readme = readme.replace(/RudolfsSuklais\/kopa/g, REPO).replace(/\n*Latvian docs:.*$/m, '').trimEnd() + '\n';
fs.writeFileSync(path.join(out, 'README.md'), readme);
fs.writeFileSync(path.join(out, '.gitignore'), 'node_modules/\n');

// 7. docs referenced by the README (the panel screenshot)
const panel = path.join(root, 'docs', 'panel.png');
if (fs.existsSync(panel)) copy(panel, path.join(out, 'docs', 'panel.png'));

const kb = (f) => Math.round(fs.statSync(f).size / 1024) + ' KB';
console.log('public build ->', out, '| kopa.cjs', kb(bundle), '| version', pkg.version, '| repo', REPO);
