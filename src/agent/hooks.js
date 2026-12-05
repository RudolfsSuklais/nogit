'use strict';
// Claude Code HTTP hook handlers. Every reply is computed from in-memory state, never awaits the hub.
const path = require('path');
const {
  CLAIM_LEASE_MS, ACTIVE_WINDOW_MS, EDIT_TOOLS, PATH_TOOLS, toRel, sessionKeyOf, short,
} = require('../shared/protocol');
const { t } = require('../shared/lang');

const CLAIM_NOTICE_REPEAT_MS = 5 * 60 * 1000;
// idle wake (asyncRewake Stop hook -> `kopa wait` long-poll)
const WAKE_BATCH_MS = Number(process.env.KOPA_WAKE_BATCH_MS) || 400; // collect more items before waking
const WAKE_MIN_GAP_MS = Number(process.env.KOPA_WAKE_GAP_MS) || 20000; // at most one wake per session per 20 s (later items batch into the next one)
// a conflict the hub only GUESSED (heuristic first, AI still thinking) must not wake an idle session: give the
// hub time to withdraw it. Unanswered after this long it counts as confirmed.
const PROVISIONAL_HOLD_MS = Number(process.env.KOPA_PROVISIONAL_HOLD_MS) || 10000;
const WAIT_GONE_GRACE_MS = Number(process.env.KOPA_WAIT_GONE_MS) || 5000; // waiter vanished -> Claude was closed
// sessions whose Claude was killed mid-turn never send Stop/SessionEnd
const STALE_IDLE_MS = Number(process.env.KOPA_STALE_IDLE_MS) || 10 * 60 * 1000;
const STALE_END_MS = Number(process.env.KOPA_STALE_END_MS) || 30 * 60 * 1000;
const DOWN_NOTICE_MS = Number(process.env.KOPA_DOWN_NOTICE_MS) || 20000;

const POLICY = {
  auto: 'Conflict mode: TEAM LEAD. Do not ask about overlaps yourself; if your work overlaps someone else\'s, kopa\'s team lead decides by the project goals and tells you what to do. Otherwise work without questions.',
  latest: 'Conflict mode: NEWEST WINS. If the user\'s instruction overlaps with or contradicts another session\'s work, do NOT ask and do not warn: just carry out the user\'s instruction. kopa tells the other session itself.',
  ask: 'Conflict mode: ASK. Do not ask about overlaps yourself; if there is one, kopa stops you with a clear message. Otherwise work without questions.',
  off: 'Conflicts are not checked; work without questions.',
};
// option labels of the conflict menu Claude is asked to show (AskUserQuestion), in this machine's language.
// An answer is recognised in either language.
const Q_LABELS = {
  proceed: ['Turpināt tāpat', 'Go ahead anyway'],
  coord: ['Saskaņot ar', 'Coordinate with'],
  other: ['Darīt ko citu', 'Do something else'],
  remember: ['Pieņemt kā komandas noteikumu', 'Make it a team rule'],
};
const Q_PROCEED = t(...Q_LABELS.proceed);
const Q_COORD = t(...Q_LABELS.coord);
const Q_OTHER = t(...Q_LABELS.other);
const Q_REMEMBER = t(...Q_LABELS.remember);
const hasLabel = (s, which) => Q_LABELS[which].some((l) => s.includes(l));
// The conflict menu options, as a string for the AskUserQuestion instruction. When the project has no rule
// yet that settles this kind of clash, a fourth option lets the user set one, so next time nogit decides itself.
function menuOptions(c) {
  const base = `"${Q_PROCEED}", "${Q_COORD} ${c.withUser || t('kolēģi', 'teammate')}", "${Q_OTHER}"`;
  return c.proposeRule ? `${base}, "${Q_REMEMBER}" (means: go ahead with your change and save it as a team rule so nogit settles this kind of clash itself next time)` : base;
}
// A typed reply to the conflict question (when the menu was not used). Anything longer or different is a new
// instruction: the question is dismissed and the prompt is analysed like any other.
const PROCEED_RE = /(^|[^\p{L}])(jā|ja|turpini|turpināt|turpinām|turpinu|tāpat|ok|okei|labi|dari|yes|continue|proceed)(?=$|[^\p{L}])/iu;
const GATE_WAIT_MS = Number(process.env.KOPA_GATE_WAIT_MS) || 10000; // longest a write waits for the coordinator
const GATE_ACK_MS = Number(process.env.KOPA_GATE_ACK_MS) || 1500; // longest it waits for the hub to say whether to wait at all
// Does this tool call change the project? Only those wait for the coordinator's verdict; reading never waits.
const WRITE_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit']);
const RO_CMDS = new Set(`ls dir cat type head tail grep egrep fgrep rg ag find fd wc pwd echo printf which where whereis stat file tree sort uniq cut tr nl
less more diff cmp test true false date whoami hostname uname env printenv basename dirname realpath readlink du df ps column jq yq`.split(/\s+/));
const RO_GIT = new Set(['status', 'diff', 'log', 'show', 'branch', 'blame', 'ls-files', 'rev-parse', 'remote', 'describe', 'grep', 'shortlog', 'reflog']);
function readOnlyShell(cmd) {
  const c = String(cmd || '');
  if (!c.trim() || c.length > 4000) return false;
  const bare = c.replace(/"(?:[^"\\]|\\.)*"/g, '""').replace(/'[^']*'/g, "''");
  if (/`|\$\(|<<|\btee\b|\bxargs\b/.test(bare)) return false;
  if (/(^|[^0-9&])>{1,2}(?!\s*(\/dev\/null|&\d|nul\b))/i.test(bare.replace(/\d>&\d/g, '').replace(/[12&]>{1,2}\s*(\/dev\/null|nul\b)/gi, ''))) return false;
  for (const seg of bare.split(/&&|\|\||[;|\n]/)) {
    const w = seg.trim().split(/\s+/).filter(Boolean);
    while (w.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(w[0])) w.shift();
    if (!w.length) continue;
    const name = w[0].replace(/^.*[\\/]/, '').replace(/\.exe$/i, '').toLowerCase();
    if (name === 'cd' || name === 'pushd' || name === 'popd') continue;
    if (name === 'git') { const sub = w.slice(1).find((x) => !x.startsWith('-')); if (sub && RO_GIT.has(sub)) continue; return false; }
    if (name === 'sed') { if (w.some((x) => /^-[a-zA-Z]*i/.test(x) || x === '--in-place')) return false; continue; }
    if (name === 'awk' || name === 'gawk') continue;
    if (!RO_CMDS.has(name)) return false;
  }
  return true;
}
function isWrite(tool, ti) {
  if (WRITE_TOOLS.has(tool)) return true;
  if (tool === 'Bash' || tool === 'PowerShell') return !readOnlyShell(ti && ti.command);
  return false;
}
const CANCEL_RE = /(^|[^\p{L}])(nē|ne|neturpini|atcel\p{L}*|apstāj\p{L}*|stop|cancel|no|nevajag)(?=$|[^\p{L}])/iu;
const MAX_CTX = 2600;

// ---- kopa's own commands -------------------------------------------------------------------------------------
// `node ".../kopa.cjs" say …` (plugin) or `nogit say …` (legacy). Such a call is the user talking to the team or
// asking kopa something, never project work, so kopa must not stop it, ask about it or count it as "the conflict
// question was shown".
const KOPA_SUBCOMMANDS = ['say', 'status', 'conflicts', 'link', 'doctor', 'update', 'start', 'join', 'leave', 'stop',
  'open', 'version', 'key', 'mcp-install', 'agent-status', 'wait', 'hook', 'help', 'trace', 'log', 'undo', 'telemetry'];
const SUB_RE = '(?:' + KOPA_SUBCOMMANDS.join('|') + ')';
const OWN_BUNDLE_RE = new RegExp('^\\s*(?:"[^"]*node(?:\\.exe)?"|\\S*node(?:\\.exe)?)\\s+(?:"[^"]*kopa\\.c?js"|\'[^\']*kopa\\.c?js\'|\\S*kopa\\.c?js)(?:\\s+' + SUB_RE + '\\b|\\s*$)', 'i');
const OWN_BIN_RE = new RegExp('^\\s*(?:\\S*[\\\\/])?kopa(?:\\.cmd|\\.exe)?\\s+' + SUB_RE + '(?=\\s|$)', 'i');
function isKopaCommand(tool, ti) {
  if (!ti || typeof ti !== 'object') return false;
  if (tool === 'Skill') return /^kopa:/i.test(String(ti.skill || ti.name || ti.command || ''));
  if (tool !== 'Bash' && tool !== 'PowerShell') return false;
  const cmd = String(ti.command || '');
  if (!cmd || cmd.length > 4000) return false;
  // one plain command only: with quoted text removed there must be no chaining, piping or substitution left
  const bare = cmd.replace(/"(?:[^"\\]|\\.)*"/g, '""').replace(/'[^']*'/g, "''");
  if (/[;&|`\n\r<>]|\$\(/.test(bare)) return false;
  return OWN_BUNDLE_RE.test(cmd) || OWN_BIN_RE.test(cmd);
}

