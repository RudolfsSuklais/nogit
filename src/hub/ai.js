'use strict';
const { t } = require('../shared/lang');
// AI coordinator: prompt analysis (task title + conflict detection) and file merges.
// Modes: api (Anthropic Messages API), cli (`claude -p`), off (heuristic only).
const os = require('os');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { short } = require('../shared/protocol');
const { stripFence } = require('./merge');

const STOP = new Set(`the a an and or to of in on for with from by at is it this that be as are was make
do please can could would should will just also into onto then than so not no yes i you we me my our
un ar uz no par lai ka kas ir bet vai jā arī pie tas tā to šo šī es tu mēs man mums tev jūs būs bija
lūdzu taisi uztaisi izdari pievieno izveido maini nomaini salabo labo vajag gribu varbūt tikai visu`.split(/\s+/));

function words(s) {
  return String(s || '').toLowerCase().match(/[\p{L}\p{N}_]{3,}/gu) || [];
}
function sigSet(s) {
  return new Set(words(s).filter((w) => !STOP.has(w)));
}
function jaccard(a, b) {
  const A = sigSet(a), B = sigSet(b);
  if (!A.size || !B.size) return 0;
  let inter = 0;
  for (const w of A) if (B.has(w)) inter++;
  return inter / (A.size + B.size - inter);
}
// Cheap "could these two be about the same thing?" test, used only to decide whether a session should wait
// for the coordinator before its first write. Deliberately loose (one shared word stem is enough): a false
// yes costs a short wait, a false no only means the verdict may arrive after the first edit, as before.
const LOOSE_STOP = new Set(`nomaini izmaini maini uzliec uzliek ieliec pieliec noliec uztaisi taisi izveido pievieno salabo labo
ludzu lūdzu vajag gribu change make update create please fix set add remove delete tagad tomer tomēr vel vēl
jaunu jauno visu visus kaut varbut varbūt lapa lapas lapu lapā lapai page pages fails faila failu failā file files teksts teksta tekstu text`.split(/\s+/));
const plain = (w) => w.normalize('NFD').replace(/[\u0300-\u036f]/g, '');
function stems(s) {
  const out = new Set();
  for (const w of words(s)) {
    if (w.length < 4 || STOP.has(w) || LOOSE_STOP.has(w) || LOOSE_STOP.has(plain(w))) continue;
    out.add(plain(w));
  }
  return out;
}
// Two words are "the same word" when they share a prefix that leaves at most two letters of ending on the
// shorter one (at least three letters): pogu/pogas, krāsu/krāsa, button/buttons, but not kontakti/kontrole.
function sameWord(a, b) {
  const need = Math.max(3, Math.min(a.length, b.length) - 2);
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) i++;
  return i >= need;
}
function maybeRelated(a, b) {
  const A = stems(a), B = stems(b);
  if (!A.size || !B.size) return false;
  for (const x of A) for (const y of B) if (sameWord(x, y)) return true;
  return false;
}
function mentionedFiles(s) {
  return (String(s || '').match(/[\w.\-/\\]*[\w-]+\.[a-zA-Z][a-zA-Z0-9]{0,5}\b/g) || [])
    .map((f) => f.replace(/\\/g, '/').replace(/^\.\//, '').toLowerCase())
    .filter((f) => !/^\d/.test(f) && !/^(e\.g|i\.e|piem)\b/.test(f));
}
function fileMatches(mention, p) {
  const lp = p.toLowerCase();
  return lp === mention || lp.endsWith('/' + mention) || (!mention.includes('/') && lp.split('/').pop() === mention);
}

function heuristicTask(prompt) {
  const w = String(prompt || '').replace(/\s+/g, ' ').trim().split(' ').slice(0, 6).join(' ');
  return short(w, 60) || '—';
}

// Evidence for "the same task" without an AI: the significant words two prompts share. Stop words and
// words under 4 letters do not count, so greetings and short chat can never look alike.
function overlap(a, b) {
  const big = (x) => new Set([...sigSet(x)].filter((w) => w.length >= 4));
  const A = big(a), B = big(b);
  if (!A.size || !B.size) return { shared: 0, jaccard: 0 };
  let shared = 0;
  for (const w of A) if (B.has(w)) shared++;
  return { shared, jaccard: shared / (A.size + B.size - shared) };
}
// A question or a slash command is talk, not a change to the project.
function isChat(prompt) {
  const t = String(prompt || '').trim();
  return !t || t.startsWith('/') || /\?\s*$/.test(t);
}

function heuristicAnalyze({ prompt, others }) {
  const task = heuristicTask(prompt);
  if (isChat(prompt)) return { task, conflict: null };
  const files = mentionedFiles(prompt);
  for (const o of others || []) {
    // files the other session is on: edited, claimed, open now, or named in the task it is working on
    const theirFiles = [...(o.recentFiles || []), ...(o.claims || []), o.currentFile, ...(o.status === 'working' ? mentionedFiles(o.lastPrompt) : [])].filter(Boolean);
    for (const m of files) {
      const hit = theirFiles.find((p) => fileMatches(m, p));
      if (hit) {
        return {
          task,
          conflict: {
            withKey: o.key,
            reason: `${o.label} (${o.user}) is working on ${hit} right now${o.task ? ` (${o.task})` : ''}.`,
            suggestion: 'Agree on who changes this file, or do something else.',
          },
        };
      }
    }
    const ov = overlap(prompt, o.lastPrompt);
    if (o.lastPrompt && ov.shared >= 3 && ov.jaccard >= 0.5) {
      return {
        task,
        conflict: {
          withKey: o.key,
          reason: `${o.label} (${o.user}) is already doing a similar task: "${short(o.lastPrompt, 120)}".`,
          suggestion: 'Agree on who does it, so you do not both work on the same thing.',
        },
      };
    }
  }
  return { task, conflict: null };
}

function parseJsonLoose(text) {
  const s = String(text || '');
  const start = s.indexOf('{');
  const end = s.lastIndexOf('}');
  if (start < 0 || end <= start) throw new Error('no JSON in AI reply');
  return JSON.parse(s.slice(start, end + 1));
}

function findOnPath(names) {
  const dirs = (process.env.PATH || '').split(path.delimiter).filter(Boolean);
  for (const d of dirs) for (const n of names) {
    try { if (fs.statSync(path.join(d, n)).isFile()) return path.join(d, n); } catch (_) {}
  }
  return null;
}

const ANALYZE_SYSTEM = `You coordinate several Claude Code sessions (run by different people) that edit ONE codebase live at the same time.
For a NEW prompt from one session you must:
1. Give a short title of what that session is about to do (max 6 words), in the same language as the prompt.
2. Decide if it CONFLICTS with what another ACTIVE session is doing. A conflict means both would change the SAME thing in the project in incompatible or duplicate ways: the same UI element/component/style, the same function or API, the same file region, contradicting product decisions (e.g. one makes a button red, the other yellow), or the same change made twice. Different features, or unrelated work in the same file, are NOT conflicts. Be conservative: flag only real overlap.
A prompt that does NOT ask to change project files is NEVER a conflict and is not a task: greetings and small talk, questions, status checks, asking for an explanation or a review, messages to teammates (including two people sending each other the same greeting or the same message), slash commands, "yes"/"continue". For those reply {"task":null,"conflict":null}.
Reply with ONLY JSON, no prose:
{"task":"...","conflict":null}
or
{"task":"...","conflict":{"with":"<label of the other session>","reason":"<1 concrete sentence: who is doing what vs what this prompt wants>","suggestion":"<1 short sentence>"}}
Write task, reason and suggestion in the same language as the new prompt.`;

// Added to the analysis when the team lead decides conflicts by itself ("auto" mode).
const LEAD_RULES = `
You are also the TEAM LEAD. When you report a conflict, also decide it, so nobody has to be asked. Add to the conflict object:
"resolution":{"decision":"new"|"old"|"both"|"ask","basis":"goal"|"newest"|"compatible"|"human","reason":"<1 short sentence a person understands: why, in the same language as the new prompt>"}
- "goal": the PROJECT GOALS (if given) or a person's stated area clearly favour one side: "new" = the new prompt wins, "old" = the other session's work stays and the new prompt must not touch that part.
- "compatible": both can be done together without one undoing the other (e.g. one changes the colour, the other the text of the same button): "both".
- "newest": nothing in the goals decides it: the newer instruction wins, "new".
- "human": ONLY for something destructive or hard to undo (deleting data or many files, a schema or API break other people depend on) or a real product direction choice the goals do not settle: "ask".
Prefer deciding over asking. The reason must name the deciding fact (the goal, the area, or "the newest instruction").`;

const MERGE_SYSTEM = `You merge concurrent edits of ONE source file made by two collaborators working live.
Output ONLY the complete merged file content: no explanations, no markdown code fences, no conflict markers.
Keep both sides' intended changes when they are compatible. When they truly contradict, prefer OURS (the newer edit) for that spot and keep everything else from THEIRS.`;

// ---- API key: kopa-only sources first, so the user's Claude Code billing is never touched ----
// 1) env KOPA_API_KEY  2) file <KOPA_HOME or ~/.kopa>/anthropic-key (re-read when its mtime changes)
// 3) env ANTHROPIC_API_KEY. The key itself is never logged and never leaves this module.
function keyFilePath() {
  const home = process.env.KOPA_HOME || path.join(os.homedir(), '.kopa');
  return path.join(home, 'anthropic-key');
}
function readKeyFile(file) {
  try {
    const line = fs.readFileSync(file, 'utf8').split(/\r?\n/).map((l) => l.trim()).find((l) => l && !l.startsWith('#'));
    return line || null;
  } catch (_) { return null; }
}

function createAI(opts = {}) {
  const env = process.env;
  const wanted = (opts.mode || env.KOPA_AI || '').toLowerCase(); // '', auto, api, cli, off
  const keyFile = opts.keyFile || keyFilePath();
  const log = opts.log || (() => {});
  const cliPath = findOnPath(process.platform === 'win32' ? ['claude.cmd', 'claude.exe', 'claude'] : ['claude']);

  let fileKey = null; let fileStamp = '';
  function refreshKeyFile() {
    let stamp = '';
    try { const st = fs.statSync(keyFile); stamp = `${st.mtimeMs}:${st.size}`; } catch (_) { stamp = ''; }
    if (stamp === fileStamp) return false;
    fileStamp = stamp;
    fileKey = stamp ? readKeyFile(keyFile) : null;
    return true;
  }
  refreshKeyFile();
  function keyInfo() {
    if (opts.apiKey) return { key: opts.apiKey, source: 'opts' };
    if (env.KOPA_API_KEY && env.KOPA_API_KEY.trim()) return { key: env.KOPA_API_KEY.trim(), source: 'env:KOPA_API_KEY' };
    if (fileKey) return { key: fileKey, source: 'file:anthropic-key' };
    if (env.ANTHROPIC_API_KEY && env.ANTHROPIC_API_KEY.trim()) return { key: env.ANTHROPIC_API_KEY.trim(), source: 'env:ANTHROPIC_API_KEY' };
    return { key: null, source: null };
  }
  function currentMode() {
    const has = !!keyInfo().key;
    if (wanted === 'off') return 'off';
    if (wanted === 'cli') return 'cli';
    if (wanted === 'api') return has ? 'api' : 'off';
    if (has) return 'api';
    return cliPath ? 'cli' : 'off';
  }
  // Watch the key file (stat polling, cheap): a key dropped in later switches the mode without a hub restart.
  let lastMode = currentMode();
  const changeCbs = [];
  const poll = setInterval(() => {
    if (!refreshKeyFile()) return;
    const m = currentMode();
    const was = lastMode; lastMode = m;
    for (const cb of changeCbs) { try { cb({ mode: m, was, describe: describe() }); } catch (_) {} }
  }, Number(opts.keyPollMs || env.KOPA_KEY_POLL_MS) || 2000);
  poll.unref();

  const models = () => {
    const cli = currentMode() === 'cli';
    return {
      fast: env.KOPA_AI_FAST_MODEL || (cli ? 'haiku' : 'claude-haiku-5-5'),
      merge: env.KOPA_AI_MERGE_MODEL || (cli ? 'sonnet' : 'claude-sonnet-5-5'),
    };
  };
  const baseUrl = (env.ANTHROPIC_BASE_URL || 'https://api.anthropic.com').replace(/\/+$/, '');

  // ---- latency bookkeeping (doctor, and "is the AI slow?" for heuristic-first conflicts) ----
  const stats = { analyze: null, merge: null, ema: { api: null, cli: null }, calls: 0, errors: 0, dropped: 0, lastError: null };
  function record(kind, mode, ms, okFlag, err) {
    stats.calls++;
    if (!okFlag) { stats.errors++; stats.lastError = { kind, at: Date.now(), message: short(err && err.message || String(err || ''), 160) }; }
    stats[kind] = { ms, ok: okFlag, mode, at: Date.now() };
    if (okFlag && kind === 'analyze' && stats.ema[mode] !== undefined) {
      stats.ema[mode] = stats.ema[mode] == null ? ms : Math.round(stats.ema[mode] * 0.6 + ms * 0.4);
    }
  }
  // the call itself worked but the reply was unusable (not JSON, conflict markers…)
  function badReply(kind, e) { stats.errors++; stats.lastError = { kind, at: Date.now(), message: short(e && e.message || String(e), 160) }; }
  const SLOW_MS = Number(env.KOPA_AI_SLOW_MS) || 2000;
  // cli is assumed slow until measured otherwise (`claude -p` cold start is seconds); api only if measured slow.
  function slow() {
    const m = currentMode();
    if (m === 'cli') return stats.ema.cli == null || stats.ema.cli > SLOW_MS;
    if (m === 'api') return stats.ema.api != null && stats.ema.api > SLOW_MS;
    return false;
  }

  async function callApi(model, system, user, maxTokens, timeoutMs) {
    const res = await fetch(baseUrl + '/v1/messages', {
      method: 'POST',
      headers: { 'x-api-key': keyInfo().key, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
      body: JSON.stringify({ model, max_tokens: maxTokens, system, messages: [{ role: 'user', content: user }] }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const body = await res.text();
    if (!res.ok) throw new Error(`AI HTTP ${res.status}: ${short(body, 200)}`);
    const j = JSON.parse(body);
    return (j.content || []).filter((b) => b.type === 'text').map((b) => b.text).join('');
  }

  // --- cli mode: at most 2 concurrent `claude -p`, queue the rest ---
  const CLI_MAX = 2;
  let cliRunning = 0;
  const cliQueue = [];
  function pumpCli() {
    while (cliRunning < CLI_MAX && cliQueue.length) {
      const job = cliQueue.shift();
      if (job.maxAgeMs && Date.now() - job.queuedAt > job.maxAgeMs) {
        job.reject(new Error('AI job dropped (too old)'));
        continue;
      }
      cliRunning++;
      runCli(job.model, job.prompt, job.timeoutMs)
        .then(job.resolve, job.reject)
        .finally(() => { cliRunning--; pumpCli(); });
    }
  }
  function callCli(model, system, user, timeoutMs, maxAgeMs) {
    return new Promise((resolve, reject) => {
      cliQueue.push({ model, prompt: `${system}\n\n${user}`, timeoutMs, maxAgeMs, queuedAt: Date.now(), resolve, reject });
      pumpCli();
    });
  }
  function runCli(model, prompt, timeoutMs) {
    return new Promise((resolve, reject) => {
      const isWin = process.platform === 'win32';
      const cmd = cliPath && !isWin ? cliPath : 'claude';
      let child;
      try {
        child = spawn(cmd, ['-p', '--model', model, '--output-format', 'json'], {
          cwd: os.tmpdir(), // never the project folder: its kopa hooks must not fire for our own calls
          shell: isWin,
          windowsHide: true,
          stdio: ['pipe', 'pipe', 'pipe'],
          env: { ...process.env, KOPA_COORDINATOR: '1' },
        });
      } catch (e) { return reject(e); }
      let out = '', err = '', done = false;
      const timer = setTimeout(() => {
        if (done) return;
        done = true;
        try { child.kill('SIGKILL'); } catch (_) {}
        reject(new Error('claude -p timeout'));
      }, Math.min(timeoutMs, 60000));
      child.stdout.on('data', (d) => { out += d; });
      child.stderr.on('data', (d) => { err += d; });
      child.on('error', (e) => { if (!done) { done = true; clearTimeout(timer); reject(e); } });
      child.on('close', (code) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        try {
          const j = JSON.parse(out);
          if (j.is_error || typeof j.result !== 'string') throw new Error(j.result || j.terminal_reason || 'claude -p error');
          resolve(j.result);
        } catch (e) {
          reject(new Error(`claude -p failed (${code}): ${short(err || out || e.message, 200)}`));
        }
      });
      child.stdin.end(prompt);
    });
  }

  async function complete(kind, system, user, maxTokens, timeoutMs) {
    const mode = currentMode();
    const m = models();
    const t0 = Date.now();
    try {
      let text;
      if (mode === 'api') text = await callApi(kind === 'merge' ? m.merge : m.fast, system, user, maxTokens, timeoutMs);
      else if (mode === 'cli') text = await callCli(kind === 'merge' ? m.merge : m.fast, system, user, timeoutMs, kind === 'analyze' ? 30000 : 0);
      else throw new Error('AI off');
      record(kind, mode, Date.now() - t0, true);
      return text;
    } catch (e) {
      if (mode !== 'off') record(kind, mode, Date.now() - t0, false, e);
      throw e;
    }
  }

  function buildAnalyzeUser({ prompt, session, others, lead }) {
    const lines = (others || []).map((o) => {
      const files = [...new Set([...(o.recentFiles || []), ...(o.claims || [])])].slice(0, 8).join(', ');
      return `- ${o.label} (${o.user}), ${o.status}; task: ${o.task || '—'}; last prompt: "${short(o.lastPrompt || '', 600)}"; files: ${files || '—'}; current file: ${o.currentFile || '—'}`;
    });
    const cur = session.task ? `This session's current task: ${session.task}. If the new prompt is only a short follow-up of it (confirmation, small tweak), keep that task title.\n` : '';
    const goals = lead && lead.goals ? `PROJECT GOALS (written by the team):\n"""\n${short(lead.goals, 3000)}\n"""\n\n` : '';
    return `${goals}${cur}NEW PROMPT from ${session.label} (${session.user}):\n"""\n${short(prompt, 1500)}\n"""\n\nACTIVE SESSIONS:\n${lines.join('\n') || '(none)'}`;
  }
  function parseAnalyze(text, input) {
    const j = parseJsonLoose(text);
    const others = input.others || [];
    // task:null = the AI says this prompt is not a task (greeting, question, message): keep the old title
    const noTask = Object.prototype.hasOwnProperty.call(j, 'task') && (j.task === null || j.task === '');
    const task = noTask ? null : short(j.task || heuristicTask(input.prompt), 60);
    let conflict = null;
    if (!noTask && j.conflict && typeof j.conflict === 'object') {
      const w = String(j.conflict.with || j.conflict.withKey || j.conflict.withLabel || '').toLowerCase();
      const o = others.find((x) => x.label.toLowerCase() === w || x.key.toLowerCase() === w)
        || others.find((x) => w && w.includes(x.label.toLowerCase()));
      if (o) conflict = { withKey: o.key, reason: short(j.conflict.reason || '', 300), suggestion: short(j.conflict.suggestion || '', 200) };
      const r = conflict && j.conflict.resolution;
      if (r && typeof r === 'object' && ['new', 'old', 'both', 'ask'].includes(r.decision)) {
        conflict.resolution = { decision: r.decision, basis: ['goal', 'newest', 'compatible', 'human'].includes(r.basis) ? r.basis : 'newest', reason: short(r.reason || '', 240) };
      }
    }
    return { task, conflict, source: 'ai' };
  }

  // ---- analysis scheduler: bounded, newest prompt per session wins, never blocks anything else ----
  const AN_MAX = () => (currentMode() === 'cli' ? CLI_MAX : Number(env.KOPA_AI_CONCURRENCY) || 4);
  const AN_QUEUE_MAX = Number(env.KOPA_AI_QUEUE_MAX) || 20;
  const AN_STALE_MS = 30000;
  const anQueue = new Map(); // queue key (session) -> job; insertion order = age
  let anRunning = 0;
  const heur = (input) => ({ ...heuristicAnalyze(input), source: 'heuristic' });
  function pumpAnalyze() {
    while (anRunning < AN_MAX() && anQueue.size) {
      const [k, job] = anQueue.entries().next().value;
      anQueue.delete(k);
      if (Date.now() - job.at > AN_STALE_MS) { stats.dropped++; job.resolve({ ...heur(job.input), dropped: true }); continue; }
      anRunning++;
      (async () => {
        try {
          const text = await complete('analyze', job.input.lead ? ANALYZE_SYSTEM + LEAD_RULES : ANALYZE_SYSTEM, buildAnalyzeUser(job.input), 420, 20000);
          try { return parseAnalyze(text, job.input); } catch (e) { badReply('analyze', e); throw e; }
        } catch (e) {
          log(t(`AI analīze neizdevās (${e.message}), izmantoju heuristiku`, `AI analysis failed (${e.message}), using the heuristic`));
          return heur(job.input);
        }
      })().then(job.resolve).finally(() => { anRunning--; pumpAnalyze(); });
    }
  }
  // input.queueKey (defaults to the session key) coalesces: a newer prompt of the same session
  // replaces a still-queued older one, which resolves with {superseded:true}.
  function analyzePrompt(input) {
    if (currentMode() === 'off') return Promise.resolve(heur(input));
    return new Promise((resolve) => {
      const k = input.queueKey || (input.session && input.session.key) || `q${Math.random()}`;
      const old = anQueue.get(k);
      if (old) { anQueue.delete(k); stats.dropped++; old.resolve({ ...heur(old.input), superseded: true }); }
      anQueue.set(k, { input, resolve, at: Date.now() });
      while (anQueue.size > AN_QUEUE_MAX) { // burst: the oldest waiting prompt gets the heuristic answer now
        const [ok, oj] = anQueue.entries().next().value;
        anQueue.delete(ok); stats.dropped++;
        oj.resolve({ ...heur(oj.input), dropped: true });
      }
      pumpAnalyze();
    });
  }

  const MERGE_QUEUE_MAX = Number(env.KOPA_AI_MERGE_QUEUE_MAX) || 40;
  let mergeRunning = 0; const mergeWaiters = [];
  async function mergeFile({ path: p, base, ours, theirs, oursTask, theirsTask }) {
    if (currentMode() === 'off') throw new Error('AI off');
    const biggest = Math.max(base.length, ours.length, theirs.length);
    if (biggest > 200 * 1024) throw new Error('file too large for AI merge');
    // `claude -p` processes are heavy: two at a time. API calls are cheap to run side by side.
    const MERGE_MAX = Number(env.KOPA_AI_MERGE_MAX) || (currentMode() === 'cli' ? 2 : 4);
    if (mergeRunning >= MERGE_MAX) {
      if (mergeWaiters.length >= MERGE_QUEUE_MAX) throw new Error('AI merge queue full');
      await new Promise((r) => mergeWaiters.push(r));
    }
    mergeRunning++;
    try {
      const user = `File: ${p}\nOURS (newer) intent: ${oursTask || '—'}\nTHEIRS (currently on hub) intent: ${theirsTask || '—'}\n\n<<<BASE>>>\n${base}\n<<<END BASE>>>\n\n<<<OURS>>>\n${ours}\n<<<END OURS>>>\n\n<<<THEIRS>>>\n${theirs}\n<<<END THEIRS>>>\n\nReturn the merged file.`;
      const maxTokens = Math.min(32000, Math.ceil(biggest / 3 * 1.3) + 1024);
      let text = await complete('merge', MERGE_SYSTEM, user, maxTokens, 25000);
      text = stripFence(text);
      if (/^(<{7}|>{7})/m.test(text)) throw new Error('AI left conflict markers');
      if (ours.endsWith('\n') && !text.endsWith('\n')) text += '\n';
      if (!text.trim() && (ours.trim() || theirs.trim())) throw new Error('AI returned empty merge');
      return text;
    } finally {
      mergeRunning--;
      const next = mergeWaiters.shift();
      if (next) next();
    }
  }

  // One tiny real call, so the CLI can tell the user whether the key / claude login works.
  async function test() {
    const mode = currentMode();
    const t0 = Date.now();
    if (mode === 'off') return { mode, ok: true, ms: 0, describe: describe(), keySource: keyInfo().source, note: t('AI izslēgts: darbojas tikai heuristika', 'AI off: only the heuristic runs') };
    const input = { prompt: 'Check: change the heading colour', session: { key: 'test', label: 'test#1', user: 'test' }, others: [] };
    try {
      const text = await complete('analyze', ANALYZE_SYSTEM, buildAnalyzeUser(input), 100, 20000);
      try { parseAnalyze(text, input); } catch (e) { badReply('analyze', e); throw e; }
      return { mode, ok: true, ms: Date.now() - t0, describe: describe(), keySource: keyInfo().source };
    } catch (e) {
      return { mode, ok: false, ms: Date.now() - t0, describe: describe(), keySource: keyInfo().source, error: short(e.message, 200) };
    }
  }

  function describe() {
    const mode = currentMode();
    const m = models();
    if (mode === 'api') return `api (${m.fast} / ${m.merge})`;
    if (mode === 'cli') return `cli (claude -p, ${m.fast} / ${m.merge})`;
    return t('off (heuristika, bez AI)', 'off (heuristics, no AI)');
  }

  return {
    get mode() { return currentMode(); },
    describe, analyzePrompt, mergeFile, test, slow,
    heuristic: heur,
    keySource: () => keyInfo().source,
    stats: () => ({ ...stats, ema: { ...stats.ema }, queued: anQueue.size, running: anRunning, mergeRunning, mergeQueued: mergeWaiters.length }),
    onChange: (cb) => { changeCbs.push(cb); },
    close: () => { clearInterval(poll); },
  };
}

module.exports = { createAI, heuristicAnalyze, jaccard, overlap, mentionedFiles, maybeRelated, fileMatches, keyFilePath };
