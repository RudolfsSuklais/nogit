'use strict';
process.env.KOPA_LANG = 'lv';
process.env.KOPA_TELEMETRY = '0'; // tests never send usage numbers (test/telemetry.test.js covers it)
// Change sets, undo and git commits, end to end: a real hub, two real agents, a real git repository.
// Run: node test/changesets.test.js
const fs = require('fs');
const os = require('os');
const path = require('path');
const net = require('net');
const { execFileSync } = require('child_process');

let failed = 0; let total = 0;
function ok(cond, name, extra) { total++; if (!cond) failed++; console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${extra ? '  (' + extra + ')' : ''}`); }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, timeout = 5000) { const t0 = Date.now(); while (Date.now() - t0 < timeout) { let v; try { v = await fn(); } catch (_) { v = null; } if (v) return v; await sleep(20); } return null; }
function freePort() { return new Promise((res) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)); }); }); }
const hasGit = (() => { try { execFileSync('git', ['--version'], { stdio: 'ignore' }); return true; } catch (_) { return false; } })();

async function main() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kopa-cs-'));
  Object.assign(process.env, { KOPA_AI: 'off', KOPA_HOME: path.join(tmp, 'home'), KOPA_MANUAL_IDLE_MS: '300', KOPA_NO_TRACE: '' });
  fs.mkdirSync(process.env.KOPA_HOME, { recursive: true });
  const A = path.join(tmp, 'anna'); const B = path.join(tmp, 'janis');
  fs.mkdirSync(A, { recursive: true }); fs.mkdirSync(B, { recursive: true });
  const PAGE = ['<h1>Veikals</h1>', '<p>pirmā rinda</p>', '<p>otrā rinda</p>', '<p>trešā rinda</p>', '<p>ceturtā rinda</p>', '<button>Pirkt</button>', ''].join('\n');
  fs.writeFileSync(path.join(A, 'index.html'), PAGE);
  fs.writeFileSync(path.join(A, '.gitignore'), 'secret.txt\nnode_modules\n');
  const git = (...a) => execFileSync('git', ['-C', A, ...a], { encoding: 'utf8' }).trim();
  if (hasGit) {
    git('init', '-q'); git('config', 'user.name', 'Anna Test'); git('config', 'user.email', 'anna@example.test');
    git('add', '-A'); git('commit', '-q', '-m', 'initial');
  }
  const head0 = hasGit ? git('rev-parse', 'HEAD') : null;

  const hub = await require('../src/hub/server.js').start({ port: await freePort(), data: path.join(tmp, 'hub'), token: 't', project: 'cs', print: false, gitRoot: A, changesetCloseMs: 150 });
  const hubUrl = `http://127.0.0.1:${hub.port}`;
  const init = require('../src/agent/init.js');
  const daemon = require('../src/agent/daemon.js');
  const cwd0 = process.cwd();
  process.chdir(A); await init.run({ _: [], hub: hubUrl, token: 't', name: 'anna', 'hook-port': String(await freePort()) });
  process.chdir(B); await init.run({ _: [], hub: hubUrl, token: 't', name: 'janis', 'hook-port': String(await freePort()) });
  process.chdir(cwd0);
  const dA = await daemon.start({ root: A, print: false });
  const dB = await daemon.start({ root: B, print: false });
  await waitFor(() => fs.existsSync(path.join(B, 'index.html')));
  const api = async (p, method = 'GET', body) => (await fetch(hubUrl + p, { method, headers: { 'x-kopa-token': 't', 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined })).json();
  const sets = async () => (await api('/api/changesets?n=100')).changesets;
  const read = (root, f = 'index.html') => { try { return fs.readFileSync(path.join(root, f), 'utf8'); } catch (_) { return null; } };
  const both = (pred, f = 'index.html') => waitFor(() => pred(read(A, f)) && pred(read(B, f)));

  function session(d, root, sid) {
    const hook = async (ev, extra) => (await d.handleHook(ev, { session_id: sid, cwd: root, hook_event_name: ev, ...extra })) || {};
    const S = {};
    S.start = () => hook('SessionStart', { source: 'startup' });
    S.prompt = (text) => hook('UserPromptSubmit', { prompt: text });
    S.stop = () => hook('Stop', {});
    S.edit = async (file, fn) => { // Edit tool
      const fp = path.join(root, file);
      await hook('PreToolUse', { tool_name: 'Edit', tool_input: { file_path: fp } });
      fs.writeFileSync(fp, fn(read(root, file) || ''));
      await hook('PostToolUse', { tool_name: 'Edit', tool_input: { file_path: fp }, tool_response: {} });
    };
    S.shell = async (file, fn) => { // sed -i through Bash: the hook never learns which file
      const cmd = `cd "${root}" && sed -i 's/x/y/' ${file}`;
      await hook('PreToolUse', { tool_name: 'Bash', tool_input: { command: cmd } });
      fs.writeFileSync(path.join(root, file), fn(read(root, file) || ''));
      await sleep(250); // the command runs for a moment; the watcher sees the file meanwhile
      await hook('PostToolUse', { tool_name: 'Bash', tool_input: { command: cmd }, tool_response: {} });
    };
    S.turn = async (text, work) => { await S.prompt(text); await work(); await sleep(350); await S.stop(); await sleep(450); };
    return S;
  }
  const anna = session(dA, A, 'sa'); const janis = session(dB, B, 'sb');
  await anna.start(); await janis.start();
  await sleep(200);

  console.log('\n# one prompt = one change set');
  await anna.turn('nomaini virsrakstu uz Acme veikals', () => anna.edit('index.html', (t) => t.replace('<h1>Veikals</h1>', '<h1>Acme veikals</h1>')));
  let list = await waitFor(async () => { const l = await sets(); return l.length >= 1 && l[0].status === 'closed' ? l : null; });
  const s1 = list && list[0];
  ok(!!s1 && s1.user === 'anna' && /^anna#/.test(s1.label || '') && s1.prompt === 'nomaini virsrakstu uz Acme veikals' && s1.files.length === 1 && s1.files[0].path === 'index.html',
    'the set has the author, the session, the prompt and the file', s1 && JSON.stringify({ seq: s1.seq, label: s1.label, files: s1.files.map((f) => f.path) }));
  ok(await both((t) => t && t.includes('Acme veikals')), 'the change reached both machines');

  console.log('\n# a shell edit (sed -i) is attributed to the session that ran it');
  await janis.turn('pārsauc pogu par Pasūtīt', () => janis.shell('index.html', (t) => t.replace('<button>Pirkt</button>', '<button>Pasūtīt</button>')));
  list = await waitFor(async () => { const l = await sets(); return l.length >= 2 && l[0].status === 'closed' ? l : null; });
  const s2 = list && list[0];
  ok(!!s2 && s2.kind === 'session' && s2.user === 'janis' && /^janis#/.test(s2.label || '') && s2.prompt === 'pārsauc pogu par Pasūtīt', 'janis\' sed edit is his session\'s set, with his prompt', s2 && `${s2.kind} ${s2.label} "${s2.prompt}"`);

  console.log('\n# undo takes out one session\'s edit and keeps the other person\'s later edit');
  await anna.turn('pirmo rindu uz ANNA', () => anna.edit('index.html', (t) => t.replace('pirmā rinda', 'ANNA rinda')));
  await janis.turn('ceturto rindu uz JANIS', () => janis.edit('index.html', (t) => t.replace('ceturtā rinda', 'JANIS rinda')));
  list = await waitFor(async () => { const l = await sets(); return l.length >= 4 && l[0].status === 'closed' ? l : null; });
  const sAnna = list.find((x) => x.prompt === 'pirmo rindu uz ANNA');
  ok(await both((t) => t && t.includes('ANNA rinda') && t.includes('JANIS rinda')), 'both edits are in the file on both machines');
  let u = await api('/api/changesets/undo', 'POST', { seq: sAnna.seq, from: 'janis' });
  ok(u.ok && u.done.length === 1 && !u.kept.length, 'undo of anna\'s set succeeds', JSON.stringify(u));
  ok(await both((t) => t && t.includes('pirmā rinda') && !t.includes('ANNA rinda') && t.includes('JANIS rinda')), 'anna\'s line is back, janis\' later line is untouched, on both machines');
  list = await waitFor(async () => { const l = await sets(); return l[0].kind === 'undo' && l[0].status === 'closed' ? l : null; });
  ok(!!list && list[0].undoOf === sAnna.seq && list.find((x) => x.seq === sAnna.seq).undone, 'the undo is its own set, and the original is marked as undone');
  u = await api('/api/changesets/undo', 'POST', { seq: sAnna.seq, from: 'janis' });
  ok(!!u.error && /jau ir atcelta/.test(u.error), 'a set cannot be undone twice', u.error);
  const note = dA.hooks.sessions.get('sa').inbox.find((x) => /undid your change set/.test(x.text || ''));
  ok(!!note && note.quiet === true, 'anna\'s session is told (quietly) that janis took her change out');

  console.log('\n# undo refuses to guess when someone changed the same lines afterwards');
  await anna.turn('otro rindu uz A2', () => anna.edit('index.html', (t) => t.replace('otrā rinda', 'A2')));
  await janis.turn('otro rindu uz J2', () => janis.edit('index.html', (t) => t.replace('A2', 'J2')));
  list = await waitFor(async () => { const l = await sets(); return l[0].prompt === 'otro rindu uz J2' && l[0].status === 'closed' ? l : null; });
  const sA2 = list.find((x) => x.prompt === 'otro rindu uz A2');
  u = await api('/api/changesets/undo', 'POST', { seq: sA2.seq, from: 'anna' });
  ok(u.ok && !u.done.length && u.kept.length === 1 && /tās pašas rindas/.test(u.kept[0].why), 'nothing is undone, the file is reported as kept', JSON.stringify(u.kept));
  ok(read(A).includes('J2') && read(B).includes('J2'), 'janis\' version stays');

  console.log('\n# a created file is deleted again by undo; `kopa undo` without a number takes your own newest set');
  await anna.turn('izveido piezimes.txt', () => anna.edit('piezimes.txt', () => 'piezīmes\n'));
  ok(await both((t) => t === 'piezīmes\n', 'piezimes.txt'), 'the new file is on both machines');
  await waitFor(async () => { const l = await sets(); return l[0].prompt === 'izveido piezimes.txt' && l[0].status === 'closed'; });
  const chunks = []; const w0 = process.stdout.write.bind(process.stdout); const e0 = process.stderr.write.bind(process.stderr);
  const capture = async (fn) => { chunks.length = 0; process.stdout.write = (c) => { chunks.push(String(c)); return true; }; process.stderr.write = (c) => { chunks.push(String(c)); return true; }; try { await fn(); } finally { process.stdout.write = w0; process.stderr.write = e0; } return chunks.join(''); };
  const logcli = require('../src/agent/logcli.js');
  // a number given exactly as the skill does it: through bin/kopa.js (real 00:34: `undo 2` undid #1)
  const sJ = (await sets()).find((x) => x.prompt === 'ceturto rindu uz JANIS');
  const { execFile } = require('child_process'); // async: the hub runs in this process
  const cli = await new Promise((r) => execFile(process.execPath, [path.join(__dirname, '..', 'bin', 'kopa.js'), 'undo', String(sJ.seq)], { cwd: A, env: process.env, encoding: 'utf8' }, (e, stdout, stderr) => r({ stdout, stderr })));
  ok(new RegExp(`Atcelta kopa #${sJ.seq} \\(janis#1\\)`).test(cli.stdout), '`kopa undo <n>` undoes exactly set n', (cli.stdout + cli.stderr).trim().split('\n')[0]);
  ok(await both((t) => t && t.includes('ceturtā rinda') && !t.includes('JANIS rinda')), 'janis\' line is gone on both machines');
  let out = await capture(() => logcli.undo({ _: [], cwd: A }));
  ok(/Atcelta kopa #\d+ \(anna#1\): piezimes\.txt/.test(out), '`kopa undo` in anna\'s folder undoes her newest set', out.trim().split('\n')[0]);
  ok(await both((t) => t === null, 'piezimes.txt'), 'the created file is gone on both machines');

  console.log('\n# an edit made by hand (no session) is a set too');
  await sleep(2700); // well after janis' last turn ended
  fs.writeFileSync(path.join(B, 'index.html'), read(B).replace('trešā rinda', 'ar roku'));
  list = await waitFor(async () => { const l = await sets(); return l[0].kind === 'manual' && l[0].status === 'closed' ? l : null; }, 6000);
  ok(!!list && list[0].user === 'janis' && !list[0].label, 'janis\' manual edit is a "by hand" set', list && `${list[0].kind} ${list[0].user}`);

  console.log('\n# kopa log');
  out = await capture(() => logcli.log({ _: [], cwd: B, n: 30 }));
  ok(/nogit log · \d+ izmaiņu kopas/.test(out) && /anna#1\s+"nomaini virsrakstu uz Acme veikals"/.test(out) && /janis#1\s+"pārsauc pogu par Pasūtīt"/.test(out) && /ATCELTA \(janis\)/.test(out) && /labots ar roku/.test(out) && /atcelta kopa #/.test(out),
    'the log lists sets with author, prompt, state and files');
  if (process.env.SHOW) console.log(out);

  if (hasGit) {
    console.log('\n# git: one commit per set on kopa/live, nothing else in the repository moves');
    await sleep(600);
    const commits = await waitFor(() => { try { const l = git('log', '--format=%an|%ae|%s', 'kopa/live').split('\n'); return l.length >= 11 ? l : null; } catch (_) { return null; } }, 6000);
    ok(!!commits, 'the branch kopa/live exists and has a commit per set', commits ? commits.length + ' commits' : 'no branch');
    if (process.env.SHOW && commits) console.log(commits.join('\n'));
    ok(!!commits && commits.includes('Anna Test|anna@example.test|nomaini virsrakstu uz Acme veikals'), 'anna\'s commit carries her git name, her e-mail and the prompt as the message');
    ok(!!commits && commits.some((l) => /^janis\|janis@kopa\.invalid\|pārsauc pogu par Pasūtīt$/.test(l) || /\|pārsauc pogu par Pasūtīt$/.test(l)), 'janis\' commit carries his prompt');
    ok(!!commits && commits.some((l) => /\|Atcelta kopa #\d+$/.test(l)), 'an undo is a commit too');
    ok(git('rev-parse', 'HEAD') === head0 && git('rev-parse', '--abbrev-ref', 'HEAD') !== 'kopa/live', 'HEAD and the checked-out branch did not move');
    let staged = 'x';
    try { execFileSync('git', ['-C', A, 'diff', '--cached', '--quiet']); staged = ''; } catch (_) {}
    ok(staged === '', 'the index is untouched (nothing staged)');
    await waitFor(() => read(A) === read(B));
    const tip = git('show', 'kopa/live:index.html');
    ok(tip + '\n' === read(A) || tip === read(A), 'the tip of kopa/live holds the file exactly as the shared project has it');
    // ignored files never get committed
    await anna.turn('ieraksti noslēpumu', () => anna.edit('secret.txt', () => 'parole\n'));
    await sleep(700);
    let inTree = true;
    try { git('cat-file', '-e', 'kopa/live:secret.txt'); } catch (_) { inTree = false; }
    ok(!inTree, 'a file ignored by .gitignore is not committed');
  } else console.log('SKIP  git checks (git not available)');

  console.log('\n# go back to here (restore): three prompts and a teammate change in between');
  // anna makes a change; then janis adds a new file; then anna makes two more changes
  const append = (line) => (txt) => txt.replace(/\n*$/, '\n') + line + '\n';
  await anna.turn('pievieno MARK1', () => anna.edit('index.html', append('<p>MARK1</p>')));
  const l1 = await waitFor(async () => { const l = await sets(); return l.length && l[0].status === 'closed' && read(A).includes('MARK1') ? l : null; });
  const backTo = l1[0].seq; // go back to right after this one
  const afterP1 = read(A); // how index.html looks right after anna's first prompt
  await janis.turn('pievieno par-mums lapu', () => janis.edit('about.html', () => '<h1>Par mums</h1>\n'));
  await both((x) => x != null, 'about.html');
  await anna.turn('pievieno MARK2', () => anna.edit('index.html', append('<p>MARK2</p>')));
  await anna.turn('pievieno MARK3', () => anna.edit('index.html', append('<p>MARK3</p>')));
  await waitFor(() => read(A).includes('MARK2') && read(A).includes('MARK3'));
  ok(read(A).includes('MARK2') && read(A).includes('MARK3'), 'before going back: all three changes are present');

  const r = await api('/api/changesets/restore', 'POST', { seq: backTo, from: 'anna' });
  ok(r && r.ok && r.count >= 3, 'restore undid every later change set (3: teammate + two more)', r && 'count=' + r.count);
  await waitFor(() => read(A) === afterP1 && read(B) === afterP1);
  ok(read(A) === afterP1, 'index.html is back to exactly how it was right after the first prompt');
  ok(read(A).includes('MARK1') && !read(A).includes('MARK2') && !read(A).includes('MARK3'), 'the first change stayed, the later two are gone');
  await waitFor(() => read(A, 'about.html') == null);
  ok(read(A, 'about.html') == null, "the teammate's later new file was taken back out too");
  const after = await sets();
  ok(after.filter((x) => x.kind !== 'undo' && !x.undone && x.status === 'closed' && x.seq > backTo).length === 0, 'no later change set is left standing');

  await dA.close(); await dB.close(); await hub.close();
  // persisted: a fresh hub on the same data still knows the sets
  const hub2 = await require('../src/hub/server.js').start({ port: await freePort(), data: path.join(tmp, 'hub'), token: 't', project: 'cs', print: false });
  const again = (await (await fetch(`http://127.0.0.1:${hub2.port}/api/changesets?n=100`, { headers: { 'x-kopa-token': 't' } })).json()).changesets;
  ok(again.length >= 9 && again.some((x) => x.prompt === 'nomaini virsrakstu uz Acme veikals'), 'change sets survive a hub restart', again.length + ' sets');
  await hub2.close();
  console.log(`\n${total - failed}/${total} passed`);
  process.exit(failed ? 1 : 0);
}
main().catch((e) => { console.error(e); process.exit(1); });