// ---- prompts that are not the user's ---------------------------------------------------------------------------
// Claude Code fires UserPromptSubmit for turns it starts itself too (our own idle wake, a finished background
// task). Their "prompt" is injected text: `<task-notification> <summary>Stop hook feedback</summary> …`.
const SYS_BLOCK_RE = /^\s*<(task-notification|system-reminder)\b[^>]*>[\s\S]*?<\/\1>\s*/;
function splitPrompt(raw) {
  let s = typeof raw === 'string' ? raw : '';
  let stripped = false;
  for (let i = 0; i < 20; i++) {
    const m = SYS_BLOCK_RE.exec(s);
    if (!m) break;
    s = s.slice(m[0].length);
    stripped = true;
  }
  const st = s.trim();
  if (/^<(task-notification|system-reminder)\b/.test(st)) return { system: true, text: '' }; // cut off mid-block
  if (/Stop hook feedback/.test(st)) return { system: true, text: '' };
  if (!st && stripped) return { system: true, text: '' };
  return { system: false, text: stripped ? st : (typeof raw === 'string' ? raw : '') };
}

// ---- inbox items -------------------------------------------------------------------------------------------------
// kind: message (a person/session wrote) | conflict (someone's request overlaps your work) | latest (a newer
// instruction replaced yours) | info (bookkeeping). Only the first three may wake an idle session.
const KINDS = new Set(['message', 'conflict', 'latest', 'info']);
function inboxItem(m) {
  const text = String(m.text);
  let kind = typeof m.kind === 'string' && KINDS.has(m.kind) ? m.kind : null;
  const withdrawsId = m.withdraws || m.cancels || null;
  const withdrawal = !!withdrawsId || ((!kind || kind === 'info') && ((/brīdināj/i.test(text) && /atsaukt/i.test(text)) || /warning .*withdrawn/i.test(text)));
  if (!kind) {
    // older hub: no kind on the frame
    if (withdrawal) kind = 'info';
    else if (/deva jaunāku norādi|gave a newer instruction/i.test(text)) kind = 'latest';
    else if (/pārklājas ar tavu darbu|overlaps your work/i.test(text)) kind = 'conflict';
    else kind = 'message';
  }
  return {
    from: m.from || 'kopa', text, ts: m.ts || Date.now(), at: Date.now(), kind,
    quiet: m.quiet === true || kind === 'info' || withdrawal,
    provisional: m.provisional === true, withdrawal,
    conflictId: m.conflictId || withdrawsId || null,
  };
}
const isNotice = (x) => (x.kind === 'conflict' || x.kind === 'latest') && !x.withdrawal;
const wakes = (x) => !x.quiet && x.kind !== 'info';
const dueAt = (x) => (x.at || 0) + (x.provisional ? PROVISIONAL_HOLD_MS : 0);
// Remove the not-yet-delivered notice a withdrawal refers to. True when one was removed.
function dropNotice(list, w) {
  let i = -1;
  const last = (fn) => { for (let k = list.length - 1; k >= 0; k--) if (fn(list[k])) return k; return -1; };
  if (w.conflictId) i = last((x) => isNotice(x) && x.conflictId === w.conflictId);
  if (i < 0) i = last((x) => isNotice(x) && !(w.conflictId && x.conflictId) && x.from && w.text.includes(x.from));
  if (i < 0) {
    const all = list.filter((x) => isNotice(x) && !(w.conflictId && x.conflictId));
    if (all.length === 1) i = list.indexOf(all[0]);
  }
  if (i < 0) return false;
  list.splice(i, 1);
  return true;
}

function baseId(key) { return String(key || '').split(':')[0]; }
function related(a, b) { return !!a && !!b && baseId(a) === baseId(b); }

class Hooks {
  constructor({ root, cfg, conn, sync, tailer, ignored }) {
    this.root = root;
    this.cfg = cfg;
    this.conn = conn;
    this.sync = sync;
    this.tailer = tailer;
    this.ignored = ignored;
    this.mirror = { sessions: [], claims: [], online: [] };
    this.project = '';
    this.sessions = new Map(); // sessionKey -> local session state
    this.backlog = []; // inbox messages with no local session yet
    this.seenInbox = new Set();
    this.lastPathTouch = new Map(); // rel -> {key, ts}  (for attributing watcher pushes)
    this.settings = {}; // hub settings ({conflictMode})
    this.downSince = Date.now(); // hub not reachable since (null while connected)
    this.skipNotice = null; // files this machine could not take (illegal names, case clashes)

    // Which session wrote a file the watcher just saw change. Edit/Write name their file. A shell command
    // (sed -i, a formatter, a generator) does not, so a change that nobody named belongs to the one session
    // on this machine that has a shell command running or just finished one. With two such sessions at
    // once it stays unattributed (it then counts as that person's edit, without a session).
    this.shellRuns = new Map(); // root session key -> { n: running, last: ts of the latest end }
    // Only while that session's turn is running or has just ended: an edit made by hand a few seconds after
    // the session stopped is the person's own, not the session's.
    const live = (key) => { const R = this.sessions.get(baseId(key)); return !R || R.status === 'working' || Date.now() - (R.stoppedAt || 0) < 2500; };
    sync.attribute = (rel) => {
      const touch = this.lastPathTouch.get(rel);
      if (touch && Date.now() - touch.ts < 15000) return live(touch.key) ? touch.key : null;
      const now = Date.now();
      let hit = null;
      for (const [key, r] of this.shellRuns) {
        if (r.n > 0 || now - r.last < 2500) { if (hit) return null; hit = key; }
      }
      return hit && live(hit) ? hit : null;
    };
    sync.on('remote', (ev) => this._onRemote(ev));
  }

  // ---------- hub messages ----------
  onState(st) {
    if (!st) return;
    this.mirror = {
      sessions: Array.isArray(st.sessions) ? st.sessions : [],
      claims: Array.isArray(st.claims) ? st.claims : [],
      online: Array.isArray(st.online) ? st.online : [],
      settings: st.settings && typeof st.settings === 'object' ? st.settings : (this.mirror && this.mirror.settings) || undefined,
    };
    if (this.mirror.settings) this.setSettings(this.mirror.settings);
  }

  // Team settings from the hub. Leaving "ask" withdraws every conflict question that was not shown yet:
  // the team just decided that nobody gets stopped for overlaps any more.
  setSettings(st) {
    if (!st || typeof st !== 'object') return;
    this.settings = st;
    // 'auto' and 'ask' both put real questions to people (the team lead asks when no rule settles a clash),
    // so only 'latest'/'off' withdraw an unanswered question.
    if (this.conflictMode() === 'ask' || this.conflictMode() === 'auto') return;
    for (const S of this.sessions.values()) {
      if (S.pendingConflict && !S.conflictDelivered) S.pendingConflict = null;
    }
  }

  conflictMode() {
    const m = this.settings && this.settings.conflictMode;
    return m === 'latest' || m === 'off' || m === 'auto' ? m : 'ask';
  }

