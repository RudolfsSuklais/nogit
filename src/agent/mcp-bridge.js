'use strict';
// Daemon side of the MCP bridge: /kopa-mcp/<op> endpoints on the hook port.
// MCP clients (Cowork, Claude desktop, any MCP agent) become sessions in the same Hooks state machine,
// so inbox / conflict routing / dashboard visibility are shared with Claude Code sessions.
const { short } = require('../shared/protocol');

const START_WAIT_MS = 4000;
const WATCH_ATTRIB_MS = 10000;

function createBridge({ hooks, conn, cfg }) {
  const waiters = new Set();
  const lastAttrActivity = new Map(); // rel -> ts (throttle dashboard activity)

  // ---- wake waiters on hub state / conflicts ----
  const origOnState = hooks.onState.bind(hooks);
  hooks.onState = (st) => {
    origOnState(st);
    if (st && st.settings) hooks.mirror.settings = st.settings;
    check();
  };
  const origOnConflict = hooks.onConflict.bind(hooks);
  hooks.onConflict = (c) => { origOnConflict(c); check(); };

  function check() {
    for (const w of [...waiters]) {
      const S = hooks.sessions.get(w.key);
      const info = hooks._sessionInfo(w.key);
      const gotConflict = S && ((S.pendingConflict && !S.conflictDelivered && S.pendingConflict.ts !== w.prevConflictTs) || S.latestNotices.length);
      const gotTask = info && info.task && info.task !== w.prevTask;
      if (gotConflict || gotTask) finish(w, false);
    }
  }
  function finish(w, timedOut) {
    if (!waiters.has(w)) return;
    waiters.delete(w);
    clearTimeout(w.timer);
    w.resolve(timedOut);
  }

  // ---- attribute watcher edits (Cowork writes straight to disk) to the single working MCP session ----
  const sync = hooks.sync;
  const prevAttribute = sync.attribute;
  sync.attribute = (rel) => {
    const k = prevAttribute(rel);
    if (k) return k;
    const t = hooks.lastPathTouch.get(rel);
    if (t && Date.now() - t.ts < WATCH_ATTRIB_MS) return null; // a Claude Code session touched it
    const working = [...hooks.sessions.values()].filter((S) => S.isMcp && !S.ended && S.status === 'working');
    if (working.length !== 1) return null;
    const S = working[0];
    S.touched.add(rel);
    const now = Date.now();
    if (now - (lastAttrActivity.get(rel) || 0) > 2000) {
      lastAttrActivity.set(rel, now);
      conn.send({ t: 'claim', sessionKey: S.key, path: rel });
      conn.send({ t: 'activity', sessionKey: S.key, kind: 'tool', tool: 'Edit', file: rel, text: rel });
      hooks._optimisticClaim(rel, S);
      hooks._localEdit(S, rel);
    }
    return S.key;
  };

  function session(key) {
    const S = hooks._get(key);
    S.isMcp = true;
    S.agentType = S.agentType || 'cowork';
    S.ended = false;
    return S;
  }

  function othersText(key) {
    const lines = hooks._othersLines(key);
    return lines.length ? '\nOther active sessions:\n' + lines.join('\n') : '\nNo other active sessions.';
  }

  function conflictText(c) {
    return `CONFLICT: ${c.withLabel || c.withUser} (${c.withUser || ''}) is already doing: ${c.withTask || '—'}. ${c.reason || ''} ` +
      `Ask the user whether to go ahead anyway (suggestion: ${c.suggestion || '—'}).`;
  }
  function latestText(list) {
    return list.map((c) => `Your instruction is newer and wins over ${c.withLabel || c.withUser} (${c.withTask || '—'}). Go ahead.`).join('\n');
  }

  const offline = () => (conn.welcomed ? '' : '\n⚠ The nogit hub is not connected right now: sync is paused.');

  async function startTask(key, task) {
    task = String(task || '').trim();
    if (!task) return 'Give a task: kopa_start_task {task: "..."}';
    const S = session(key);
    // a start_task right after a reported ask-conflict is the user's answer: proceed
    if (S.pendingConflict && S.conflictDelivered) {
      const c = S.pendingConflict;
      conn.send({ t: 'conflict.ack', conflictId: c.conflictId || c.id, sessionKey: key, decision: 'proceed' });
      S.pendingConflict = null;
      S.conflictDelivered = false;
      S.status = 'working';
      hooks._upsert(S, 'cowork');
      return `OK, go ahead. ${c.withLabel || c.withUser} was told that you are going ahead anyway.` + othersText(key) + offline();
    }
    S.pendingConflict = null;
    S.conflictDelivered = false;
    S.status = 'working';
    hooks._upsert(S, 'cowork');
    const info = hooks._sessionInfo(key);
    const w = { key, prevTask: info ? info.task : null, prevConflictTs: undefined };
    conn.send({ t: 'prompt', sessionKey: key, prompt: task });
    S.lastPromptTs = Date.now();
    let timedOut = true;
    if (conn.welcomed) {
      timedOut = await new Promise((resolve) => {
        w.resolve = resolve;
        w.timer = setTimeout(() => finish(w, true), START_WAIT_MS);
        waiters.add(w);
        check();
      });
    }
    if (S.latestNotices.length) {
      const list = S.latestNotices.splice(0);
      return latestText(list) + othersText(key) + offline();
    }
    if (S.pendingConflict && S.pendingConflict.mode !== 'latest') {
      S.conflictDelivered = true;
      return conflictText(S.pendingConflict) + othersText(key);
    }
    return 'OK, nobody else is doing this right now.' + (timedOut ? ' (the AI check has not finished yet)' : '') + othersText(key) + offline();
  }

  function inbox(key) {
    const S = session(key);
    const parts = [];
    if (S.pendingConflict && !S.conflictDelivered && S.pendingConflict.mode !== 'latest') {
      S.conflictDelivered = true;
      parts.push(conflictText(S.pendingConflict));
    }
    if (S.latestNotices.length) parts.push(latestText(S.latestNotices.splice(0)));
    const msgs = hooks._takeInbox(S);
    if (msgs) parts.push(msgs);
    const oc = hooks._takeOthersChanged(S, false);
    if (oc) parts.push(oc);
    if (S.remoteSincePrompt.size) {
      parts.push('Others recently changed: ' + [...S.remoteSincePrompt.entries()].slice(-15).map(([rel, i]) => `${rel} (${i.label || i.user})`).join(', '));
      S.remoteSincePrompt.clear();
    }
    return (parts.length ? parts.join('\n') : 'No new messages.') + offline();
  }

  function status(key) {
    const m = hooks.mirror;
    const out = [];
    const mode = (m.settings && m.settings.conflictMode) || '?';
    out.push(`nogit · ${conn.welcomed ? 'connected' : 'NOT connected'} · conflict mode: ${mode}`);
    const online = [...new Set((m.online || []).filter((o) => o.role === 'agent').map((o) => o.user))];
    out.push('Online: ' + (online.length ? online.join(', ') : '—'));
    const sessions = (m.sessions || []).slice().sort((a, b) => String(a.label).localeCompare(String(b.label)));
    if (!sessions.length) out.push('No sessions.');
    for (const s of sessions) {
      const me = s.key === key ? ' ← you' : '';
      out.push(`- ${s.label} (${s.user})${s.agentType ? ' [' + s.agentType + ']' : ''} ${s.status === 'working' ? 'working' : 'idle'}` +
        `${s.task ? ': ' + short(s.task, 60) : ''}${s.currentFile ? ' — ' + s.currentFile : ''}${me}`);
    }
    const claims = m.claims || [];
    if (claims.length) out.push('Editing: ' + claims.map((c) => `${c.path} (${c.label || c.user})`).join(', '));
    return out.join('\n');
  }

  function say(key, to, text) {
    text = String(text || '').trim();
    if (!text) return 'The message is empty.';
    if (!conn.welcomed) return 'The nogit hub is not connected: the message cannot be sent.';
    session(key);
    const ok = conn.send({ t: 'message', to: to ? String(to) : 'all', text, fromSessionKey: key, reqId: conn.nextReqId() });
    return ok ? `✓ sent → ${to || 'all'}` : 'Could not send.';
  }

  function endTask(key) {
    const S = session(key);
    S.status = 'idle';
    hooks._upsert(S, 'cowork');
    conn.send({ t: 'activity', sessionKey: key, kind: 'stop' });
    return 'OK, task marked as finished.';
  }

  function end(key) {
    const S = hooks.sessions.get(key);
    if (S && S.announced) conn.send({ t: 'session.end', sessionKey: key });
    hooks.sessions.delete(key);
    return 'OK';
  }

  async function handle(op, body) {
    const key = body && typeof body.key === 'string' && /^mcp-[A-Za-z0-9_-]{4,64}$/.test(body.key) ? body.key : null;
    if (!key) return { text: 'invalid MCP session key' };
    switch (op) {
      case 'start_task': return { text: await startTask(key, body.task) };
      case 'inbox': return { text: inbox(key) };
      case 'status': return { text: status(key) };
      case 'say': return { text: say(key, body.to, body.text) };
      case 'end_task': return { text: endTask(key) };
      case 'end': return { text: end(key) };
      default: return { text: 'unknown operation: ' + op };
    }
  }

  function close() { for (const w of [...waiters]) finish(w, true); }

  return { handle, close };
}

module.exports = { createBridge };
