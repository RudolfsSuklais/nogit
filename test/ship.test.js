'use strict';
// nogit ship (src/agent/shipcli.js): build check gate, git capture, secret protection. Run: node test/ship.test.js
process.env.KOPA_TELEMETRY = '0';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { ship } = require('../src/agent/shipcli');

let failed = 0; let passed = 0;
function ok(cond, name, info) { if (cond) passed++; else failed++; console.log(`${cond ? '  ✓' : '  ✗'} ${name}${info ? `  (${info})` : ''}`); }
function tmp() { return fs.mkdtempSync(path.join(os.tmpdir(), 'kopa-ship-')); }
function write(root, rel, body) { const f = path.join(root, rel); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, body); return f; }
function checkJson(root, cmd) { write(root, '.nogit/checks.json', JSON.stringify({ command: cmd })); }
function gitFiles(root) { try { return execFileSync('git', ['ls-files'], { cwd: root, encoding: 'utf8' }).split('\n').filter(Boolean); } catch (_) { return []; } }

// capture the single JSON line ship prints with {json:true}
async function runShip(args) {
  const logs = []; const orig = console.log; console.log = (...a) => logs.push(a.join(' '));
  const prev = process.exitCode; process.exitCode = 0;
  try { await ship({ json: true, ...args }); } finally { console.log = orig; }
  const code = process.exitCode; process.exitCode = prev;
  const line = [...logs].reverse().find((l) => l.trim().startsWith('{')) || '{}';
  return { out: JSON.parse(line), code };
}

(async () => {
  console.log('\n# nogit ship');

  // broken app -> nothing shipped
  let r = tmp(); write(r, 'index.js', 'console.log(1)'); checkJson(r, 'exit 1');
  let s = await runShip({ cwd: r });
  ok(s.out.ok === false && s.out.reason === 'broken', 'broken app -> refuses to ship', s.out.reason);
  ok(!fs.existsSync(path.join(r, '.git')), 'broken app -> no git repo created');
  ok(s.code === 1, 'broken app -> non-zero exit code');

  // --force ships the broken app anyway
  r = tmp(); write(r, 'index.js', 'x'); checkJson(r, 'exit 1');
  s = await runShip({ cwd: r, force: true });
  ok(s.out.ok === true && s.out.committed === true, '--force ships the broken app', s.out.commit);

  // healthy app -> git init + commit
  r = tmp(); write(r, 'index.js', 'console.log(1)'); checkJson(r, 'exit 0');
  s = await runShip({ cwd: r });
  ok(s.out.ok === true && s.out.initialized === true && s.out.committed === true, 'healthy app -> git init + commit', s.out.commit);
  ok(!!s.out.commit, 'returns a commit hash');

  // secrets stay out of the commit
  r = tmp(); write(r, 'index.js', '1'); write(r, '.env', 'SECRET=1'); write(r, '.kopa/config.json', '{"token":"t"}'); checkJson(r, 'exit 0');
  s = await runShip({ cwd: r });
  const files = gitFiles(r);
  ok(!files.includes('.env') && !files.some((f) => f.startsWith('.kopa/')), 'never commits .env or .kopa secrets', files.join(','));

  // custom -m message
  r = tmp(); write(r, 'a.txt', 'hi'); checkJson(r, 'exit 0');
  await runShip({ cwd: r, m: 'my message' });
  const msg = execFileSync('git', ['log', '-1', '--pretty=%s'], { cwd: r, encoding: 'utf8' }).trim();
  ok(msg === 'my message', 'uses -m commit message', msg);

  // re-ship with no changes -> nothing new to commit
  s = await runShip({ cwd: r });
  ok(s.out.ok === true && s.out.committed === false, 're-ship with no changes -> nothing to commit');

  // no check configured (ok:null) -> still ships
  r = tmp(); write(r, 'readme.md', '# hi');
  s = await runShip({ cwd: r });
  ok(s.out.ok === true && s.out.committed === true, 'no build check -> still ships', s.out.check && String(s.out.check.ok));

  console.log(`\n${failed ? '✗' : '✓'} ship: ${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