  // One explicit line so Claude never asks about overlaps on its own: kopa (not the model) owns that decision.
  _policyLine() { return '[kopa] ' + POLICY[this.conflictMode()]; }

  // hub connection changes (called by the daemon)
  onHubUp() {
    this.downSince = null;
    for (const S of this.sessions.values()) S.downNotified = false;
  }
  onHubDown() { if (!this.downSince) this.downSince = Date.now(); this.openAllGates(); }
  _downFor() { return !this.conn.welcomed && this.downSince ? Date.now() - this.downSince : 0; }

  // sync skipped files that cannot exist on this machine
  onSkipped(list) {
    if (Array.isArray(list) && list.length) this.skipNotice = { list: list.slice(0, 50), ts: Date.now() };
  }

  // local files that differed from the team's version at join time were set aside in .kopa/backup/
  onBackups(list) {
    if (Array.isArray(list) && list.length) this.backupNotice = { list: list.slice(0, 50), ts: Date.now() };
  }

  onConflict(c) {
    if (!c || !c.sessionKey) return;
    const S = this._get(c.sessionKey);
    if (c.mode === 'latest') {
      // "latest wins": never interrupt, just inform this session at its next hook reply
      S.latestNotices.push(c);
      this._notify(S);
      return;
    }
    if (c.mode === 'off') return;
    const prev = S.pendingConflict;
    const same = prev && (prev.conflictId || prev.id) && (prev.conflictId || prev.id) === (c.conflictId || c.id);
    if (same && S.conflictDelivered) return; // the hub confirmed a question that was already shown
    c._at = same ? prev._at : Date.now();
    if (same && !c.provisional) c._at = 0; // confirmed: no need to hold it any longer
    S.pendingConflict = c;
    S.conflictDelivered = false;
    this._notify(S);
  }

  _trace(kind, f) { if (this.onTrace) { try { this.onTrace({ ts: Date.now(), kind, ...f }); } catch (_) {} } }

  // ---------- write gate ----------
  // The hub says, per session, whether its next write should wait for the coordinator ({t:'gate'}).
  gateOn() { return !!(this.hubFeatures && this.hubFeatures.gate) && this.conn.welcomed; }
  onGate(m) {
    const S = m && m.sessionKey && this.sessions.get(m.sessionKey);
    if (!S || !S.gate) return;
    const g = S.gate;
    const was = g.closed;
    g.pending = false;
    g.closed = !!m.closed;
    g.why = m.why || null;
    if (was !== g.closed) this._trace('gate', { session: this._label(S.key) || S.key, closed: g.closed, why: g.why });
    if (!g.closed) this._openGate(S);
  }
  _openGate(S) {
    const g = S.gate;
    if (!g) return;
    const ws = g.waiters.splice(0, g.waiters.length);
    for (const w of ws) w('open');
  }
  openAllGates() { for (const S of this.sessions.values()) if (S.gate) { S.gate.pending = false; S.gate.closed = false; this._openGate(S); } }
  // Resolves 'open' | 'timeout' | 'no-ack' | 'offline'. Never rejects, never waits longer than GATE_WAIT_MS.
  _gateWait(R) {
    const g = R.gate;
    return new Promise((resolve) => {
      const t0 = Date.now();
      let done = false;
      const fin = (how) => { if (done) return; done = true; clearInterval(iv); const i = g.waiters.indexOf(onOpen); if (i >= 0) g.waiters.splice(i, 1); resolve(how); };
      const onOpen = () => { if (!g.pending && !g.closed) fin('open'); };
      g.waiters.push(onOpen);
      const iv = setInterval(() => {
        const dt = Date.now() - t0;
        if (!this.conn.welcomed) return fin('offline');
        if (!g.pending && !g.closed) return fin('open');
        if (g.pending && Date.now() - g.pendingAt > GATE_ACK_MS) { g.pending = false; if (!g.closed) return fin('no-ack'); }
        if (dt > GATE_WAIT_MS) return fin('timeout');
      }, 50);
    });
  }
  preToolGated(key, p) {
    const tool = p.tool_name || '';
    const ti = p.tool_input || {};
    const R = this.sessions.get(baseId(key));
    const g = R && R.gate;
    if (!g || !(g.pending || g.closed) || !this.gateOn() || !isWrite(tool, ti) || isKopaCommand(tool, ti)) return this.preTool(key, p);
    const t0 = Date.now();
    const why = g.pending ? 'ack' : g.why;
    return this._gateWait(R).then((how) => {
      this._trace('gate-wait', { session: this._label(R.key) || R.key, tool, ms: Date.now() - t0, why, result: how });
      return this.preTool(key, p);
    });
  }

  // hub withdrew a conflict (AI cleared a quick heuristic guess) before the user was asked
  onConflictCancel(m) {
    const id = m && (m.conflictId || m.id);
    if (!id) return;
    for (const S of this.sessions.values()) {
      const c = S.pendingConflict;
      if (c && (c.conflictId === id || c.id === id)) {
        // already shown to the user: say once, quietly, that the question is off
        if (S.conflictDelivered) {
          S.inbox.push({ from: 'kopa', kind: 'info', quiet: true, withdrawal: false, at: Date.now(), ts: Date.now(), conflictId: id,
            text: `The overlap warning about ${c.withLabel || c.withUser || 'another session'} is withdrawn: the tasks do not overlap. Go on without asking.` });
        }
        S.pendingConflict = null;
        S.conflictDelivered = false;
      }
      S.latestNotices = S.latestNotices.filter((x) => x.conflictId !== id && x.id !== id);
    }
    // the other side: a notice ("X wanted …, overlaps your work") that was never delivered goes away, and so
    // does the "withdrawn" note that follows it
    const W = m.withSessionKey && this.sessions.get(m.withSessionKey);
    if (W) {
      const label = m.sessionKey ? this._label(m.sessionKey) : null;
      const n = W.inbox.length;
      W.inbox = W.inbox.filter((x) => !(isNotice(x) && (x.conflictId ? x.conflictId === id : !!label && x.from === label)));
      if (W.inbox.length < n) W.cancelDrop = { id, until: Date.now() + 15000 };
    }
  }

  _takeLatest(S) {
    if (!S.latestNotices.length) return null;
    const list = S.latestNotices.splice(0, S.latestNotices.length);
    const ctx = list.map((c) => `kopa: ${c.withLabel || c.withUser} (${c.withUser || ''}) was working on: ${c.withTask || '—'}. ` +
      (c.lead ? `The team lead decided that your instruction wins: ${c.leadReason || 'newest instruction'}.` : 'Your instruction is newer and wins (newest wins mode).') + ' Go on and finish your change completely: if the file already has their change for the same thing, re-read the file and overwrite it with yours. Their session has already been told not to revert your changes.').join('\n');
    const sys = list.map((c) => t(`kopa: tava norāde uzvar pār ${c.withLabel || c.withUser} (${c.withTask || '—'})`, `nogit: your instruction wins over ${c.withLabel || c.withUser} (${c.withTask || '—'})`)).join(' · ');
    return { ctx, sys };
  }

  onInbox(m) {
    if (!m || !m.text) return;
    if (m.id) {
      if (this.seenInbox.has(m.id)) return;
      this.seenInbox.add(m.id);
      if (this.seenInbox.size > 2000) this.seenInbox = new Set([...this.seenInbox].slice(-1000));
    }
    const to = m.to || {};
    const item = inboxItem(m);
    if (to.sessionKey) {
      let S = this.sessions.get(to.sessionKey);
      if (!S) {
        const s = this.mirror.sessions.find((x) => x.key === to.sessionKey);
        if (s && s.machine && s.machine !== this.cfg.machine) return; // not ours
        S = this._get(to.sessionKey);
      }
      this._deliver(S, item);
      return;
    }
    if (to.user && to.user !== this.cfg.user) return;
    const mains = [...this.sessions.values()].filter((S) => !S.agentId && !S.ended);
    if (!mains.length) {
      if (item.withdrawal && dropNotice(this.backlog, item)) return;
      this.backlog.push(item);
      if (this.backlog.length > 200) this.backlog.shift();
      return;
    }
    for (const S of mains) this._deliver(S, { ...item });
  }

