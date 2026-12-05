'use strict';
const { t } = require('../shared/lang');
// kopa mcp — stdio MCP server (JSON-RPC 2.0, newline-delimited). Thin client of the local daemon.
// stdout carries ONLY protocol messages; logs go to stderr.
const http = require('http');
const path = require('path');
const crypto = require('crypto');
const { readConfig, findRoot, userError } = require('./config');
const { VERSION } = require('../shared/protocol');
const home = require('./home');

const PROTOCOLS = ['2025-06-18', '2025-03-26', '2024-11-05'];
const INSTRUCTIONS = 'This project is edited live together with other people and Claude sessions through nogit (kopa). ' +
  'BEFORE every new task call kopa_start_task with a short description; if it returns a conflict, ask the user before you go on. ' +
  'Call kopa_inbox now and then. Answer the user in the user\'s own language.';
const NOT_RUNNING = 'kopa up is not running in this folder. Run: kopa up';
const AGENT_DOWN = 'The nogit agent is not running. Open Claude Code in this project (it starts by itself) or run: nogit start';

const TOOLS = [
  {
    name: 'kopa_status',
    description: 'Who is online right now and what every session is doing (task, file), and the conflict mode.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'kopa_start_task',
    description: 'Call BEFORE every new task: announces the task to the team and checks whether someone else is already doing it. If it returns CONFLICT, ask the user; the next call counts as their confirmation.',
    inputSchema: {
      type: 'object',
      properties: { task: { type: 'string', description: 'short task description' } },
      required: ['task'],
      additionalProperties: false,
    },
  },
  {
    name: 'kopa_inbox',
    description: 'New messages from others and files others just changed.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'kopa_say',
    description: 'Send a message to other sessions or people (to: a name, a session like anna#2, or all).',
    inputSchema: {
      type: 'object',
      properties: {
        to: { type: 'string', description: 'name | anna#2 | all (default all)' },
        text: { type: 'string', description: 'message text' },
      },
      required: ['text'],
      additionalProperties: false,
    },
  },
  {
    name: 'kopa_end_task',
    description: 'Mark your task as finished (the session is idle).',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
];
const TOOL_OPS = { kopa_status: 'status', kopa_start_task: 'start_task', kopa_inbox: 'inbox', kopa_say: 'say', kopa_end_task: 'end_task' };

function callDaemon(port, op, body, timeoutMs = 8000) {
  return new Promise((resolve) => {
    const data = Buffer.from(JSON.stringify(body || {}));
    const req = http.request({
      host: '127.0.0.1', port, path: '/kopa-mcp/' + op, method: 'POST',
      headers: { 'content-type': 'application/json', 'content-length': data.length },
    }, (res) => {
      let b = '';
      res.setEncoding('utf8');
      res.on('data', (c) => (b += c));
      res.on('end', () => {
        if (res.statusCode === 404) return resolve({ text: NOT_RUNNING, down: true }); // old daemon / other service
        try { resolve(JSON.parse(b)); } catch (_) { resolve({ text: 'nogit: invalid reply from the daemon' }); }
      });
    });
    req.setTimeout(timeoutMs, () => req.destroy(new Error('timeout')));
    req.on('error', (e) => resolve({ text: e.message === 'timeout' ? 'kopa daemon neatbild (timeout).' : NOT_RUNNING, down: true }));
    req.end(data);
  });
}

async function run(args = {}) {
  const root = findRoot(args.root && args.root !== true ? path.resolve(String(args.root)) : process.cwd());
  const cfg = root ? readConfig(root) : null;
  if (!cfg) throw userError(t('kopa mcp: nav atrasts .kopa/config.json (palaid kopa init projekta mapē vai norādi --root)', 'kopa mcp: .kopa/config.json not found (run kopa init in the project folder or pass --root)'));
  // plugin mode: one machine agent on a fixed port serves every project (routed by `root`)
  const plugin = cfg.mode === 'plugin';
  const port = plugin ? home.agentPort() : cfg.hookPort;
  const key = 'mcp-' + crypto.randomBytes(6).toString('hex');
  async function daemonCall(op, body, timeoutMs) {
    const full = Object.assign({ root }, body);
    let r = await callDaemon(port, op, full, timeoutMs);
    if (r.down && plugin) {
      // the machine agent is not running: start it (not just to say goodbye)
      if (op !== 'end' && (await home.ensureAgent(port, 2500))) r = await callDaemon(port, op, full, timeoutMs);
      if (r.down) r = { text: AGENT_DOWN, down: true };
    }
    return r;
  }
  const log = (m) => process.stderr.write(`[kopa mcp] ${m}\n`);
  log(`project ${root}, daemon 127.0.0.1:${port}, session ${key}`);

  const write = (msg) => process.stdout.write(JSON.stringify(msg) + '\n');
  const reply = (id, result) => write({ jsonrpc: '2.0', id, result });
  const fail = (id, code, message) => write({ jsonrpc: '2.0', id, error: { code, message } });
  let used = false;

  async function onMessage(msg) {
    if (!msg || typeof msg !== 'object') return;
    if (Array.isArray(msg)) { for (const m of msg) await onMessage(m); return; }
    const { id, method, params } = msg;
    const isRequest = id !== undefined && id !== null;
    if (!method) return; // response to something we never sent
    switch (method) {
      case 'initialize': {
        const want = params && params.protocolVersion;
        return reply(id, {
          protocolVersion: PROTOCOLS.includes(want) ? want : PROTOCOLS[0],
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: 'kopa', version: VERSION },
          instructions: INSTRUCTIONS,
        });
      }
      case 'notifications/initialized':
      case 'notifications/cancelled':
        return undefined;
      case 'ping':
        return isRequest ? reply(id, {}) : undefined;
      case 'tools/list':
        return reply(id, { tools: TOOLS });
      case 'tools/call': {
        const name = params && params.name;
        const a = (params && params.arguments) || {};
        const op = TOOL_OPS[name];
        if (!op) return fail(id, -32602, `Unknown tool: ${name}`);
        if (op === 'start_task' && (typeof a.task !== 'string' || !a.task.trim())) {
          return reply(id, { content: [{ type: 'text', text: 'Give task: a short task description.' }], isError: true });
        }
        if (op === 'say' && (typeof a.text !== 'string' || !a.text.trim())) {
          return reply(id, { content: [{ type: 'text', text: 'Give text.' }], isError: true });
        }
        used = true;
        const r = await daemonCall(op, { key, task: a.task, to: a.to, text: a.text });
        return reply(id, { content: [{ type: 'text', text: String(r.text || '') }], isError: !!r.down });
      }
      case 'resources/list': return reply(id, { resources: [] });
      case 'prompts/list': return reply(id, { prompts: [] });
      default:
        if (isRequest) return fail(id, -32601, `Method not found: ${method}`);
        return undefined;
    }
  }

  let buf = '';
  let chain = Promise.resolve();
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => {
    buf += chunk;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (!line) continue;
      let msg;
      try { msg = JSON.parse(line); } catch (_) { write({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }); continue; }
      // tools may wait (start_task up to 4 s); other requests must not queue behind them
      const p = onMessage(msg).catch((e) => {
        log('error: ' + (e && e.message));
        if (msg && msg.id != null) fail(msg.id, -32603, String(e && e.message));
      });
      chain = chain.then(() => p);
    }
  });
  await new Promise((resolve) => process.stdin.on('end', resolve));
  await chain;
  if (used) await daemonCall('end', { key }, 2000);
}

module.exports = { run, TOOLS, INSTRUCTIONS };
