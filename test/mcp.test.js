'use strict';
process.env.KOPA_LANG = 'lv';
process.env.KOPA_CONFLICTS = process.env.KOPA_CONFLICTS || 'ask'; // these tests were written for the "ask" default; the team lead has its own test
// MCP bridge: real hub + real daemons + mock AI + `kopa mcp` child processes. Run: node test/mcp.test.js
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { spawn } = require('child_process');
const WebSocket = require('ws');

let failed = 0; let total = 0;
function ok(cond, name, extra) { total++; if (!cond) failed++; console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${extra ? '  ' + extra : ''}`); }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, timeout = 3000, step = 5) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeout) { try { const v = await fn(); if (v) return v; } catch (_) {} await sleep(step); }
  return null;
}
function freePort() { return new Promise((res) => { const s = http.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)); }); }); }
function post(port, p, body) {
  return new Promise((res, rej) => {
    const data = Buffer.from(JSON.stringify(body));
    const req = http.request({ host: '127.0.0.1', port, path: p, method: 'POST', headers: { 'content-type': 'application/json', 'content-length': data.length } }, (r) => {
      let b = ''; r.on('data', (c) => (b += c)); r.on('end', () => { let j = {}; try { j = b ? JSON.parse(b) : {}; } catch (_) {} res({ status: r.statusCode, json: j }); });
    });
    req.on('error', rej); req.end(data);
  });
}
const BIN = path.resolve(__dirname, '..', 'bin', 'kopa.js');

// ---------- mock Anthropic API (same contract as e2e.js) ----------
function startMockAI() {
  return new Promise((res) => {
    const srv = http.createServer((req, resp) => {
      let b = ''; req.on('data', (c) => (b += c)); req.on('end', () => {
        let body = {}; try { body = JSON.parse(b); } catch (_) {}
        const lower = JSON.stringify(body).toLowerCase();
        let out;
        if (body.model === 'mock-merge') out = 'MERGED BY AI\n';
        else if (lower.includes('dzelten') && lower.includes('sarkan')) out = JSON.stringify({ task: 'Poga dzeltena', conflict: { withKey: 'sess-r1', reason: 'Abi maina pogas krāsu.', suggestion: 'Vienojieties par krāsu.' } });
        else if (lower.includes('footer')) out = JSON.stringify({ task: 'Footeris', conflict: null });
        else if (lower.includes('sarkan')) out = JSON.stringify({ task: 'Poga sarkana', conflict: null });
        else out = JSON.stringify({ task: 'Cits darbs', conflict: null });
        setTimeout(() => {
          resp.writeHead(200, { 'content-type': 'application/json' });
          resp.end(JSON.stringify({ id: 'm', type: 'message', role: 'assistant', model: body.model, content: [{ type: 'text', text: out }], stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 } }));
        }, 150);
      });
    });
    srv.listen(0, '127.0.0.1', () => res(srv));
  });
}

// ---------- tiny MCP stdio client ----------
function mcpClient(args, opts = {}) {
  const ch = spawn(process.execPath, [BIN, 'mcp', ...args], { cwd: opts.cwd, env: opts.env || process.env, stdio: ['pipe', 'pipe', 'pipe'] });
  let buf = ''; let seq = 0; const pending = new Map(); const stray = []; let stderr = '';
  ch.stdout.setEncoding('utf8');
  ch.stdout.on('data', (c) => {
    buf += c; let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i); buf = buf.slice(i + 1);
      if (!line.trim()) continue;
      let m; try { m = JSON.parse(line); } catch (_) { stray.push(line); continue; }
      const p = pending.get(m.id); if (p) { pending.delete(m.id); p(m); } else stray.push(line);
    }
  });
  ch.stderr.on('data', (c) => (stderr += c));
  const request = (method, params) => new Promise((resolve) => {
    const id = ++seq; pending.set(id, resolve);
    ch.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  });
  const notify = (method, params) => ch.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n');
  const call = async (name, a) => { const r = await request('tools/call', { name, arguments: a || {} }); return r.result ? r.result.content[0].text : JSON.stringify(r.error); };
  const close = () => new Promise((r) => { ch.on('close', r); ch.stdin.end(); });
  return { ch, request, notify, call, close, stray, get stderr() { return stderr; } };
}

async function main() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kopa-mcp-'));
  const mock = await startMockAI();
  Object.assign(process.env, {
    KOPA_AI: 'api', ANTHROPIC_API_KEY: 'test-key', ANTHROPIC_BASE_URL: `http://127.0.0.1:${mock.address().port}`,
    KOPA_AI_FAST_MODEL: 'mock-fast', KOPA_AI_MERGE_MODEL: 'mock-merge',
  });
  const hubMod = require('../src/hub/server.js');
  const hub = await hubMod.start({ port: await freePort(), data: path.join(tmp, 'hubdata'), token: 'tok', project: 'mcp', print: false });
  const hubUrl = `http://127.0.0.1:${hub.port}`;
  const A = path.join(tmp, 'anna'); const B = path.join(tmp, 'janis');
  fs.mkdirSync(A, { recursive: true }); fs.mkdirSync(B, { recursive: true });
  fs.writeFileSync(path.join(A, 'index.html'), '<button>Pirkt</button>\n');
  const init = require('../src/agent/init.js');
  const daemon = require('../src/agent/daemon.js');
  const portA = await freePort(); const portB = await freePort();
  const cwd0 = process.cwd(); const w = process.stdout.write.bind(process.stdout);
  process.stdout.write = () => true;
  try {
    process.chdir(A); await init.run({ _: [], hub: hubUrl, token: 'tok', name: 'anna', 'hook-port': String(portA) });
    process.chdir(B); await init.run({ _: [], hub: hubUrl, token: 'tok', name: 'janis', 'hook-port': String(portB) });
  } finally { process.chdir(cwd0); process.stdout.write = w; }
  const dA = await daemon.start({ root: A, print: false });
  const dB = await daemon.start({ root: B, print: false });
  await waitFor(() => fs.existsSync(path.join(B, 'index.html')), 3000);

  let dashState = null; const dashEvents = [];
  const dash = new WebSocket(`ws://127.0.0.1:${hub.port}/ws?token=tok&role=dashboard&user=panelis`);
  dash.on('message', (m) => { const j = JSON.parse(m); if (j.t === 'welcome') dashState = j.state; if (j.t === 'state') dashState = j; if (j.t === 'event') dashEvents.push(j); });
  await waitFor(() => dashState, 2000);

  // Claude Code session on Anna' side, working on the red button
  const base = (sid, dir, extra) => Object.assign({ session_id: sid, transcript_path: path.join(tmp, `${sid}.jsonl`), cwd: dir }, extra);
  await post(portA, '/kopa-hook/UserPromptSubmit', base('sess-r1', A, { hook_event_name: 'UserPromptSubmit', prompt: 'Uztaisi pogu sarkanu' }));
  await waitFor(() => dashState.sessions.find((s) => s.key === 'sess-r1' && s.task), 3000);

  // ---------- protocol ----------
  const c1 = mcpClient(['--root', B]);
  let r = await c1.request('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '1' } });
  ok(r.result && r.result.protocolVersion === '2025-03-26' && r.result.serverInfo.name === 'kopa' && r.result.capabilities.tools && /kopa_start_task/.test(r.result.instructions), 'initialize (echoes supported protocol, instructions)');
  c1.notify('notifications/initialized', {});
  const r2 = await mcpClient(['--root', B]).request('initialize', { protocolVersion: '1999-01-01' });
  ok(r2.result.protocolVersion === '2025-06-18', 'unknown protocolVersion -> 2025-06-18');
  r = await c1.request('tools/list', {});
  const names = r.result.tools.map((t) => t.name).sort();
  ok(JSON.stringify(names) === JSON.stringify(['kopa_end_task', 'kopa_inbox', 'kopa_say', 'kopa_start_task', 'kopa_status']), 'tools/list', names.join(','));
  r = await c1.request('ping', {});
  ok(r.result && Object.keys(r.result).length === 0, 'ping');
  r = await c1.request('nope/x', {});
  ok(r.error && r.error.code === -32601, 'unknown method -> -32601');
  ok(c1.stray.length === 0, 'stdout carries only JSON-RPC');

  // ---------- start_task without conflict ----------
  let t0 = Date.now();
  let txt = await c1.call('kopa_start_task', { task: 'Pievieno footer lapai' });
  ok(/^OK, nobody else is doing this right now\./.test(txt) && !/AI check/.test(txt) && /anna#1/.test(txt), 'start_task: no conflict, waits for AI, lists others', `${Date.now() - t0} ms`);
  const mcpSess = await waitFor(() => dashState.sessions.find((s) => s.user === 'janis' && s.key.startsWith('mcp-') && s.task === 'Footeris'), 2000);
  ok(!!mcpSess && mcpSess.status === 'working' && mcpSess.agentType === 'cowork', 'MCP client is a session on the dashboard', mcpSess ? `${mcpSess.label} [${mcpSess.agentType}]` : '');

  // ---------- watcher edit attributed to the working MCP session ----------
  fs.writeFileSync(path.join(B, 'footer.html'), '<footer>Cowork</footer>\n');
  const claimed = await waitFor(() => dashState.claims.find((c) => c.path === 'footer.html' && c.sessionKey === mcpSess.key), 2000);
  ok(!!claimed, 'Cowork disk edit shows as that session editing the file', claimed ? `${claimed.label} labo ${claimed.path}` : '');

  // ---------- start_task with conflict (ask mode) ----------
  t0 = Date.now();
  txt = await c1.call('kopa_start_task', { task: 'Poga index.html jābūt dzeltenai' });
  ok(/^CONFLICT: anna#1 \(anna\) is already doing: Poga sarkana\./.test(txt) && /Ask the user/.test(txt), 'start_task: ask-mode conflict reported', `${Date.now() - t0} ms`);
  const ctxR = await post(portA, '/kopa-hook/PostToolUse', base('sess-r1', A, { hook_event_name: 'PostToolUse', tool_name: 'Read', tool_input: {}, tool_response: {} }));
  ok(/dzeltenai/.test(JSON.stringify(ctxR.json)), 'Claude Code session told what Cowork wanted');
  txt = await c1.call('kopa_start_task', { task: 'jā, tomēr dari' });
  ok(/^OK, go ahead/.test(txt), 'next start_task = user answer (proceed)');
  ok(!!(await waitFor(() => dashEvents.find((e) => e.kind === 'conflict_ack' && e.sessionKey === mcpSess.key), 2000)), 'conflict_ack recorded for MCP session');

  // ---------- inbox / say / status ----------
  dash.send(JSON.stringify({ t: 'message', to: { user: 'janis' }, text: 'Sveiks, Cowork!' }));
  await sleep(150);
  txt = await c1.call('kopa_inbox', {});
  ok(/Sveiks, Cowork!/.test(txt), 'kopa_inbox delivers dashboard message');
  txt = await c1.call('kopa_inbox', {});
  ok(/^No new messages\./.test(txt), 'inbox empty afterwards');
  txt = await c1.call('kopa_say', { to: 'anna', text: 'Footeris gatavs' });
  ok(/sent/.test(txt), 'kopa_say', txt);
  r = await post(portA, '/kopa-hook/PreToolUse', base('sess-r1', A, { hook_event_name: 'PreToolUse', tool_name: 'Read', tool_input: {} }));
  ok(/Footeris gatavs/.test(JSON.stringify(r.json)), 'say reaches the Claude Code session');
  txt = await c1.call('kopa_status', {});
  ok(/conflict mode: ask/.test(txt) && /anna#1 \(anna\)/.test(txt) && /← you/.test(txt) && /Online: .*janis/.test(txt), 'kopa_status');
  txt = await c1.call('kopa_end_task', {});
  ok(!!(await waitFor(() => dashState.sessions.find((s) => s.key === mcpSess.key && s.status === 'idle'), 2000)), 'kopa_end_task -> idle');

  // ---------- latest mode ----------
  await fetch(`${hubUrl}/api/settings`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-kopa-token': 'tok' }, body: JSON.stringify({ conflictMode: 'latest' }) });
  const c2 = mcpClient(['--root', B]);
  await c2.request('initialize', { protocolVersion: '2025-06-18' });
  txt = await c2.call('kopa_start_task', { task: 'Poga dzeltena un ne sarkana' });
  ok(/^Your instruction is newer and wins over anna#1 \(Poga sarkana\)\. Go ahead\./.test(txt), 'latest mode: start_task says you win', txt.split('\n')[0]);

  // ---------- session end on stdin close ----------
  await c1.close();
  ok(!!(await waitFor(() => !dashState.sessions.find((s) => s.key === mcpSess.key), 2000)), 'stdin close -> session.end');
  await c2.close();

  // ---------- daemon not running ----------
  const C = path.join(tmp, 'nodaemon'); fs.mkdirSync(C);
  process.stdout.write = () => true;
  try { await init.run({ _: [], hub: hubUrl, token: 'tok', name: 'x', 'hook-port': String(await freePort()), quiet: true, root: C }); } finally { process.stdout.write = w; }
  const c3 = mcpClient([], { cwd: path.join(C) });
  await c3.request('initialize', { protocolVersion: '2025-06-18' });
  r = await c3.request('tools/call', { name: 'kopa_status', arguments: {} });
  ok(r.result.content[0].text === 'kopa up is not running in this folder. Run: kopa up' && r.result.isError === true, 'daemon down -> clear message (root found from cwd)');
  await c3.close();

  // ---------- mcp-install ----------
  const home = path.join(tmp, 'home'); const appdata = path.join(tmp, 'appdata');
  const cfgFile = process.platform === 'win32' ? path.join(appdata, 'Claude', 'claude_desktop_config.json')
    : process.platform === 'darwin' ? path.join(home, 'Library', 'Application Support', 'Claude', 'claude_desktop_config.json')
      : path.join(home, '.config', 'Claude', 'claude_desktop_config.json');
  fs.mkdirSync(path.dirname(cfgFile), { recursive: true });
  const OLD = path.join(tmp, 'vecs-projekts');
  fs.writeFileSync(cfgFile, JSON.stringify({
    globalShortcut: 'Ctrl+Space',
    mcpServers: { filesystem: { command: 'npx', args: ['-y', '@x/fs'] }, kopa: { command: 'node', args: ['/old/bin/kopa.js', 'mcp', '--root', OLD] } },
  }));
  const env = Object.assign({}, process.env, { HOME: home, APPDATA: appdata, USERPROFILE: home });
  const runInstall = () => new Promise((res) => {
    const ch = spawn(process.execPath, [BIN, 'mcp-install', '--root', B], { env });
    let out = ''; ch.stdout.on('data', (c) => (out += c)); ch.stderr.on('data', (c) => (out += c));
    ch.on('close', (code) => res({ code, out }));
  });
  let inst = await runInstall();
  let cfg = JSON.parse(fs.readFileSync(cfgFile, 'utf8'));
  ok(inst.code === 0 && /Restartē Claude desktop app; Cowork redzēs rīkus kopa_\*/.test(inst.out), 'mcp-install prints Latvian instructions');
  ok(cfg.globalShortcut === 'Ctrl+Space' && cfg.mcpServers.filesystem.command === 'npx', 'mcp-install keeps other settings/servers');
  ok(cfg.mcpServers.kopa.command === process.execPath && JSON.stringify(cfg.mcpServers.kopa.args) === JSON.stringify([BIN, 'mcp', '--root', B]), 'kopa entry -> this project');
  ok(cfg.mcpServers['kopa-vecs-projekts'] && cfg.mcpServers['kopa-vecs-projekts'].args[3] === OLD, 'previous project kept as kopa-<folder>');
  ok(fs.readdirSync(path.dirname(cfgFile)).some((n) => n.startsWith('claude_desktop_config.json.bak-')), 'backup written');
  inst = await runInstall();
  cfg = JSON.parse(fs.readFileSync(cfgFile, 'utf8'));
  ok(inst.code === 0 && Object.keys(cfg.mcpServers).sort().join(',') === 'filesystem,kopa,kopa-vecs-projekts', 'mcp-install idempotent', Object.keys(cfg.mcpServers).join(','));

  dash.close();
  await dA.close(); await dB.close(); await hub.close(); mock.close();
  console.log(`\n${total - failed}/${total} passed`);
  process.exit(failed ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