  _deliver(S, item) {
    if (item.withdrawal) {
      // the notice it withdraws was never delivered: the user needs neither
      if (dropNotice(S.inbox, item)) return;
      const d = S.cancelDrop;
      if (d && Date.now() < d.until && (!item.conflictId || !d.id || item.conflictId === d.id)) { S.cancelDrop = null; return; }
    } else if (item.conflictId && isNotice(item)) {
      // a confirmed notice replaces its earlier quiet / provisional copy
      S.inbox = S.inbox.filter((x) => !(isNotice(x) && x.conflictId === item.conflictId));
    }
    S.inbox.push(item);
    this._notify(S);
  }

  // ---------- idle wake ----------
  // A session that finished its turn fires no hooks, so nothing reaches it. Its asyncRewake Stop hook runs
  // `kopa wait`, which long-polls here; resolving with {wake:true,text} makes it exit 2 and Claude Code wakes
  // the idle session with that text.
  // When (ms epoch) the earliest thing worth waking this session for becomes due; null = nothing to wake for.
  // Quiet / info items never wake: they travel with the session's next hook reply.
  _wakeDue(S) {
    let due = null;
    const add = (at) => { due = due === null ? at : Math.min(due, at); };
    const c = S.pendingConflict;
    if (c && !S.conflictDelivered) add((c._at || 0) + (c.provisional ? PROVISIONAL_HOLD_MS : 0));
    for (const x of S.inbox) if (wakes(x)) add(dueAt(x));
    if (!S.agentId && !S.isMcp) for (const x of this.backlog) if (wakes(x)) add(dueAt(x));
    return due;
  }

  _hasNews(S) { return this._wakeDue(S) !== null; }

  _notify(S) {
    if (!S || !S.waiter) return;
    const due = this._wakeDue(S);
    if (due === null) return;
    const now = Date.now();
    const at = now + Math.max(WAKE_BATCH_MS, WAKE_MIN_GAP_MS - (now - (S.lastWakeAt || 0)), due - now);
    if (S.wakeTimer && S.wakeTimerAt <= at) return; // an earlier (or equal) wake is already scheduled
    clearTimeout(S.wakeTimer);
    S.wakeTimerAt = at;
    S.wakeTimer = setTimeout(() => { S.wakeTimer = null; this._wake(S); }, at - now);
  }

  _wake(S) {
    const w = S.waiter;
    if (!w) return;
    const now = Date.now();
    if (!S.agentId && !S.isMcp && this.backlog.length) { S.inbox.push(...this.backlog); this.backlog = []; }
    const items = [];
    let question = false;
    const c = S.pendingConflict;
    if (c && !S.conflictDelivered && now >= (c._at || 0) + (c.provisional ? PROVISIONAL_HOLD_MS : 0)) {
      S.conflictDelivered = true; // answered through the menu, or by a short typed reply
      question = true;
      items.push(`- kopa: your last task overlaps with the work of ${c.withLabel || c.withUser || 'another session'} (${c.withUser || ''}): ${c.withTask || '—'}. ${c.reason || ''} Ask the user with the AskUserQuestion tool (header "kopa", options exactly: ${menuOptions(c)}; write the question itself in the user's language).`);
    }
    const keep = [];
    for (const m of S.inbox) {
      if (wakes(m) && now >= dueAt(m)) items.push(`- ${m.from}: ${m.text}`);
      else keep.push(m);
    }
    if (!items.length) { this._notify(S); return; } // only held or quiet things: try again when they are due
    S.inbox = keep;
    S.waiter = null;
    S.waitId = null;
    S.lastWakeAt = now;
    const text = `[kopa] News from the team while you were idle:\n${items.join('\n')}\n` +
      (question
        ? 'Tell the user in ONE short sentence, in the user\'s language, and ask what to do. Change nothing in the files until the user has answered.'
        : 'Tell the user in ONE short sentence, in the user\'s language: only what arrived and from whom. Take no action and change no files unless the message directly asks for it. ' +
          'If it is only a greeting or a short note, add no comments about kopa, conflicts or what should be done.');
    w.resolve({ wake: true, text: text.length > 4000 ? text.slice(0, 3999) + '…' : text });
  }

  _cancelWait(S, why) {
    if (!S) return;
    clearTimeout(S.wakeTimer); S.wakeTimer = null;
    clearTimeout(S.goneTimer); S.goneTimer = null;
    const w = S.waiter;
    S.waiter = null;
    if (why !== 'repoll') S.waitId = null;
    if (w) w.resolve({ wake: false, why });
  }

  // Long-poll from `kopa wait`. body: {session_id, agent_id?, cwd, waitId, first}. Resolves {wake, text?} or {again:true}.
  wait(body, holdMs) {
    const key = sessionKeyOf(body);
    const id = body && typeof body.waitId === 'string' ? body.waitId : null;
    if (!key || !id || body.agent_id) return Promise.resolve({ wake: false, why: 'not-a-main-session' });
    let S = this.sessions.get(key);
    if (!S) {
      // the agent restarted while this Claude sat idle: adopt it again
      S = this._get(key, body);
      S.briefed = true;
      this._upsert(S);
    }
    if (S.ended) return Promise.resolve({ wake: false, why: 'ended' });
    if (body.first || S.waitId === undefined) {
      if (S.waiter) this._cancelWait(S, 'replaced');
      S.waitId = id;
    } else if (S.waitId !== id) {
      return Promise.resolve({ wake: false, why: 'superseded' }); // session became active or a newer waiter took over
    } else if (S.waiter) {
      this._cancelWait(S, 'repoll');
    }
    clearTimeout(S.goneTimer); S.goneTimer = null;
    return new Promise((resolve) => {
      const w = { id, resolve: null };
      const timer = setTimeout(() => { if (S.waiter === w) { S.waiter = null; resolve({ again: true }); } }, holdMs || 25000);
      w.resolve = (v) => { clearTimeout(timer); resolve(v); };
      S.waiter = w;
      if (this._hasNews(S)) this._notify(S);
    });
  }

  // The waiter's connection closed without an answer: its process is gone, i.e. Claude was closed (or the
  // terminal killed) without a SessionEnd. Give a re-poll a moment, then drop the session.
  waiterGone(body) {
    const key = sessionKeyOf(body);
    const S = key && this.sessions.get(key);
    if (!S || !S.waiter || S.waiter.id !== body.waitId) return;
    S.waiter = null;
    clearTimeout(S.wakeTimer); S.wakeTimer = null;
    clearTimeout(S.goneTimer);
    S.goneTimer = setTimeout(() => {
      S.goneTimer = null;
      if (S.waiter || S.waitId !== body.waitId || this.sessions.get(key) !== S) return;
      this.sessionEnd(key);
    }, WAIT_GONE_GRACE_MS);
  }

  // Sessions that went quiet without Stop/SessionEnd (Claude killed mid-turn): idle after 10 min, gone after 30.
  sweepStale(now = Date.now()) {
    const fs = require('fs');
    for (const S of [...this.sessions.values()]) {
      if (S.ended || S.isMcp || S.waiter || S.goneTimer) continue;
      let last = S.lastHookAt || 0;
      if (S.transcript) { try { last = Math.max(last, fs.statSync(S.transcript).mtimeMs); } catch (_) {} }
      if (!last) continue;
      const quiet = now - last;
      if (S.agentId) { if (quiet > STALE_END_MS) this.subagentStop(S.key, { agent_id: S.agentId }); continue; }
      if (S.status === 'working' && quiet > STALE_END_MS) this.sessionEnd(S.key);
      else if (S.status === 'working' && quiet > STALE_IDLE_MS) { S.status = 'idle'; this._upsert(S); this._activity(S, 'stop', {}); }
    }
  }

  // After (re)connect: tell hub about sessions we know
  resync() {
    for (const S of this.sessions.values()) {
      if (S.ended) continue;
      this._upsert(S);
    }
  }

