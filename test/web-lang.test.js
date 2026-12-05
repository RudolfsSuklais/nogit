'use strict';
// Language of the web side: the live panel (src/hub/public/index.html) and the join installers (src/hub/invite.js).
// English for everyone, Latvian for Latvian systems. Run: node test/web-lang.test.js
process.env.KOPA_TELEMETRY = '0';
process.env.KOPA_AI = 'off';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');
const invite = require('../src/hub/invite');

let failed = 0; let passed = 0;
function ok(cond, name, info) {
  if (cond) passed++; else failed++;
  console.log(`${cond ? '  ✓' : '  ✗'} ${name}${info ? `  (${info})` : ''}`);
}

// ---------------- panel dictionary ----------------
function suitePanel() {
  console.log('\n# panel: lv / en dictionary');
  const html = fs.readFileSync(path.join(__dirname, '..', 'src', 'hub', 'public', 'index.html'), 'utf8');
  const a = html.indexOf('// ---- i18n:start ----'), b = html.indexOf('// ---- i18n:end ----');
  ok(a > 0 && b > a, 'dictionary block found');
  const src = html.slice(a, b);
  // eslint-disable-next-line no-new-func
  const L = new Function(`const lvOne = (n) => n % 10 === 1 && n % 100 !== 11;\n${src}\nreturn L;`)();
  const lv = Object.keys(L.lv).sort(), en = Object.keys(L.en).sort();
  ok(JSON.stringify(lv) === JSON.stringify(en), 'lv and en have the same keys', lv.filter((k) => !en.includes(k)).concat(en.filter((k) => !lv.includes(k))).join(', '));
  const used = new Set();
  for (const m of html.matchAll(/\bt[r]?\('(\w+)'/g)) used.add(m[1]);
  for (const m of html.matchAll(/data-t(?:-html|-ph|-title|-aria)?="(\w+)"/g)) used.add(m[1]);
  const missing = [...used].filter((k) => !(k in L.en) || !(k in L.lv));
  ok(used.size > 100 && !missing.length, `every key used in the panel exists in both languages (${used.size} keys)`, missing.join(', '));
  const dash = Object.entries(L.en).filter(([, v]) => typeof v === 'string' && /[—–]/.test(v)).map(([k]) => k);
  ok(!dash.length, 'English copy has no em or en dashes', dash.join(', '));
  ok(L.en.mAuto === 'Team lead' && L.en.mAsk === 'Ask' && L.en.mLatest === 'Newest wins' && L.en.mOff === 'Off'
    && L.lv.mAuto === 'Vadītājs' && L.lv.mAsk === 'Pajautāt' && L.lv.mLatest === 'Jaunākais uzvar' && L.lv.mOff === 'Neko nedarīt', 'mode names');
  ok(L.en.files({ n: 1 }) === '1 file' && L.en.files({ n: 3 }) === '3 files' && L.lv.files({ n: 21 }) === '21 fails' && L.lv.files({ n: 3 }) === '3 faili' && L.lv.files({ n: 11 }) === '11 failu', 'plurals');
  ok(L.en.minAgo === '{n} min ago' && L.lv.minAgo === 'pirms {n} min', 'relative time');
  ok(/navigator\.language/.test(html) && /localStorage\.setItem\(LANG_KEY/.test(html) && /get\('lang'\)/.test(html) && /window\.__NOGIT_LANG/.test(html), 'language from ?lang, a saved choice, the hub setting (window.__NOGIT_LANG), then navigator.language');
}

// ---------------- installers ----------------
function suitePs() {
  console.log('\n# PowerShell installer');
  const ps = invite.psInstaller({ base: 'http://127.0.0.1:1', token: 'T', project: 'Mans Projekts', host: 'anna', name: 'janis' });
  const picks = [...ps.matchAll(/\(Pick \(T '([A-Za-z0-9+/=]+)'\) \(T '([A-Za-z0-9+/=]+)'\)\)/g)].map((m) => [m[1], m[2]].map((x) => Buffer.from(x, 'base64').toString('utf8')));
  ok(/^[\x00-\x7f]*$/.test(ps) && (ps.match(/\{/g) || []).length === (ps.match(/\}/g) || []).length, 'pure ASCII, braces balanced');
  ok(picks.length > 25 && picks.every(([l, e]) => l && e && l !== e), `every message has a Latvian and an English text (${picks.length})`);
  ok(picks.some(([l, e]) => l === ' · {0} aicina tevi uz „{1}”' && e === ' · {0} invited you to "{1}"') && picks.some(([, e]) => e === 'This link is no longer valid. Ask for a new one.'), 'sample texts');
  ok(/\(Get-Culture\)\.Name -like 'lv\*'/.test(ps) && /\$env:NOGIT_LANG/.test(ps) && /\$env:KOPA_LANG/.test(ps), 'language from Get-Culture, NOGIT_LANG / KOPA_LANG override');
  ok(!picks.some(([, e]) => /[—–]/.test(e)), 'English texts have no em or en dashes');
}

const run = (script, env) => new Promise((resolve) => {
  const child = spawn('bash', [], { env, stdio: ['pipe', 'pipe', 'pipe'] });
  let out = '';
  child.stdout.on('data', (d) => (out += d)); child.stderr.on('data', (d) => (out += d));
  child.on('close', (code) => resolve({ code, out, lines: out.split('\n').filter((l) => l.length) }));
  child.stdin.end(script);
});

async function suiteBash(tmp) {
  console.log('\n# bash installer: English unless the system is Latvian');
  if (process.platform === 'win32') { console.log('  (skipped on Windows)'); return; }
  const tarStage = path.join(tmp, 'stage');
  const bin = path.join(tmp, 'bin');
  const log = path.join(tmp, 'claude.log');
  for (const d of [path.join(tarStage, 'dist'), path.join(tarStage, '.claude-plugin'), bin]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(tarStage, '.claude-plugin', 'plugin.json'), '{"name":"kopa"}');
  fs.writeFileSync(path.join(tarStage, 'dist', 'kopa.cjs'), "if (process.argv[2] === 'join') console.log('Joined as ' + process.argv[process.argv.indexOf('--name') + 1]);\n");
  const tgz = path.join(tmp, 'kopa.tgz');
  spawnSync('tar', ['-czf', tgz, '-C', tarStage, '.']);
  fs.symlinkSync(process.execPath, path.join(bin, 'node'));
  fs.writeFileSync(path.join(bin, 'claude'), `#!/bin/bash\necho "$*" >> "${log}"\nif [ "$1 $2" = "plugin list" ]; then echo "kopa@kopa-tools"; fi\nexit 0\n`);
  fs.chmodSync(path.join(bin, 'claude'), 0o755);

  const hub = await require('../src/hub/server.js').start({ port: 0, data: path.join(tmp, 'data'), token: 'TL', project: 'Demo App', print: false, tarballPath: () => tgz });
  const base = `http://127.0.0.1:${hub.port}`;
  const sh = invite.bashInstaller({ base, token: 'TL', project: 'Demo App', host: 'anna', name: 'bob' });
  const envFor = (home, extra) => ({ HOME: home, PATH: `${bin}:/usr/bin:/bin`, KOPA_NO_CLAUDE: '1', ...extra });

  const homeEn = path.join(tmp, 'home-en'); fs.mkdirSync(homeEn);
  let r = await run(sh, envFor(homeEn, { LANG: 'en_US.UTF-8' }));
  ok(r.code === 0 && r.lines[0] === 'nogit · anna invited you to "demo-app"', 'English: header', r.lines[0]);
  ok(r.lines.some((l) => /^✓ Node\.js v\d+ and Claude Code found$/.test(l)) && r.lines.some((l) => /^✓ nogit downloaded/.test(l))
    && r.lines.some((l) => /^✓ Claude Code plugin enabled for this folder/.test(l)) && r.lines.includes('✓ Joined as bob'), 'English: steps', r.lines.slice(1, 5).join(' | '));
  ok(r.lines.includes('│ Done. The project is in ~/demo-app') && r.lines.includes('│ Next, run:') && r.lines.includes(`│   cd "${path.join(homeEn, 'demo-app')}" && claude`)
    && /trust this folder: answer Yes\.$/.test(r.lines[r.lines.length - 1]), 'English: summary with the same next command', r.lines.slice(-4).join(' / '));
  ok(!/[āčēģīķļņšūž„]/i.test(r.out), 'English: no Latvian left in the output');
  ok(fs.readFileSync(log, 'utf8').includes('plugin install kopa@kopa-tools --scope local'), 'same commands run');

  r = await run(sh, envFor(path.join(tmp, 'home-c'), { LANG: 'C.UTF-8' }));
  ok(r.code === 0 && r.lines[0].startsWith('nogit · '), 'LANG=C: English');
  const homeLv = path.join(tmp, 'home-lv'); fs.mkdirSync(homeLv);
  r = await run(sh, envFor(homeLv, { LANG: 'lv_LV.UTF-8' }));
  ok(r.code === 0 && r.lines.some((l) => l === 'kopa · anna aicina tevi uz „demo-app”') && r.lines.includes('│ Gatavs. Projekts ir mapē ~/demo-app'), 'LANG=lv_LV: Latvian', r.lines.find((l) => l.includes('anna')));
  r = await run(sh, envFor(homeLv, { LANG: 'en_US.UTF-8', LC_ALL: 'lv_LV.UTF-8' }));
  ok(r.lines.some((l) => l.startsWith('kopa · anna aicina tevi')), 'LC_ALL=lv wins over LANG');
  r = await run(sh, envFor(homeLv, { LANG: 'lv_LV.UTF-8', NOGIT_LANG: 'en' }));
  ok(r.lines.some((l) => l.startsWith('nogit · anna invited you')), 'NOGIT_LANG=en overrides a Latvian system');
  r = await run(sh, envFor(homeEn, { LANG: 'en_US.UTF-8', KOPA_LANG: 'lv' }));
  ok(r.lines.some((l) => l.startsWith('kopa · anna aicina tevi')), 'KOPA_LANG=lv overrides an English system');

  // failure texts
  const dead = sh.replace("local TOK='TL'", "local TOK='old'");
  r = await run(dead, envFor(path.join(tmp, 'home-dead'), { LANG: 'en_US.UTF-8' }));
  ok(r.code === 1 && r.out.includes('✗ This link is no longer valid. Ask for a new one.') && r.out.includes('Ask anna for a new link'), 'English: expired link', r.lines.slice(-2).join(' / '));
  r = await run(sh, { HOME: homeEn, PATH: `${path.join(tmp, 'nowhere')}:/usr/bin:/bin`, LANG: 'en_US.UTF-8' });
  ok(r.code === 1 && /✗ (Node\.js|Claude Code) not found\./.test(r.out) && /run the same command again\./.test(r.out), 'English: missing tool', r.lines.slice(-2).join(' / '));
  const syn = path.join(tmp, 'i.sh'); fs.writeFileSync(syn, sh);
  ok(spawnSync('bash', ['-n', syn]).status === 0, 'bash -n: syntax ok');
  await hub.close();
}

(async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nogit-weblang-'));
  try {
    suitePanel();
    suitePs();
    await suiteBash(tmp);
  } catch (e) { failed++; console.log('  ✗ crashed: ' + (e && e.stack)); }
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_) {}
  console.log(`\n${passed}/${passed + failed} passed`);
  process.exit(failed ? 1 : 0);
})();
