'use strict';
process.env.KOPA_LANG = 'lv';
process.env.KOPA_TELEMETRY = '0'; // tests never send usage numbers (test/telemetry.test.js covers it)
process.env.KOPA_CONFLICTS = process.env.KOPA_CONFLICTS || 'ask'; // these tests were written for the "ask" default; the team lead has its own test
// Plugin-mode runtime: machine agents (one per "computer") + in-process hub + CLI. Run: node test/machine.test.js
// Two agents (anna hosts, janis joins) as real detached processes, each with its own KOPA_HOME and port.
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { spawn, spawnSync } = require('child_process');

let failed = 0; let total = 0;
function ok(cond, name, extra) { total++; if (!cond) failed++; console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${extra ? '  ' + extra : ''}`); }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, timeout = 3000, step = 5) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeout) { try { const v = await fn(); if (v) return v; } catch (_) {} await sleep(step); }
  return null;
}
function freePort() { return new Promise((res) => { const s = http.createServer(); s.listen(0, () => { const p = s.address().port; s.close(() => res(p)); }); }); }
const keepAlive = new http.Agent({ keepAlive: true });
function req(port, method, p, body, headers) {
  return new Promise((res) => {
    const data = body == null ? null : Buffer.from(JSON.stringify(body));
    const t0 = process.hrtime.bigint();
    const h = Object.assign({}, headers);
    if (data) { h['content-type'] = 'application/json'; h['content-length'] = data.length; }
    const r = http.request({ host: '127.0.0.1', port, path: p, method, agent: keepAlive, headers: h }, (resp) => {
      let b = ''; resp.on('data', (c) => (b += c)); resp.on('end', () => {
        let j = null; try { j = b ? JSON.parse(b) : {}; } catch (_) { j = { _raw: b }; }
        res({ status: resp.statusCode, json: j, ms: Number(process.hrtime.bigint() - t0) / 1e6 });
      });
    });
    r.on('error', (e) => res({ status: 0, json: null, ms: 0, error: e.code }));
    r.end(data || undefined);
  });
}
const post = (port, p, body, headers) => req(port, 'POST', p, body, headers);
const read = (f) => { try { return fs.readFileSync(f, 'utf8'); } catch (_) { return null; } };
const pct = (arr, p) => { const s = [...arr].sort((a, b) => a - b); return s[Math.min(s.length - 1, Math.floor(s.length * p))]; };
const ctx = (r) => (r.json && r.json.hookSpecificOutput && r.json.hookSpecificOutput.additionalContext) || '';
const BIN = path.resolve(__dirname, '..', 'bin', 'kopa.js');

function cli(argv, env, { stdin, cwd } = {}) {
  return new Promise((resolve) => {
    const t0 = Date.now();
    const ch = spawn(process.execPath, [BIN, ...argv], { env, cwd: cwd || os.tmpdir() });
    let out = ''; let err = '';
    ch.stdout.on('data', (c) => (out += c)); ch.stderr.on('data', (c) => (err += c));
    ch.on('close', (code) => resolve({ code, out, err, ms: Date.now() - t0 }));
    ch.stdin.end(stdin || '');
  });
}

function startMockAI() {
  return new Promise((res) => {
    const srv = http.createServer((rq, resp) => {
      let b = ''; rq.on('data', (c) => (b += c)); rq.on('end', () => {
        let body = {}; try { body = JSON.parse(b); } catch (_) {}
        const lower = JSON.stringify(body).toLowerCase();
        let out;
        if (body.model === 'mock-merge') out = 'MERGED BY AI\n';
        else if (lower.includes('footer')) out = JSON.stringify({ task: 'Footeris', conflict: null });
        else if (lower.includes('dzelten') && lower.includes('sarkan')) out = JSON.stringify({ task: 'Poga dzeltena', conflict: { withKey: 'sess-r1', reason: 'Abi maina pogas krāsu.', suggestion: 'Vienojieties.' } });
        else if (lower.includes('sarkan')) out = JSON.stringify({ task: 'Poga sarkana', conflict: null });
        else out = JSON.stringify({ task: 'Cits darbs', conflict: null });
        setTimeout(() => {
          resp.writeHead(200, { 'content-type': 'application/json' });
          resp.end(JSON.stringify({ id: 'm', type: 'message', role: 'assistant', model: body.model, content: [{ type: 'text', text: out }], stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 } }));
        }, 120);
      });
    });
    srv.listen(0, '127.0.0.1', () => res(srv));
  });
}

const homes = [];
function killAgents() {
  for (const h of homes) {
    try { const pid = Number(fs.readFileSync(path.join(h, 'agent.pid'), 'utf8')); if (pid) process.kill(pid); } catch (_) {}
  }
}

async function main() {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'kopa-machine-')));
  const mock = await startMockAI();
  const baseEnv = Object.assign({}, process.env, {
    KOPA_AI: 'api', ANTHROPIC_API_KEY: 'test-key', ANTHROPIC_BASE_URL: `http://127.0.0.1:${mock.address().port}`,
    KOPA_AI_FAST_MODEL: 'mock-fast', KOPA_AI_MERGE_MODEL: 'mock-merge', KOPA_NO_TUNNEL: '1',
  });
  delete baseEnv.CLAUDE_PLUGIN_ROOT;
  const mk = async (name) => {
    const h = path.join(tmp, 'home-' + name); homes.push(h);
    return { home: h, port: await freePort(), env: Object.assign({}, baseEnv, { KOPA_HOME: h, KOPA_PORT: String(await freePort()) }) };
  };
  const R = await mk('anna'); R.port = Number(R.env.KOPA_PORT);
  const E = await mk('janis'); E.port = Number(E.env.KOPA_PORT);
  R.env.KOPA_HUB_PORT = String(await freePort());

  const A = path.join(tmp, 'anna-proj'); const B = path.join(tmp, 'janis-proj'); const X = path.join(tmp, 'not-kopa');
  fs.mkdirSync(path.join(A, 'src'), { recursive: true }); fs.mkdirSync(B); fs.mkdirSync(X);
  fs.writeFileSync(path.join(A, 'index.html'), '<button class="cta">Pirkt</button>\n');
  fs.writeFileSync(path.join(A, 'src', 'app.js'), 'l1\nl2\nl3\n');
  fs.writeFileSync(path.join(A, '.env'), 'SECRET=1\n');
  // leftovers of the classic `kopa init`: its hooks must be removed (the plugin provides hooks now)
  const init = require('../src/agent/init.js');
  fs.mkdirSync(path.join(A, '.claude'));
  const legacy = init.mergeHooks({ permissions: { allow: ['Bash(ls)'] }, hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'echo mine' }] }] } }, 4546);
  fs.writeFileSync(path.join(A, '.claude', 'settings.local.json'), JSON.stringify(legacy));

  // ---------- kopa start (auto-spawns the agent, hub in-process) ----------
  let r = await cli(['start', '--cwd', A, '--name', 'Ānna', '--partner', 'janis', '--no-tunnel'], R.env);
  const m = r.out.match(/Live panelis \(tev\):\n(\S+)\n/);
  const link = m && m[1];
  ok(r.code === 0 && !!link && /\/\?token=[0-9a-f]+$/.test(link), '`kopa start` spawns agent + hub, prints the link', `${r.ms} ms · ${link}`);
  const invite = `${link}&invite=janis`;
  ok(r.out.includes(`  Uzaicinājums otram (nosūti šo saiti):\n${invite}\n`) && r.out.trimEnd().endsWith(invite), 'invite link on its own line, nothing after it');
  ok(/^kopa · anna-proj\n {2}✓ Projekts palaists · tu esi anna · \d+ faili\n/.test(r.out) && r.out.trimEnd().split('\n').length <= 10 && !/\x1b\[/.test(r.out), 'start output: brand line, ≤ 10 lines, no colour codes when piped', '\n' + r.out);
  ok(/Publiskas adreses nav/.test(r.out), 'no tunnel -> says the link is LAN-only');
  const cfgA = JSON.parse(read(path.join(A, '.kopa', 'config.json')));
  ok(cfgA.mode === 'plugin' && cfgA.user === 'anna' && /^http:\/\/127\.0\.0\.1:\d+$/.test(cfgA.hub) && !cfgA.hookPort, 'project config is plugin-mode (name normalised)', JSON.stringify({ user: cfgA.user, hub: cfgA.hub }));
  const setA = JSON.parse(read(path.join(A, '.claude', 'settings.local.json')));
  ok(!JSON.stringify(setA).includes('kopa-hook') && !JSON.stringify(setA).includes('kopa.js') && setA.hooks.PreToolUse[0].hooks[0].command === 'echo mine' && setA.permissions.allow[0] === 'Bash(ls)',
    'old `kopa init` hooks removed from settings.local.json, the rest kept');
  const stR = JSON.parse(read(path.join(R.home, 'agent.json')));
  ok(stR.port === R.port && stR.name === 'anna' && stR.hub && stR.hub.token === cfgA.token && stR.projects.length === 1 && fs.existsSync(path.join(R.home, 'agent.pid')), 'agent.json + agent.pid written');
  r = await cli(['start', '--no-tunnel', '--json', '--cwd', path.join(A, 'src')], R.env);
  let j = JSON.parse(r.out);
  ok(j.link === link && j.root === A && j.role === 'host' && j.invite === `${link}&invite=partneris`, '`kopa start` again (from a sub-folder) is idempotent; default partner', `${r.ms} ms`);
  r = await cli(['link', '--cwd', A], R.env);
  ok(r.out.trim() === link, '`kopa link` prints just the link');

  // ---------- kopa join ----------
  r = await cli(['join', invite, '--cwd', B], E.env);
  const lastLine = r.out.trim().split('\n').pop();
  ok(r.code === 0 && /^Pieslēgts projektam anna-proj · \d+ fail[si] · tiešsaistē: anna$/.test(lastLine), '`kopa join <invite link>`: name from ?invite=, one-line summary last', `${r.ms} ms · ${lastLine}`);
  ok(JSON.parse(read(path.join(B, '.kopa', 'config.json'))).user === 'janis' && JSON.parse(read(path.join(B, '.kopa', 'config.json'))).hub === new URL(link).origin, 'extra query params ignored for the hub URL; user = janis');
  ok(read(path.join(B, 'index.html')) === '<button class="cta">Pirkt</button>\n' && read(path.join(B, 'src', 'app.js')) === 'l1\nl2\nl3\n', 'files arrived in the empty folder before join returned');
  ok(!fs.existsSync(path.join(B, '.env')) && !fs.existsSync(path.join(B, '.claude')), '.env / .claude not synced, no hooks written into the project');
  r = await cli(['join', 'http://127.0.0.1:9/?token=x', '--cwd', path.join(tmp, 'not-kopa')], E.env);
  ok(r.code === 1 && /Hub nav sasniedzams/.test(r.err) && !/at .*\.js/.test(r.err) && !fs.existsSync(path.join(X, '.kopa')), 'join with a dead link: clean error, nothing written');
  r = await cli(['join', link, '--cwd', os.homedir()], E.env);
  ok(r.code === 1 && /mājas mapi/.test(r.err), 'refuses to sync the home folder');

  // ---------- hooks routed by payload.cwd on the fixed port ----------
  const hubPort = Number(new URL(link).port); const token = new URL(link).searchParams.get('token');
  const hubState = async () => (await req(hubPort, 'GET', `/api/state?token=${token}`)).json.state;
  const base = (sid, dir, extra) => Object.assign({ session_id: sid, transcript_path: path.join(tmp, `${sid}.jsonl`), cwd: dir, permission_mode: 'default' }, extra);
  r = await post(R.port, '/kopa-hook/UserPromptSubmit', base('sess-r1', A, { hook_event_name: 'UserPromptSubmit', prompt: 'Uztaisi pogu index.html sarkanu' }));
  ok(r.status === 200 && /edit this project live/.test(ctx(r)), 'hook with cwd = project root -> routed, lazy briefing', `${r.ms.toFixed(1)} ms`);
  ok(/^kopa [\d.]+: pieslēgts projektam anna-proj · tiešsaistē: janis$/.test(r.json.systemMessage), 'first reply of a new session greets the human', r.json.systemMessage);
  r = await post(R.port, '/kopa-hook/PreToolUse', base('sess-r1', path.join(A, 'src'), { hook_event_name: 'PreToolUse', tool_name: 'Edit', tool_input: { file_path: path.join(A, 'src', 'app.js') } }));
  ok(r.status === 200 && !(r.json.hookSpecificOutput && r.json.hookSpecificOutput.permissionDecision), 'hook with cwd = sub-directory -> same project');
  const sR = await waitFor(async () => (await hubState()).sessions.find((s) => s.key === 'sess-r1' && s.task), 3000, 20);
  ok(!!sR && sR.user === 'anna' && sR.currentFile === 'src/app.js', 'session registered on the hub with AI task', sR ? `${sR.label}: ${sR.task} — ${sR.currentFile}` : '');

  await post(E.port, '/kopa-hook/UserPromptSubmit', base('sess-e1', B, { hook_event_name: 'UserPromptSubmit', prompt: 'Pogai index.html jābūt dzeltenai' }));
  let deny = null;
  await waitFor(async () => {
    const x = await post(E.port, '/kopa-hook/PreToolUse', base('sess-e1', B, { hook_event_name: 'PreToolUse', tool_name: 'Read', tool_input: { file_path: path.join(B, 'index.html') } }));
    if (x.json.hookSpecificOutput && x.json.hookSpecificOutput.permissionDecision === 'deny') { deny = x; return true; }
    return false;
  }, 3000, 25);
  ok(!!deny && /KOPA CONFLICT: anna#1/.test(deny.json.hookSpecificOutput.permissionDecisionReason) && /anna/.test(deny.json.systemMessage), 'conflict flow across two machine agents', deny ? deny.json.systemMessage : '');

  // not a kopa folder -> {} instantly
  r = await post(R.port, '/kopa-hook/PreToolUse', base('sess-x', X, { hook_event_name: 'PreToolUse', tool_name: 'Edit', tool_input: { file_path: path.join(X, 'a.txt') } }));
  ok(r.status === 200 && Object.keys(r.json).length === 0, 'non-kopa cwd -> {}');
  const latK = []; const latX = [];
  for (let i = 0; i < 200; i++) {
    latK.push((await post(R.port, '/kopa-hook/PreToolUse', base('sess-r1', A, { hook_event_name: 'PreToolUse', tool_name: 'Read', tool_input: { file_path: path.join(A, 'index.html') } }))).ms);
    latX.push((await post(R.port, '/kopa-hook/PreToolUse', base('sess-x', X, { hook_event_name: 'PreToolUse', tool_name: 'Read', tool_input: {} }))).ms);
  }
  ok(pct(latK, 0.95) < 15 && pct(latX, 0.95) < 15, 'hook latency through the machine agent',
    `kopa project p50 ${pct(latK, 0.5).toFixed(2)} / p95 ${pct(latK, 0.95).toFixed(2)} ms · other folder p50 ${pct(latX, 0.5).toFixed(2)} / p95 ${pct(latX, 0.95).toFixed(2)} ms`);

  // ---------- live sync between the two agents ----------
  const sl = [];
  for (let i = 0; i < 15; i++) {
    const t = Date.now();
    fs.writeFileSync(path.join(A, 'index.html'), `<button class="cta red">Pirkt ${i}</button>\n`);
    await waitFor(() => (read(path.join(B, 'index.html')) || '').includes(`Pirkt ${i}<`), 3000, 1);
    sl.push(Date.now() - t);
  }
  ok(read(path.join(B, 'index.html')).includes('Pirkt 14<') && pct(sl, 1) < 500, 'save -> other machine disk', `p50 ${pct(sl, 0.5)} ms, max ${pct(sl, 1)} ms`);
  fs.writeFileSync(path.join(B, 'src', 'new.js'), 'from janis\n');
  ok(!!(await waitFor(() => read(path.join(A, 'src', 'new.js')) === 'from janis\n', 3000, 2)), 'guest -> host sync');

  // ---------- security: browsers must not reach the agent ----------
  r = await post(R.port, '/kopa-hook/PreToolUse', base('sess-r1', A, { hook_event_name: 'PreToolUse', tool_name: 'Read', tool_input: {} }), { origin: 'https://evil.example' });
  ok(r.status === 403, 'request with Origin header -> 403');
  r = await post(R.port, '/kopa-ctl/join', { cwd: X, hub: 'http://evil.example', token: 'x' });
  ok(r.status === 401 && !fs.existsSync(path.join(X, '.kopa')), 'control API needs the local secret (x-kopa-ctl)');
  r = await req(R.port, 'GET', '/kopa-ctl/ping');
  ok(r.json.kopa === true && r.json.ok === true && !!r.json.version, 'GET /kopa-ctl/ping');

  // ---------- classic commands keep working in a plugin-mode project ----------
  r = await cli(['say', '--to', 'anna', 'sveiks', 'no', 'jāņa'], E.env, { cwd: B });
  ok(r.code === 0 && /Nosūtīts anna/.test(r.out), '`kopa say` from a plugin-mode project');
  const got = await waitFor(async () => {
    const x = await post(R.port, '/kopa-hook/PostToolUse', base('sess-r1', A, { hook_event_name: 'PostToolUse', tool_name: 'Read', tool_input: {}, tool_response: {} }));
    return /sveiks no jāņa/.test(ctx(x));
  }, 2000, 30);
  ok(!!got, 'message lands in the other machine\'s session');
  r = await cli(['status'], E.env, { cwd: B });
  ok(r.code === 0 && /\n {2}anna ● tiešsaistē · 1 sesija/.test(r.out) && /\n {2}janis ● tiešsaistē · 1 sesija/.test(r.out) && /#1 {2}\S/.test(r.out), '`kopa status`', '\n' + r.out);
  r = await cli(['conflicts', 'ask'], E.env, { cwd: B });
  ok(r.code === 0 && /Visai komandai tagad: pajautāt \(ask\)/.test(r.out), '`kopa conflicts`');

  // ---------- MCP (Cowork) through the machine agent ----------
  {
    const ch = spawn(process.execPath, [BIN, 'mcp', '--root', B], { env: E.env, stdio: ['pipe', 'pipe', 'pipe'] });
    let buf = ''; const waiters = new Map();
    ch.stdout.on('data', (c) => { buf += c; let i; while ((i = buf.indexOf('\n')) >= 0) { const l = buf.slice(0, i); buf = buf.slice(i + 1); try { const mm = JSON.parse(l); const w = waiters.get(mm.id); if (w) w(mm); } catch (_) {} } });
    const rpc = (id, method, params) => new Promise((res) => { waiters.set(id, res); ch.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n'); });
    await rpc(1, 'initialize', { protocolVersion: '2025-06-18' });
    const t0 = Date.now();
    const res = await rpc(2, 'tools/call', { name: 'kopa_start_task', arguments: { task: 'Pievieno footer' } });
    const txt = res.result.content[0].text;
    ok(/^OK, nobody else is doing this right now\./.test(txt) && /anna#1/.test(txt), 'MCP start_task via machine agent (routed by root)', `${Date.now() - t0} ms`);
    ok((await hubState()).sessions.some((s) => s.key.startsWith('mcp-') && s.user === 'janis'), 'MCP session visible on the hub');
    await new Promise((res2) => { ch.on('close', res2); ch.stdin.end(); });
  }


  // ---------- plugin hooks file ----------
  {
    const hj2 = JSON.parse(read(path.join(__dirname, '..', 'plugin', 'hooks', 'hooks.json'))).hooks;
    const stopHooks = hj2.Stop[0].hooks;
    ok(hj2.SessionStart[0].hooks[0].type === 'command' && ['UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'SubagentStop', 'SessionEnd'].every((e) => hj2[e][0].hooks[0].type === 'http') &&
      stopHooks[0].type === 'http' && stopHooks[1].type === 'command' && stopHooks[1].asyncRewake === true && stopHooks[1].args.join(' ') === '${CLAUDE_PLUGIN_ROOT}/dist/kopa.cjs wait' && stopHooks[1].timeout === 43200,
      'plugin hooks.json: Stop = http hook + asyncRewake `kopa wait`');
  }

  // ---------- idle wake across two machines (real hub) ----------
  {
    // janis' session finished its turn and sits idle; anna sends a message; janis' Claude is woken
    await post(E.port, '/kopa-hook/UserPromptSubmit', base('sess-e1', B, { hook_event_name: 'UserPromptSubmit', prompt: 'jā, turpini' }));
    await post(E.port, '/kopa-hook/Stop', base('sess-e1', B, { hook_event_name: 'Stop' }));
    const waiting = cli(['wait'], E.env, { stdin: JSON.stringify(base('sess-e1', path.join(B, 'src'), { hook_event_name: 'Stop' })) });
    await waitFor(async () => { const d = JSON.parse((await cli(['doctor', '--json', '--cwd', B], E.env)).out); return d.agent.running; }, 3000, 50);
    await sleep(300);
    const t0 = Date.now();
    r = await cli(['say', '--to', 'janis', 'poga', 'paliek', 'sarkana'], R.env, { cwd: A });
    const w = await waiting;
    ok(r.code === 0 && w.code === 2 && /News from the team/.test(w.err) && /anna: poga paliek sarkana/.test(w.err) && w.out === '',
      'idle session on the other machine is woken by `kopa say` (exit 2 + text for Claude)', `${Date.now() - t0} ms incl. the say command`);
    ok(/Nosūtīts janis/.test(r.out) && /gaida un tiek pamodināt/.test(r.out), '`kopa say` tells the sender the idle session is being woken', r.out.trim().split('\n').pop().trim());
    ok(/ONE short sentence, in the user's language/.test(w.err) && /greeting/.test(w.err), 'wake text asks for one short sentence and no commentary on greetings');
    // the wake turn itself: Claude Code fires UserPromptSubmit with injected text. It must not become the task.
    const taskBefore = ((await hubState()).sessions.find((x) => x.key === 'sess-e1') || {}).task;
    r = await post(E.port, '/kopa-hook/UserPromptSubmit', base('sess-e1', B, { hook_event_name: 'UserPromptSubmit', prompt: '<task-notification> <summary>Stop hook feedback</summary> </task-notification> <system-reminder> Stop hook blocking error: [kopa] Jaunumi no komandas, kamēr gaidīji:\n- anna: poga paliek sarkana\n</system-reminder>' }));
    await sleep(400);
    const sE = (await hubState()).sessions.find((x) => x.key === 'sess-e1') || {};
    ok(Object.keys(r.json).length === 0 && sE.task === taskBefore && !/task-notification|Stop hook/.test(String(sE.lastPrompt || '') + String(sE.task || '')),
      'wake turn (<task-notification>…) never becomes the session task on the real hub', `task: ${sE.task}`);
    await post(E.port, '/kopa-hook/Stop', base('sess-e1', B, { hook_event_name: 'Stop' }));
    r = await post(E.port, '/kopa-hook/UserPromptSubmit', base('sess-e1', B, { hook_event_name: 'UserPromptSubmit', prompt: 'labi' }));
    ok(!/poga paliek sarkana/.test(ctx(r)), 'woken message is not delivered a second time');

    // "latest wins": the newer instruction is never stopped; the OLDER, idle session is woken with the news
    r = await cli(['conflicts', 'latest'], E.env, { cwd: B });
    ok(r.code === 0 && /jaunākais uzvar/.test(r.out), '`kopa conflicts latest`');
    await post(R.port, '/kopa-hook/UserPromptSubmit', base('sess-r1', A, { hook_event_name: 'UserPromptSubmit', prompt: 'Uztaisi pogu index.html sarkanu' }));
    await post(R.port, '/kopa-hook/Stop', base('sess-r1', A, { hook_event_name: 'Stop' }));
    const wR = cli(['wait'], R.env, { stdin: JSON.stringify(base('sess-r1', A, { hook_event_name: 'Stop' })) });
    await sleep(500);
    r = await post(E.port, '/kopa-hook/UserPromptSubmit', base('sess-e5', B, { hook_event_name: 'UserPromptSubmit', prompt: 'Pogai index.html jābūt dzeltenai' }));
    ok(/NEWEST WINS/.test(ctx(r)) && /do NOT ask/.test(ctx(r)), 'latest mode reaches the other machine\'s sessions as an explicit policy line');
    let denied = false; let told = false;
    for (let i = 0; i < 40 && !told; i++) {
      const x = await post(E.port, '/kopa-hook/PreToolUse', base('sess-e5', B, { hook_event_name: 'PreToolUse', tool_name: 'Edit', tool_input: { file_path: path.join(B, 'index.html') } }));
      if (x.json.hookSpecificOutput && x.json.hookSpecificOutput.permissionDecision) denied = true;
      if (/newer and wins/.test(ctx(x))) told = true;
      await sleep(25);
    }
    const w2 = await Promise.race([wR, sleep(6000).then(() => null)]);
    ok(!denied && told, 'latest: the newer session is never stopped and is told its instruction wins');
    ok(!!w2 && w2.code === 2 && /gave a newer instruction/.test(w2.err), 'latest: the older idle session is woken with "a newer instruction replaced yours"', w2 ? w2.err.split('\n')[1] : 'no wake');
    await cli(['conflicts', 'ask'], E.env, { cwd: B });

    // kopa never blocks its own command: a pending conflict question waits for the next real tool call
    await post(R.port, '/kopa-hook/UserPromptSubmit', base('sess-r1', A, { hook_event_name: 'UserPromptSubmit', prompt: 'Uztaisi pogu index.html sarkanu' }));
    await post(E.port, '/kopa-hook/UserPromptSubmit', base('sess-e7', B, { hook_event_name: 'UserPromptSubmit', prompt: 'Pogai index.html jābūt dzeltenai' }));
    await sleep(700);
    const isDeny = (x) => !!(x.json.hookSpecificOutput && x.json.hookSpecificOutput.permissionDecision === 'deny');
    const ownCmd = await post(E.port, '/kopa-hook/PreToolUse', base('sess-e7', B, { hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'node "/Users/janis/.kopa/plugin/dist/kopa.cjs" say --to anna "cau"' } }));
    let real = null;
    await waitFor(async () => { real = await post(E.port, '/kopa-hook/PreToolUse', base('sess-e7', B, { hook_event_name: 'PreToolUse', tool_name: 'Read', tool_input: { file_path: path.join(B, 'index.html') } })); return isDeny(real); }, 3000, 25);
    ok(!isDeny(ownCmd) && !!real && isDeny(real), 'own `kopa say` is not blocked by a pending conflict; the next real tool call still is', real && real.json.systemMessage);
    await post(E.port, '/kopa-hook/UserPromptSubmit', base('sess-e7', B, { hook_event_name: 'UserPromptSubmit', prompt: 'nē, atcel' }));
    await post(E.port, '/kopa-hook/SessionEnd', base('sess-e7', B, { hook_event_name: 'SessionEnd' }));

    // two sessions of the SAME person on one machine contradict each other
    await post(R.port, '/kopa-hook/UserPromptSubmit', base('sess-r1', A, { hook_event_name: 'UserPromptSubmit', prompt: 'Uztaisi pogu index.html sarkanu' }));
    await sleep(300);
    r = await post(R.port, '/kopa-hook/UserPromptSubmit', base('sess-r7', A, { hook_event_name: 'UserPromptSubmit', prompt: 'Pogai index.html jābūt dzeltenai' }));
    ok(/Conflict mode: ASK/.test(ctx(r)), 'back in ask mode: policy line follows');
    let own = null;
    await waitFor(async () => {
      const x = await post(R.port, '/kopa-hook/PreToolUse', base('sess-r7', A, { hook_event_name: 'PreToolUse', tool_name: 'Read', tool_input: { file_path: path.join(A, 'index.html') } }));
      if (x.json.hookSpecificOutput && x.json.hookSpecificOutput.permissionDecision === 'deny') { own = x; return true; }
      return false;
    }, 3000, 25);
    ok(!!own && /KOPA CONFLICT: anna#1/.test(own.json.hookSpecificOutput.permissionDecisionReason), 'two sessions of the same person: the newer one is stopped too', own ? own.json.systemMessage : '');
    for (const k of ['sess-e5']) await post(E.port, '/kopa-hook/SessionEnd', base(k, B, { hook_event_name: 'SessionEnd' }));
    await post(R.port, '/kopa-hook/SessionEnd', base('sess-r7', A, { hook_event_name: 'SessionEnd' }));
  }

  // ---------- kopa doctor ----------
  {
    r = await cli(['doctor', '--json', '--cwd', A], R.env);
    const d = JSON.parse(r.out);
    ok(d.agent.running && d.project && d.project.role === 'host' && d.project.connected === true && d.hosting && d.hosting.public === null && d.problems.some((x) => /Publiskas saites nav/.test(x)) && !JSON.stringify(d).includes('test-key'),
      '`kopa doctor --json`: agent, project, hosting, problems (no secrets)');
    r = await cli(['doctor', '--cwd', B], E.env);
    ok(r.code === 0 && /Fona process {2,}✓ darbojas/.test(r.out) && /Savienojums {2,}✓ ar hub ir/.test(r.out) && /viesis/.test(r.out) && r.out.split('\n').length <= 14, '`kopa doctor` (guest): readable, short', '\n' + r.out);
    r = await cli(['doctor', '--cwd', X], E.env);
    ok(r.code === 0 && /šī mape nav pieslēgta/.test(r.out), '`kopa doctor` outside a project says so');
  }

  // ---------- only one hosted project per machine ----------
  const A2 = path.join(tmp, 'second-proj'); fs.mkdirSync(A2);
  r = await cli(['start', '--cwd', A2, '--no-tunnel'], R.env);
  ok(r.code === 1 && /jau hostē projektu "anna-proj"/.test(r.err) && !fs.existsSync(path.join(A2, '.kopa')), 'second `kopa start` elsewhere -> clear error');

  // ---------- kopa stop, then auto-restart restores project + hub ----------
  r = await cli(['stop'], R.env);
  ok(r.code === 0 && /apturēts/.test(r.out) && !fs.existsSync(path.join(R.home, 'agent.pid')) && (await req(R.port, 'GET', '/kopa-ctl/ping')).status === 0, '`kopa stop` (host): agent gone, pid file removed', `${r.ms} ms`);
  r = await post(E.port, '/kopa-hook/PreToolUse', base('sess-e1', B, { hook_event_name: 'PreToolUse', tool_name: 'Edit', tool_input: { file_path: path.join(B, 'index.html') } }));
  ok(r.status === 200 && r.ms < 50 && !(r.json.hookSpecificOutput && r.json.hookSpecificOutput.permissionDecision), 'hub gone: other machine\'s hooks still answer (fail-open)', `${r.ms.toFixed(1)} ms`);
  fs.writeFileSync(path.join(A, 'offline.txt'), 'written while the agent was stopped\n');
  r = await cli(['hook', 'SessionStart', '--ensure'], R.env, { stdin: JSON.stringify(base('sess-r2', A, { hook_event_name: 'SessionStart', source: 'startup' })) });
  let hj = null; try { hj = JSON.parse(r.out); } catch (_) {}
  ok(r.code === 0 && hj && /edit this project live/.test(hj.hookSpecificOutput.additionalContext) && !/not connected/.test(hj.hookSpecificOutput.additionalContext) && /^kopa [\d.]+: pieslēgts projektam anna-proj · tiešsaistē: /.test(hj.systemMessage),
    '`kopa hook SessionStart --ensure` auto-spawns the agent and returns the briefing', `${r.ms} ms`);
  r = await cli(['link', '--cwd', A], R.env);
  ok(r.out.trim() === link, 'restart restored hub (same port + token) and project from agent.json');
  ok(!!(await waitFor(() => read(path.join(B, 'offline.txt')) === 'written while the agent was stopped\n', 8000, 10)), 'other machine reconnects; offline edit arrives');
  r = await cli(['hook', 'SessionStart', '--ensure'], Object.assign({}, R.env, { KOPA_PORT: String(await freePort()) }), { stdin: JSON.stringify(base('sess-x2', X, { hook_event_name: 'SessionStart' })) });
  ok(r.code === 0 && r.out === '' && r.err === '', '--ensure in a non-kopa folder: silent, no agent spawned', `${r.ms} ms`);
  r = await cli(['agent'], R.env);
  ok(r.code === 0 && r.ms < 3000, 'second `kopa agent` on the same port exits 0 (single instance)', `${r.ms} ms`);

  // ---------- tunnel paths (fake cloudflared) ----------
  if (process.platform !== 'win32') {
    const fake = path.join(tmp, 'cloudflared-fake');
    fs.writeFileSync(fake, '#!/bin/sh\nif [ "$1" = "--version" ]; then echo fake; exit 0; fi\necho "INF |  https://fake-kopa-test.trycloudflare.com  |" 1>&2\nexec sleep 60\n', { mode: 0o755 });
    const T = await mk('tunnel');
    const envT = Object.assign({}, T.env, { KOPA_CLOUDFLARED: fake, KOPA_HUB_PORT: String(await freePort()) }); delete envT.KOPA_NO_TUNNEL;
    const C = path.join(tmp, 'tunnel-proj'); fs.mkdirSync(C); fs.writeFileSync(path.join(C, 'a.txt'), 'a');
    r = await cli(['start', '--cwd', C, '--name', 'tina', '--json'], envT);
    j = JSON.parse(r.out);
    ok(j.hubPublic === 'https://fake-kopa-test.trycloudflare.com' && j.link === `https://fake-kopa-test.trycloudflare.com/?token=${j.token}` && !j.tunnelError && j.invite === `${j.link}&invite=partneris`,
      'tunnel: link + invite use the public URL', `${r.ms} ms`);
    r = await cli(['leave', '--cwd', C], envT);
    ok(r.code === 0 && /Hub un publiskā saite apturēti/.test(r.out) && !fs.existsSync(path.join(C, '.kopa', 'config.json')), '`kopa leave` on the host stops hub + tunnel');
    await cli(['stop'], envT);
    if (spawnSync('cloudflared', ['--version'], { stdio: 'ignore' }).status !== 0) {
      const envN = Object.assign({}, T.env, { KOPA_HUB_PORT: String(await freePort()), KOPA_CLOUDFLARED: path.join(tmp, 'missing') }); delete envN.KOPA_NO_TUNNEL;
      r = await cli(['start', '--cwd', C, '--json'], envN);
      j = JSON.parse(r.out);
      ok(j.hubPublic === null && /cloudflared nav atrasts\. Instalē:/.test(j.tunnelError) && /^http:\/\/[\d.]+:\d+\/\?token=/.test(j.link), 'cloudflared missing: keeps going on LAN, tunnelError has the install hint');
      await cli(['stop'], envN);
    }
  }


  // ---------- kopa key: own API key, never from argv, never echoed ----------
  {
    const K = await mk('keys');
    const kf = path.join(K.home, 'anthropic-key');
    const fake = 'sk-ant-test-' + 'a1b2c3d4e5f6g7h8';
    r = await cli(['key'], K.env, { stdin: fake + '\n' });
    ok(r.code === 0 && read(kf) === fake + '\n' && !r.out.includes(fake) && !r.err.includes(fake) && /saglabāta/.test(r.out) &&
      (process.platform === 'win32' || (fs.statSync(kf).mode & 0o777) === 0o600), '`kopa key` (stdin): saved with mode 600, never printed');
    r = await cli(['key', 'sk-ant-other-0000000000000000'], K.env);
    ok(r.code === 1 && /Nedod atslēgu kā argumentu/.test(r.err) && read(kf) === fake + '\n' && !/at .*\.js/.test(r.err), '`kopa key <key>` on the command line is refused');
    r = await cli(['key'], K.env, { stdin: 'hello world\n' });
    ok(r.code === 1 && /neizskatās pēc Anthropic API atslēgas/.test(r.err) && read(kf) === fake + '\n', 'something that is not a key is rejected, the old key stays');
    r = await cli(['key', '--status', '--json'], K.env);
    ok(JSON.parse(r.out).saved === true && !r.out.includes('sk-'), '`kopa key --status` never shows the key');
    r = await cli(['key', '--remove'], K.env);
    ok(r.code === 0 && !fs.existsSync(kf), '`kopa key --remove`');
  }

  // ---------- kopa update (GitHub archive -> ~/.kopa/plugin) ----------
  if (process.platform !== 'win32') {
    const pluginSrc = path.join(__dirname, '..', 'plugin');
    if (!fs.existsSync(path.join(pluginSrc, 'dist', 'kopa.cjs'))) spawnSync(process.execPath, [path.join(__dirname, '..', 'scripts', 'build-plugin.js')], { stdio: 'ignore' });
    const U = await mk('update');
    const installed = path.join(U.home, 'plugin');
    fs.cpSync(pluginSrc, installed, { recursive: true });
    fs.writeFileSync(path.join(installed, 'dist', 'version.json'), JSON.stringify({ version: '0.0.9', built: '2026-01-01T00:00:00Z' }));
    // an archive shaped like GitHub's: <repo>-main/plugin/…
    const stage = path.join(tmp, 'gh'); const top = path.join(stage, 'kopa-main');
    fs.mkdirSync(top, { recursive: true });
    fs.cpSync(pluginSrc, path.join(top, 'plugin'), { recursive: true });
    fs.writeFileSync(path.join(top, 'plugin', 'dist', 'version.json'), JSON.stringify({ version: '9.9.9', built: '2030-01-01T00:00:00Z' }));
    fs.writeFileSync(path.join(top, 'README.md'), 'x');
    const tgz = path.join(tmp, 'main.tar.gz');
    spawnSync('tar', ['-czf', tgz, '-C', stage, 'kopa-main']);
    let hits = 0;
    const srv = http.createServer((q, s2) => {
      hits++;
      if (q.url === '/redirect') { s2.writeHead(302, { location: '/archive/main.tar.gz' }); return s2.end(); }
      if (q.url === '/archive/main.tar.gz') { s2.writeHead(200, { 'content-type': 'application/gzip' }); return fs.createReadStream(tgz).pipe(s2); }
      s2.writeHead(404); return s2.end('nope');
    });
    await new Promise((res) => srv.listen(0, '127.0.0.1', res));
    const base2 = `http://127.0.0.1:${srv.address().port}`;
    const INST = path.join(installed, 'dist', 'kopa.cjs');
    const run = (argv, env) => new Promise((resolve) => {
      const ch = spawn(process.execPath, [INST, ...argv], { env, cwd: os.tmpdir() });
      let o = ''; let e2 = '';
      ch.stdout.on('data', (c) => (o += c)); ch.stderr.on('data', (c) => (e2 += c));
      ch.on('close', (code) => resolve({ code, out: o, err: e2 }));
      ch.stdin.end('');
    });
    const envU = Object.assign({}, U.env, { KOPA_UPDATE_URL: base2 + '/redirect' });
    // a running agent of the old version must be stopped by the update
    await run(['agent-status'], envU);
    const upBefore = (await req(Number(U.env.KOPA_PORT), 'GET', '/kopa-ctl/ping')).status === 200;
    r = await run(['update'], envU);
    const stamp = JSON.parse(read(path.join(installed, 'dist', 'version.json')));
    ok(r.code === 0 && stamp.version === '9.9.9' && /Atjaunināts: 0\.0\.9 .* → 9\.9\.9/.test(r.out) && /Aizver un atver Claude sesijas/.test(r.out), '`kopa update`: follows the redirect, replaces ~/.kopa/plugin', r.out.split('\n')[1]);
    // bundles up to 0.2.4 stop the old agent here; newer ones replace it with the new version right away (test/upgrade.test.js)
    const upAfter = await req(Number(U.env.KOPA_PORT), 'GET', '/kopa-ctl/ping');
    ok(upBefore && (upAfter.status === 0 || (upAfter.json && upAfter.json.version === '9.9.9')), 'update never leaves the old agent running (stopped, or replaced by the new version)');
    r = await run(['update'], envU);
    ok(r.code === 0 && /jau ir jaunākā versija/.test(r.out), 'second `kopa update`: already current');
    r = await run(['update', '--json'], Object.assign({}, envU, { KOPA_UPDATE_URL: base2 + '/missing' }));
    ok(r.code === 1 && /HTTP 404/.test(r.err) && !/at .*\.js/.test(r.err) && JSON.parse(read(path.join(installed, 'dist', 'version.json'))).version === '9.9.9', 'download fails: one clean line, installed copy untouched');
    const M = await mk('managed');
    r = await cli(['update'], Object.assign({}, M.env, { KOPA_UPDATE_URL: base2 + '/redirect' }));
    ok(r.code === 0 && /marketplace update nogit-tools/.test(r.out) && !fs.existsSync(path.join(M.home, 'plugin')), 'no installed copy (catalogue install): says Claude Code updates it, downloads nothing');
    r = await run(['version'], envU);
    ok(/^9\.9\.9 \(2030-01-01 00:00\)/.test(r.out), 'build stamp is reported by the bundle', r.out.trim());
    srv.close();
  }

  // ---------- a big existing project: thousands of files, node_modules, .git ----------
  {
    const G = await mk('big');
    const envG = Object.assign({}, G.env, { KOPA_HUB_PORT: String(await freePort()), KOPA_AI: 'off' });
    const big = path.join(tmp, 'big-proj');
    for (let d = 0; d < 30; d++) {
      fs.mkdirSync(path.join(big, 'src', 'm' + d), { recursive: true });
      for (let i = 0; i < 50; i++) fs.writeFileSync(path.join(big, 'src', 'm' + d, `f${i}.js`), `export const v${i} = '${'x'.repeat(1500)}';\n`);
    }
    fs.mkdirSync(path.join(big, 'node_modules', 'pkg'), { recursive: true });
    for (let i = 0; i < 800; i++) fs.writeFileSync(path.join(big, 'node_modules', 'pkg', `n${i}.js`), 'x');
    fs.mkdirSync(path.join(big, '.git', 'objects'), { recursive: true });
    for (let i = 0; i < 300; i++) fs.writeFileSync(path.join(big, '.git', 'objects', 'o' + i), 'x');
    r = await cli(['start', '--cwd', big, '--no-tunnel', '--json'], envG);
    j = JSON.parse(r.out);
    const st = await waitFor(async () => { const d = JSON.parse((await cli(['doctor', '--json', '--cwd', big], envG)).out); return d.project && d.project.files === 1501 ? d : null; }, 15000, 200);
    ok(r.code === 0 && r.ms < 15000 && !!st, 'start in a 1,500-file project with node_modules + .git: only project files uploaded', `${r.ms} ms, ${j.files} files acked when the command returned`);
    const lat = [];
    for (let i = 0; i < 50; i++) lat.push((await post(Number(G.env.KOPA_PORT), '/kopa-hook/PreToolUse', base('sess-big', big, { hook_event_name: 'PreToolUse', tool_name: 'Read', tool_input: {} }))).ms);
    ok(pct(lat, 0.95) < 15, 'hooks stay fast in a big project', `p50 ${pct(lat, 0.5).toFixed(2)} / p95 ${pct(lat, 0.95).toFixed(2)} ms`);
    await cli(['stop'], envG);
  }

  // ---------- leave / stop ----------
  r = await cli(['leave', '--cwd', B], E.env);
  ok(r.code === 0 && !fs.existsSync(path.join(B, '.kopa', 'config.json')), '`kopa leave` (guest)');
  r = await post(E.port, '/kopa-hook/PreToolUse', base('sess-e1', B, { hook_event_name: 'PreToolUse', tool_name: 'Read', tool_input: {} }));
  ok(r.status === 200 && Object.keys(r.json).length === 0, 'after leave the folder is ignored');
  fs.writeFileSync(path.join(A, 'after-leave.txt'), 'x');
  await sleep(300);
  ok(!fs.existsSync(path.join(B, 'after-leave.txt')), 'no sync after leave');
  r = await cli(['stop'], E.env);
  const r2 = await cli(['stop'], R.env);
  ok(r.code === 0 && r2.code === 0 && !fs.existsSync(path.join(E.home, 'agent.pid')) && !fs.existsSync(path.join(R.home, 'agent.pid')), '`kopa stop` both agents');
  r = await cli(['stop'], R.env);
  ok(r.code === 0 && /jau nedarbojās/.test(r.out), '`kopa stop` when nothing runs');

  mock.close(); keepAlive.destroy();
  console.log(`\n${total - failed}/${total} passed`);
}

main().then(() => { killAgents(); process.exit(failed ? 1 : 0); }, (e) => { console.error(e); killAgents(); process.exit(1); });