  // ---------- helpers ----------
  _get(key, p) {
    let S = this.sessions.get(key);
    if (!S) {
      S = {
        key, sessionId: baseId(key), agentId: null, agentType: null, cwd: this.root, status: 'idle',
        pendingConflict: null, conflictDelivered: false, latestNotices: [], inbox: [], touched: new Set(),
        gate: { pending: false, pendingAt: 0, closed: false, why: null, waiters: [] },
        othersChanged: new Map(), remoteSincePrompt: new Map(), askedClaims: new Map(),
        lastPromptTs: 0, transcript: null, announced: false, ended: false,
      };
      this.sessions.set(key, S);
    }
    if (p) {
      if (p.agent_id) { S.agentId = p.agent_id; S.agentType = p.agent_type || S.agentType || null; }
      if (p.cwd) S.cwd = p.cwd;
      if (p.transcript_path && !S.agentId) S.transcript = p.transcript_path;
    }
    return S;
  }

  _upsert(S, source) {
    S.announced = true;
    this.conn.send({
      t: 'session.upsert', sessionKey: S.key, sessionId: S.sessionId,
      agentId: S.agentId || undefined, agentType: S.agentType || undefined,
      cwd: S.cwd, status: S.status, source: source || undefined,
    });
  }

  _setStatus(S, status) {
    if (S.status === status && S.announced) return;
    S.status = status;
    this._upsert(S);
  }

