'use strict';
// The safety net (src/hub/checks.js): zero-setup detection of the check for common vibe stacks, running it,
// and the works<->broke transitions the hub uses to warn once. Run: node test/checks.test.js
process.env.KOPA_TELEMETRY = '0';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { detectCheck, runCheck, humanMessage, createChecks } = require('../src/hub/checks');

let failed = 0; let passed = 0;
function ok(cond, name, info) { if (cond) passed++; else failed++; console.log(`${cond ? '  ✓' : '  ✗'} ${name}${info ? `  (${info})` : ''}`); }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function tmp() { return fs.mkdtempSync(path.join(os.tmpdir(), 'kopa-check-')); }
function write(root, rel, body) { const f = path.join(root, rel); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, body); return f; }
function pkg(root, obj) { write(root, 'package.json', JSON.stringify(obj, null, 2)); }
// a fake node_modules/.bin/<name> so binExists() is true without installing anything
function bin(root, name) { write(root, path.join('node_modules', '.bin', name), '#!/bin/sh\n'); if (!fs.existsSync(path.join(root, 'node_modules', '.pkg'))) write(root, 'node_modules/.pkg', 'x'); }

function suiteDetect() {
  console.log('\n# detection (zero setup)');

  let r = tmp(); pkg(r, { name: 'a' });
  ok(detectCheck(r) === null, 'nothing to check -> no badge');

  r = tmp(); pkg(r, { name: 'a', dependencies: { next: '14.0.0', react: '18' } }); bin(r, 'next');
  let d = detectCheck(r);
  ok(d && d.kind === 'devstart' && d.framework === 'next' && d.dev === true, 'Next.js-like -> dev server start', d && `${d.kind}/${d.framework}`);

  r = tmp(); pkg(r, { name: 'a', devDependencies: { vite: '5.0.0' } }); bin(r, 'vite');
  d = detectCheck(r);
  ok(d && d.kind === 'devstart' && d.framework === 'vite', 'Vite-like -> dev server start', d && `${d.kind}/${d.framework}`);

  r = tmp(); pkg(r, { name: 'a', scripts: { dev: 'next dev' }, dependencies: { next: '14' } });
  d = detectCheck(r);
  ok(d && d.kind === 'devstart' && /run/.test(d.args.join(' ')) && d.args.includes('dev'), 'a dev script is used for the start check');

  r = tmp(); pkg(r, { name: 'a', scripts: { typecheck: 'tsc --noEmit' } });
  d = detectCheck(r);
  ok(d && d.kind === 'typecheck' && d.dev === false, 'typecheck script -> type check (preferred, fast)');

  r = tmp(); pkg(r, { name: 'a' }); write(r, 'tsconfig.json', '{}'); bin(r, 'tsc');
  d = detectCheck(r);
  ok(d && d.kind === 'tsc' && d.args.join(' ').includes('--noEmit'), 'tsconfig + local tsc -> tsc --noEmit');

  r = tmp(); pkg(r, { name: 'a', scripts: { typecheck: 'tsc' }, dependencies: { next: '14' } });
  ok(detectCheck(r).kind === 'typecheck', 'typecheck beats the dev-start fallback');

  r = tmp(); write(r, '.nogit/checks.json', JSON.stringify({ command: 'npm run verify', timeoutSec: 30 })); pkg(r, { scripts: { typecheck: 'tsc' } });
  d = detectCheck(r);
  ok(d && d.kind === 'custom' && d.command === 'npm run verify' && d.timeoutMs === 30000, '.nogit/checks.json wins over everything');
}

async function suiteRun() {
  console.log('\n# running the check');

  let r = tmp(); write(r, '.nogit/checks.json', JSON.stringify({ command: 'node -e "process.exit(0)"' }));
  let res = await runCheck(r);
  ok(res.ok === true && res.kind === 'custom', 'a passing custom check -> works', JSON.stringify(res).slice(0, 80));
  ok(humanMessage(res) === 'The app still works.', 'human message for works');

  r = tmp(); write(r, '.nogit/checks.json', JSON.stringify({ command: 'node -e "console.error(\'boom\');process.exit(1)"' }));
  res = await runCheck(r);
  ok(res.ok === false, 'a failing custom check -> broke', JSON.stringify(res).slice(0, 80));
  ok(/broke the app/.test(humanMessage(res)) && /undo/.test(humanMessage(res)), 'human message for a break mentions undo', humanMessage(res));

  r = tmp(); pkg(r, { name: 'a', scripts: { typecheck: 'tsc --noEmit' } }); // typecheck detected, but no node_modules
  res = await runCheck(r);
  ok(res.ok === null && res.kind === 'none', 'a check that needs deps but there is no node_modules -> skipped, no false alarm', JSON.stringify(res));

  r = tmp();
  res = await runCheck(r);
  ok(res.kind === 'none' && res.ok === null, 'nothing to check -> no result');

  // a dev-server-like process that stays up and prints a ready line is "works"; one that exits non-zero is broke
  r = tmp(); write(r, '.nogit/checks.json', JSON.stringify({ command: 'node -e "console.log(\'Local: http://localhost:3000\'); setInterval(()=>{},1000)"', timeoutSec: 5 }));
  // custom checks are not treated as dev servers, so this one hits the timeout (too slow) -> ok:null, not a crash
  res = await runCheck(r);
  ok(res.ok === null, 'a custom check that never exits -> too slow, not a crash');
}

async function suiteCoalesce() {
  console.log('\n# createChecks: coalesce + warn once');
  const r = tmp();
  const cfg = path.join(r, '.nogit', 'checks.json');
  write(r, '.nogit/checks.json', JSON.stringify({ command: 'node -e "process.exit(0)"' }));
  const results = [];
  const c = createChecks({ root: r, onResult: (meta, res, info) => results.push({ seq: meta.seq, ok: res.ok, ...info }) });

  c.runFor({ seq: 1 });
  await c.idle();
  ok(results.length === 1 && results[0].ok === true, 'first run reported works');

  // now make it fail and run again: a fresh break, works->broke flip
  fs.writeFileSync(cfg, JSON.stringify({ command: 'node -e "process.exit(1)"' }));
  c.runFor({ seq: 2 });
  await c.idle();
  const last = results[results.length - 1];
  ok(last && last.seq === 2 && last.ok === false && last.firstBreak === true && last.changed === true, 'the break is reported once as a fresh break', JSON.stringify(last));
  ok(c.resultFor(2) && c.resultFor(2).ok === false, 'the result is remembered per change set');

  // newest-wins coalescing: fire several quickly, only runs settle, newest seq is reported last
  fs.writeFileSync(cfg, JSON.stringify({ command: 'node -e "process.exit(0)"' }));
  const before = results.length;
  c.runFor({ seq: 3 }); c.runFor({ seq: 4 }); c.runFor({ seq: 5 });
  await c.idle();
  const after = results.slice(before);
  ok(after.length >= 1 && after.length <= 2 && after[after.length - 1].seq === 5, 'bursts coalesce; the newest change set is the one that settles', after.map((x) => x.seq).join(','));
}

(async () => {
  suiteDetect();
  await suiteRun();
  await suiteCoalesce();
  console.log(`\n${passed}/${passed + failed} passed`);
  process.exit(failed ? 1 : 0);
})();