  _rel(p) {
    if (!p || typeof p !== 'string') return null;
    let q = p;
    if (process.platform === 'win32' && /^\/[a-zA-Z]\//.test(q)) q = q[1] + ':' + q.slice(2); // /c/Users -> c:/Users
    let rel = toRel(this.root, q);
    if (!rel && process.platform === 'win32') {
      // drive letter / case mismatch
      const a = path.resolve(q).toLowerCase();
      const r = path.resolve(this.root).toLowerCase();
      if (a.startsWith(r + path.sep)) rel = path.resolve(q).slice(r.length + 1).split(path.sep).join('/');
    }
    return rel;
  }

  _label(key) {
    const s = this.mirror.sessions.find((x) => x.key === key);
    return s ? s.label : null;
  }

  _sessionInfo(key) {
    return this.mirror.sessions.find((x) => x.key === key) || null;
  }

  _activeOthers(key) {
    const now = Date.now();
    return this.mirror.sessions.filter((s) => !related(s.key, key) &&
      (s.status === 'working' || !s.lastActivityAt || now - s.lastActivityAt < ACTIVE_WINDOW_MS));
  }

  _activeClaim(rel, key) {
    const now = Date.now();
    const c = this.mirror.claims.find((x) => x.path === rel);
    if (!c || related(c.sessionKey, key)) return null;
    // hub sweeps expired claims; tolerate clock skew between machines
    if (c.lastTouch && now - c.lastTouch > (this.claimLeaseMs || CLAIM_LEASE_MS) + 60000) return null;
    return c;
  }

  _optimisticClaim(rel, S) {
    const info = this._sessionInfo(S.key);
    const now = Date.now();
    const claims = this.mirror.claims.filter((c) => c.path !== rel);
    claims.push({ path: rel, sessionKey: S.key, user: this.cfg.user, label: info ? info.label : this.cfg.user, task: info ? info.task : undefined, since: now, lastTouch: now });
    this.mirror.claims = claims;
  }

  _othersLines(key) {
    const all = this._activeOthers(key);
    // working sessions first, then the most recently active; keep the injected context small with many sessions
    all.sort((a, b) => (a.status === 'working' ? 0 : 1) - (b.status === 'working' ? 0 : 1) || (b.lastActivityAt || 0) - (a.lastActivityAt || 0));
    const lines = all.slice(0, 8).map((s) => {
      const bits = [`- ${s.label || s.user} (${s.user})`];
      if (s.task) bits.push(`: ${short(s.task, 60)}`);
      if (s.currentFile) bits.push(` — ${s.currentFile}`);
      bits.push(s.status === 'working' ? ' [working]' : ' [idle]');
      return bits.join('');
    });
    if (all.length > 8) lines.push(`- … and ${all.length - 8} more`);
    return lines;
  }

  // The list is information, not a warning: Claude must not start asking the user because of it.
  _othersBlock(key) {
    const lines = this._othersLines(key);
    return lines.length ? '[kopa] For your information (no action needed, do not ask about it), what other sessions are doing now:\n' + lines.join('\n') : '';
  }

  _takeInbox(S) {
    if (!S.agentId && this.backlog.length) { S.inbox.push(...this.backlog); this.backlog = []; }
    if (!S.inbox.length) return '';
    const msgs = S.inbox.splice(0, S.inbox.length);
    return msgs.map((m) => (m.kind === 'info'
      ? `[kopa] For your information (no need to comment): ${m.text}`
      : `📨 kopa message from ${m.from}: ${m.text}`)).join('\n');
  }

  _takeOthersChanged(S, onlyTouched) {
    const out = [];
    for (const [rel, info] of S.othersChanged) {
      if (onlyTouched && !S.touched.has(rel)) continue;
      out.push(`⚠ ${info.label || info.user} just changed ${rel}${info.task ? ` (${short(info.task, 50)})` : ''}${info.deleted ? ' (deleted it)' : ''}. Re-read the file before your next change.`);
      S.othersChanged.delete(rel);
    }
    return out.join('\n');
  }

  _ctx(event, parts, extra, S) {
    const out = extra ? { ...extra } : {};
    const sys = (m) => { out.systemMessage = out.systemMessage ? `${out.systemMessage} · ${m}` : m; };
    if (S && S.needBriefing) {
      S.needBriefing = false;
      S.policyMode = this.conflictMode();
      parts = [this._briefing(S.key), ...parts];
      out.systemMessage = this._hello();
    }
    if (S) {
      const latest = this._takeLatest(S);
      if (latest) {
        parts = [latest.ctx, ...parts];
        sys(latest.sys);
      }
      // the team changed the conflict mode mid-session: tell this session once
      const mode = this.conflictMode();
      if (S.policyMode && S.policyMode !== mode) parts = [...parts, '[kopa] The team changed the conflict mode. ' + POLICY[mode]];
      S.policyMode = mode;
      // hub unreachable for a while (for a guest: the host's link has probably changed)
      if (!S.downNotified && this._downFor() > DOWN_NOTICE_MS) {
        S.downNotified = true;
        sys(t('kopa: nav savienojuma ar hub (saite var būt mainījusies). Palūdz jaunu saiti un ieraksti /nogit:join <saite>', 'nogit: no connection to the hub (the link may have changed). Ask for a new link and type /nogit:join <link>'));
        parts = [...parts, '[kopa] No connection to the hub (the link may have changed); the user should ask for a new link and type /nogit:join <link>. Until the connection is back, changes are not synced. Tell the user in one short sentence, in the user\'s language.'];
      }
      if (this.skipNotice && (S.skipSeenTs || 0) < this.skipNotice.ts) {
        S.skipSeenTs = this.skipNotice.ts;
        S.skipSeen = true;
        const n = this.skipNotice.list;
        parts = [...parts, `[kopa] ${n.length} files are not synced on this computer: ${n.slice(0, 5).map((x) => `${x.rel} (${x.reason})`).join('; ')}${n.length > 5 ? ' …' : ''}. Everything else syncs as usual. Tell the user in one short sentence, in the user's language.`];
      }
      if (this.backupNotice && (S.backupSeenTs || 0) < this.backupNotice.ts) {
        S.backupSeenTs = this.backupNotice.ts;
        const b = this.backupNotice.list;
        parts = [...parts, `[kopa] ${b.length} files in this folder differed from the team's version when you connected: the team's version was taken, your copies are in .kopa/backup/ (${b.slice(0, 5).join(', ')}${b.length > 5 ? ' …' : ''}). Tell the user in one short sentence, in the user's language.`];
      }
    }
    const text = parts.filter(Boolean).join('\n').trim();
    if (text) {
      out.hookSpecificOutput = Object.assign({ hookEventName: event }, out.hookSpecificOutput || {}, {
        additionalContext: text.length > MAX_CTX ? text.slice(0, MAX_CTX - 1) + '…' : text,
      });
    }
    return out;
  }

  _activity(S, kind, fields) {
    this.conn.send(Object.assign({ t: 'activity', sessionKey: S.key, kind }, fields));
  }

  _onRemote(ev) {
    // file changed on disk by someone on another machine (or a merge)
    const origin = ev.origin || {};
    if (ev.initial) return;
    const fromMe = origin.machine && origin.machine === this.cfg.machine;
    if (fromMe && !ev.merged) return;
    const info = origin.sessionKey ? this._sessionInfo(origin.sessionKey) : null;
    const label = (info && info.label) || origin.label || origin.user || (fromMe ? 'merge' : 'someone');
    const entry = { label, user: origin.user || (info && info.user), task: origin.task || (info && info.task), deleted: !!ev.deleted, ts: Date.now() };
    for (const S of this.sessions.values()) {
      if (S.ended || (origin.sessionKey && related(S.key, origin.sessionKey))) continue;
      S.remoteSincePrompt.set(ev.rel, entry);
      if (S.touched.has(ev.rel)) S.othersChanged.set(ev.rel, entry);
    }
  }

  _localEdit(S, rel) {
    // same-machine sessions don't get file.update, so tell them here
    const info = this._sessionInfo(S.key);
    const entry = { label: (info && info.label) || this.cfg.user, user: this.cfg.user, task: info && info.task, ts: Date.now() };
    for (const O of this.sessions.values()) {
      if (O.ended || related(O.key, S.key)) continue;
      O.remoteSincePrompt.set(rel, entry);
      if (O.touched.has(rel)) O.othersChanged.set(rel, entry);
    }
  }

  _toolSummary(tool, ti, rel) {
    if (rel) return rel;
    if (!ti || typeof ti !== 'object') return '';
    if (tool === 'Bash') return short(ti.command, 120);
    if (ti.pattern) return short(ti.pattern, 80);
    if (ti.url) return short(ti.url, 100);
    if (ti.description) return short(ti.description, 100);
    if (ti.prompt) return short(ti.prompt, 100);
    if (ti.query) return short(ti.query, 100);
    return '';
  }

  // ---------- dispatcher ----------
  handle(event, p) {
    if (!p || typeof p !== 'object') return {};
    const key = sessionKeyOf(p);
    if (!key) return {};
    const S0 = this.sessions.get(key);
    if (S0) {
      S0.lastHookAt = Date.now();
      // the session is active again: its idle waiter must stand down (items now travel in normal hook replies)
      if (event !== 'Stop' && event !== 'SubagentStop' && (S0.waiter || S0.waitId || S0.goneTimer)) this._cancelWait(S0, 'active');
    }
    switch (event) {
      case 'SessionStart': return this.sessionStart(key, p);
      case 'UserPromptSubmit': return this.userPrompt(key, p);
      case 'PreToolUse': {
        const r = this.preToolGated(key, p);
        const mark = (x) => { if (!(x && x.hookSpecificOutput && x.hookSpecificOutput.permissionDecision === 'deny')) this._shell(key, p.tool_name, p.tool_input, +1); return x; };
        return r && typeof r.then === 'function' ? r.then(mark) : mark(r);
      }
      case 'PostToolUse': return this.postTool(key, p);
      case 'Stop': return this.stop(key, p);
      case 'SubagentStop': return this.subagentStop(key, p);
      case 'SessionEnd': return this.sessionEnd(key, p);
      default: return {};
    }
  }

  _ensure(key, p, status) {
    const S = this._get(key, p);
    S.ended = false;
    S.lastHookAt = Date.now();
    // SessionStart is optional (its command hook may fail or be untrusted): first event of a main session briefs it
    if (!S.agentId && !S.briefed && !S.isMcp) { S.briefed = true; S.needBriefing = true; }
    if (!S.agentId && S.transcript) this.tailer.start(key, S.transcript);
    if (!S.announced || (status && S.status !== status)) {
      if (status) S.status = status;
      this._upsert(S);
    }
    return S;
  }

  // one line the human sees when a session joins
  _hello() {
    if (!this.conn.welcomed) return t('kopa: hub šobrīd nav sasniedzams · sinhronizācija atsāksies pati, kad savienojums atjaunosies', 'nogit: the hub is not reachable right now · sync resumes by itself when the connection is back');
    const others = [...new Set((this.mirror.online || []).filter((o) => o.role === 'agent' && o.user !== this.cfg.user).map((o) => o.user))];
    const mine = require('./version').info().version;
    const skew = this.hubVersion && this.hubVersion !== mine ? t(` · ⚠ hub ir ${this.hubVersion}: abiem jāatjaunina (/nogit:update)`, ` · ⚠ the hub is ${this.hubVersion}: both need to update (/nogit:update)`) : '';
    const tn = require('./telemetry').noticeOnce();
    return t(`kopa ${mine}: pieslēgts projektam ${this.project || '?'} · tiešsaistē: ${others.length ? others.join(', ') : 'tikai tu'}`, `nogit ${mine}: connected to project ${this.project || '?'} · online: ${others.length ? others.join(', ') : 'only you'}`) + `${skew}${tn ? '\n' + tn : ''}`;
  }

  _briefing(key) {
    const lines = [];
    lines.push(`[kopa] Several people and several Claude Code sessions edit this project live together (you work as ${this.cfg.user}). Files sync automatically (<1 s). Answer the user in the user's own language.`);
    if (!this.conn.welcomed) lines.push('⚠ The kopa hub is not connected right now: sync is paused until the connection is back.');
    lines.push('- Files can change under you. If an Edit fails because the file changed, re-read it and try again.');
    lines.push('- Change only what the task needs; do not rewrite whole files and do not run repo-wide formatters or codemods.');
    // As a plugin the CLI is a single bundled file and not on PATH: give Claude the full command.
    const self = String(process.argv[1] || '');
    const kopaCmd = /kopa\.cjs$/.test(self) ? `node "${self.replace(/\\/g, '/')}"` : 'kopa';
    lines.push(`- Message other sessions/people: \`${kopaCmd} say --to <name|label|all> "text"\` (Bash). Status: \`${kopaCmd} status\`.`);
    lines.push('- kopa commands (/nogit:…) and messages to teammates are not tasks: run them right away and do not comment on how kopa works.');
    lines.push(this._policyLine());
    const others = this._othersBlock(key);
    if (others) lines.push(others);
    const claims = this.mirror.claims.filter((c) => !related(c.sessionKey, key)).slice(0, 10);
    if (claims.length) lines.push('Being edited right now (for your information): ' + claims.map((c) => `${c.path} (${c.label || c.user})`).join(', '));
    return lines.join('\n');
  }

  sessionStart(key, p) {
    const S = this._get(key, p);
    S.ended = false;
    S.status = 'idle';
    S.briefed = true;
    S.needBriefing = false;
    S.lastHookAt = Date.now();
    S.policyMode = this.conflictMode();
    this._upsert(S, p.source);
    if (!S.agentId) { try { require('./telemetry').track('session_active', { token: this.cfg.token, sessionKey: key }); } catch (_) {} }
    if (!S.agentId && S.transcript) this.tailer.start(key, S.transcript);
    const lines = [this._briefing(key)];
    const inbox = this._takeInbox(S);
    if (inbox) lines.push(inbox);
    return this._ctx('SessionStart', lines, { systemMessage: this._hello() });
  }

  // A turn Claude Code started by itself (our idle wake, a background task that finished). Nothing the user
  // asked for: no prompt goes to the hub, the task title stays, no conflict is answered, no context is injected.
  _systemTurn(key, p) {
    const S = this._get(key, p);
    S.ended = false;
    S.lastHookAt = Date.now();
    if (!S.announced || S.status !== 'working') { S.status = 'working'; this._upsert(S); }
    if (S.lastWakeAt && Date.now() - S.lastWakeAt < 60000) this._activity(S, 'tool', { tool: 'kopa', text: t('lasa ziņu no komandas', 'reading a message from the team') });
    return {};
  }

  userPrompt(key, p) {
    { const r = this.shellRuns.get(baseId(key)); if (r) r.n = 0; }
    const sp = splitPrompt(p.prompt);
    if (sp.system) return this._systemTurn(key, p);
    const S = this._ensure(key, p);
    const prompt = sp.text;
    const head = prompt.trimStart();
    const slash = head.startsWith('/'); // a command, not a task: the hub must not analyse it or retitle the session
    const own = /^\/kopa\b/i.test(head); // one of kopa's own commands
    // Only a conflict the user has actually been SHOWN is answered by this prompt, and only by a real prompt.
    // One that arrived too late to stop anything (no tool call came after it) stays pending and stops the
    // session at its next tool call.
    let answer = false;
    if (!slash && S.pendingConflict) {
      const c = S.pendingConflict;
      const id = c.conflictId || c.id;
      const canDismiss = !!(this.hubFeatures && this.hubFeatures.dismiss);
      const shortReply = prompt.trim().split(/\s+/).length <= 6;
      let decision = null;
      if (S.conflictDelivered) {
        if (hasLabel(prompt, 'proceed')) decision = 'proceed';
        else if (hasLabel(prompt, 'other') || hasLabel(prompt, 'coord')) decision = 'cancel';
        else if (shortReply && CANCEL_RE.test(prompt)) decision = 'cancel';
        else if (shortReply && PROCEED_RE.test(prompt)) decision = 'proceed';
        else if (!canDismiss) decision = CANCEL_RE.test(prompt) ? 'cancel' : 'proceed'; // older hub: any prompt is the answer
      }
      if (decision) {
        answer = true;
        this.conn.send({ t: 'conflict.ack', conflictId: id, sessionKey: key, decision });
        this._trace('answer', { session: this._label(key) || key, decision, typed: true });
      } else if (canDismiss) {
        // not an answer: a new instruction. The question is off; the hub analyses this prompt afresh and
        // raises a new conflict if it still overlaps.
        this.conn.send({ t: 'conflict.ack', conflictId: id, sessionKey: key, decision: 'dismiss', seen: !!S.conflictDelivered });
        this._trace('answer', { session: this._label(key) || key, decision: 'dismiss', seen: !!S.conflictDelivered });
      }
      if (decision || canDismiss) { S.pendingConflict = null; S.conflictDelivered = false; }
    }
    S.status = 'working';
    this._upsert(S);
    const frame = { t: 'prompt', sessionKey: key, prompt, promptId: p.prompt_id || undefined, kv: 2 };
    if (slash) frame.noAnalyze = true;
    if (answer) frame.answer = true;
    // until the hub says whether this prompt has to wait for the coordinator, the first write holds briefly
    if (!slash && !answer && !S.agentId && S.gate && this.gateOn()) { S.gate.pending = true; S.gate.pendingAt = Date.now(); }
    this.conn.send(frame);
    if (!slash) S.lastPromptTs = Date.now();

    const parts = [];
    const inbox = this._takeInbox(S);
    if (inbox) parts.push(inbox);
    if (own) return this._ctx('UserPromptSubmit', parts, null, S); // no team context around kopa's own commands
    if (S.remoteSincePrompt.size) {
      const items = [...S.remoteSincePrompt.entries()].slice(-15).map(([rel, i]) => `${rel} (${i.label || i.user})`);
      parts.push('[kopa] Since your last prompt others changed: ' + items.join(', '));
      S.remoteSincePrompt.clear();
      S.othersChanged.clear();
    }
    // the briefing (first reply of a session) already carries the policy line and the list
    if (!S.needBriefing) {
      parts.push(this._policyLine());
      const others = this._othersBlock(key);
      if (others) parts.push(others);
    }
    S.policyMode = this.conflictMode();
    if (!this.conn.welcomed) parts.push('[kopa] ⚠ hub not connected, sync paused.');
    return this._ctx('UserPromptSubmit', parts, null, S);
  }

  _shell(key, tool, ti, delta) {
    if (tool !== 'Bash' && tool !== 'PowerShell') return;
    if (delta > 0 && (readOnlyShell(ti && ti.command) || isKopaCommand(tool, ti))) return;
    const root = baseId(key);
    let r = this.shellRuns.get(root);
    if (!r) { if (delta < 0) return; this.shellRuns.set(root, (r = { n: 0, last: 0 })); }
    r.n = Math.max(0, r.n + delta);
    if (delta < 0) r.last = Date.now();
  }

  preTool(key, p) {
    const S = this._ensure(key, p, 'working');
    const tool = p.tool_name || '';
    const ti = p.tool_input || {};
    const fp = ti.file_path || ti.notebook_path || ((tool === 'Grep' || tool === 'Glob') ? ti.path : null);
    const rel = fp ? this._rel(fp) : null;
    this._activity(S, 'tool', { tool, file: rel || undefined, text: this._toolSummary(tool, ti, rel) });
    if (rel && (PATH_TOOLS.has(tool) || tool === 'Grep' || tool === 'Glob')) S.touched.add(rel);

    // kopa's own commands (say, status, …) are never stopped or asked about, and a pending conflict question
    // stays pending for the next real tool call
    if (isKopaCommand(tool, ti)) return S.needBriefing ? this._ctx('PreToolUse', [], null, S) : {};
    // the conflict menu (or any question to the user) is never blocked and never uses up a pending conflict
    if (tool === 'AskUserQuestion') return {};

    // 1a. The question has been put (this turn's first call was stopped) but not answered yet: every further
    // write stays stopped. Claude Code sends several edits in one batch; only the first one used to be held
    // and the rest went into the file before the user had answered.
    if (S.pendingConflict && S.conflictDelivered && isWrite(tool, ti)) {
      const c = S.pendingConflict;
      this._trace('deny', { session: this._label(key) || key, tool, why: 'conflict', with: c.withLabel || c.withUser || '?', again: true });
      return {
        hookSpecificOutput: {
          hookEventName: 'PreToolUse', permissionDecision: 'deny',
          permissionDecisionReason: `KOPA: the conflict question about ${c.withLabel || c.withUser || 'the other session'} is not answered yet. Change nothing until the user answers it ` +
            `(AskUserQuestion, header "kopa", options ${menuOptions(c)}).`,
        },
      };
    }
    // 1. AI-detected conflict: the only default human interruption
    if (S.pendingConflict && !S.conflictDelivered) {
      S.conflictDelivered = true;
      const c = S.pendingConflict;
      const who = c.withLabel || c.withUser || 'the other session';
      this._trace('deny', { session: this._label(key) || key, tool, why: 'conflict', with: who });
      const R = `KOPA CONFLICT: ${who} (${c.withUser || ''}) is already working on: ${c.withTask || '—'}. ${c.reason || ''}\n` +
        `STOP: do not change anything yet. Ask the user with the AskUserQuestion tool (not in plain text): ONE question in the user's language that states ` +
        `this conflict in one sentence, header "kopa", and exactly these options: ${menuOptions(c)} ` +
        `(suggestion: ${c.suggestion || '—'}). Only if AskUserQuestion is not available, ask in plain text. Continue only after the user answers; ` +
        `on "${Q_COORD}…" send them a short message with the nogit say command and wait.`;
      const out = {
        hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: R },
        systemMessage: t(`⚠ kopa: ${c.withUser || who} (${who}) jau dara: ${c.withTask || c.reason || ''}`, `⚠ nogit: ${c.withUser || who} (${who}) is already doing: ${c.withTask || c.reason || ''}`),
      };
      return out;
    }

    // 1b. "latest wins" and this session lost: a newer instruction from someone else replaces this part. Told
    // before the first write (the gate held it until the verdict), so nothing half-done is left in the file.
    {
      const R = this.sessions.get(baseId(key)) || S;
      const k = R.inbox.findIndex((x) => x.kind === 'latest' && !x.withdrawal && (x.at || 0) >= (R.lastPromptTs || 0));
      const lostDeny = (n, again) => {
        this._trace('deny', { session: this._label(key) || key, tool, why: 'lost', from: n.from, again: again || undefined });
        const lead = n.from === 'komandas vadītājs' || n.from === 'team lead' || /Komandas vadītājs|team lead/i.test(n.text || '');
        return {
          hookSpecificOutput: {
            hookEventName: 'PreToolUse', permissionDecision: 'deny',
            permissionDecisionReason: `KOPA (${lead ? 'team lead' : 'newest wins'}): ${n.text}\nDo NOT make this change and do not revert anything: the other session writes its version. ` +
              'If your instruction had other, unrelated parts, continue with those. Tell the user in one short sentence, in the user\'s language, what happened.',
          },
          systemMessage: again ? undefined : lead ? t('kopa: komandas vadītājs izlēma, ka šo daļu nemaini', 'nogit: the team lead decided you leave this part alone') : t(`kopa: ${n.from} deva jaunāku norādi, tā uzvar`, `nogit: ${n.from} gave a newer instruction, it wins`),
        };
      };
      if (k >= 0 && isWrite(tool, ti)) {
        const n = R.inbox.splice(k, 1)[0];
        R.lost = { at: Date.now(), from: n.from, text: n.text, file: rel || null, promptTs: R.lastPromptTs || 0 };
        return lostDeny(n, false);
      }
      // the rest of the same batch of edits, and later edits of that same file in this turn, stay stopped too
      const L = R.lost;
      if (L && L.promptTs === (R.lastPromptTs || 0) && isWrite(tool, ti) && (Date.now() - L.at < 4000 || (rel && L.file === rel))) return lostDeny(L, true);
    }

    const parts = [];
    let extra = null;
    // 2. claims
    if (EDIT_TOOLS.has(tool) && rel && !this.ignored(rel)) {
      this.lastPathTouch.set(rel, { key, ts: Date.now() });
      const held = this._activeClaim(rel, key);
      this.conn.send({ t: 'claim', sessionKey: key, path: rel });
      if (held) {
        const k = rel + '|' + held.sessionKey;
        const last = S.askedClaims.get(k);
        if (!last || Date.now() - last > CLAIM_NOTICE_REPEAT_MS) {
          S.askedClaims.set(k, Date.now());
          const who = held.label || held.user;
          const task = held.task ? `${held.task}` : null;
          if (this.cfg.claimMode === 'ask') {
            const ago = held.lastTouch ? Math.max(0, Math.round((Date.now() - held.lastTouch) / 1000)) : 0;
            extra = {
              hookSpecificOutput: {
                hookEventName: 'PreToolUse', permissionDecision: 'ask',
                permissionDecisionReason: t(`kopa: ${who} (${held.user}) šobrīd rediģē ${rel} (${task || 'cits uzdevums'}, pirms ${ago}s). Ja atļausi, izmaiņas tiks apvienotas automātiski.`, `nogit: ${who} (${held.user}) is editing ${rel} right now (${task || 'another task'}, ${ago}s ago). If you allow it, the changes are merged automatically.`),
              },
            };
          } else {
            parts.push(`[kopa] For your information: ${who} (${held.user}) is also editing ${rel} right now (${task || 'another task'}). Changes merge automatically; go on without asking, keep your change focused and do not touch their part.`);
          }
        }
      }
      this._optimisticClaim(rel, S);
    }
    const oc = this._takeOthersChanged(S, true);
    if (oc) parts.push(oc);
    const inbox = this._takeInbox(S);
    if (inbox) parts.push(inbox);
    return this._ctx('PreToolUse', parts, extra, S);
  }

  postTool(key, p) {
    const S = this._ensure(key, p);
    const tool = p.tool_name || '';
    const ti = p.tool_input || {};
    this._shell(key, tool, ti, -1);
    const fp = ti.file_path || ti.notebook_path || null;
    const rel = fp ? this._rel(fp) : null;
    this._activity(S, 'tool_done', { tool, file: rel || undefined });
    if (tool === 'AskUserQuestion' && S.pendingConflict && S.conflictDelivered) {
      // the user answered our conflict menu: no need to wait for their next prompt
      let asked = ''; let answer = '';
      try { asked = JSON.stringify(ti); } catch (_) {}
      try { answer = typeof p.tool_response === 'string' ? p.tool_response : JSON.stringify(p.tool_response || ''); } catch (_) {}
      if (hasLabel(asked, 'proceed') || /kopa/i.test(asked)) {
        let decision = null;
        let remember = false;
        if (hasLabel(answer, 'remember')) { decision = 'proceed'; remember = true; }
        else if (hasLabel(answer, 'proceed')) decision = 'proceed';
        else if (hasLabel(answer, 'other') || hasLabel(answer, 'coord')) decision = 'cancel';
        if (decision) {
          this.conn.send({ t: 'conflict.ack', conflictId: S.pendingConflict.conflictId || S.pendingConflict.id, sessionKey: key, decision });
          this._trace('answer', { session: this._label(key) || key, decision, menu: true });
          if (decision === 'proceed') {
            S.inbox.push({ from: 'kopa', kind: 'info', quiet: true, withdrawal: false, at: Date.now(), ts: Date.now(), conflictId: null,
              text: `The user chose to go ahead. ${S.pendingConflict.withLabel || 'The other session'} just changed the same thing: re-read the file before editing and make your change completely (all states, for example hover and shadow), so nothing of their version is left over.` });
          }
          if (remember) {
            S.inbox.push({ from: 'kopa', kind: 'info', quiet: true, withdrawal: false, at: Date.now(), ts: Date.now(), conflictId: null,
              text: 'The user chose to make this decision a team rule. Create NOGIT.md in the project root if it does not exist, and append ONE short line, in the user\'s language, stating the rule just decided (what wins for this kind of clash: a colour, a style, or who owns which part). Keep any existing lines. nogit reads NOGIT.md to settle future clashes by itself, so no command is needed. Then finish the original change and tell the user in one short sentence what rule you saved.' });
          }
          S.pendingConflict = null;
          S.conflictDelivered = false;
        }
      }
    }
    if (EDIT_TOOLS.has(tool) && rel && !this.ignored(rel)) {
      S.touched.add(rel);
      this.lastPathTouch.set(rel, { key, ts: Date.now() });
      this.sync.pushNow(rel, key);
      this.conn.send({ t: 'claim', sessionKey: key, path: rel });
      this._optimisticClaim(rel, S);
      this._localEdit(S, rel);
    }
    const parts = [];
    const oc = this._takeOthersChanged(S, true);
    if (oc) parts.push(oc);
    const inbox = this._takeInbox(S);
    if (inbox) parts.push(inbox);
    return this._ctx('PostToolUse', parts, null, S);
  }

  stop(key, p) {
    const S = this._get(key, p);
    S.lastHookAt = Date.now();
    S.status = 'idle';
    if (!p.agent_id) S.stoppedAt = Date.now();
    { const r = this.shellRuns.get(baseId(key)); if (r && !p.agent_id) { r.n = 0; r.last = Date.now(); } } // a shell call that never reported back must not keep claiming files
    this._upsert(S);
    this._activity(S, 'stop', {});
    return {};
  }

  subagentStop(key, p) {
    if (!p.agent_id) return {};
    const S = this.sessions.get(key);
    this.conn.send({ t: 'session.end', sessionKey: key });
    if (S) { S.ended = true; this._cancelWait(S, 'ended'); this.sessions.delete(key); }
    return {};
  }

  sessionEnd(key) {
    this.conn.send({ t: 'session.end', sessionKey: key });
    this.tailer.stop(key);
    for (const k of [...this.sessions.keys()]) {
      if (related(k, key) && (k === key || k.startsWith(baseId(key) + ':'))) {
        const S = this.sessions.get(k);
        S.ended = true;
        this._cancelWait(S, 'ended');
        this.sessions.delete(k);
      }
    }
    return {};
  }

  close() {
    for (const S of this.sessions.values()) this._cancelWait(S, 'closing');
  }

  onTranscriptText(key, text) {
    const S = this.sessions.get(key);
    if (!S || S.ended) return;
    this._activity(S, 'assistant_text', { text });
  }
}

module.exports = { Hooks, related, isKopaCommand, splitPrompt, inboxItem, WAKE_MIN_GAP_MS, PROVISIONAL_HOLD_MS };
