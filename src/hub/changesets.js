'use strict';
const { t } = require('../shared/lang');
// Change sets ("izmaiņu kopas"): everything one session wrote during one prompt, as one unit with an author
// and the prompt that caused it. The hub already knew who wrote each file version; this groups the versions.
// A change set is what gets undone (`nogit undo`), listed (`nogit log`) and committed to git (one commit each).
//
// Per file a set keeps SEGMENTS, not one snapshot: [{before, after}] where a new segment starts whenever
// someone else wrote the file in between. Undo applies the segments backwards as three-way merges, so it
// takes out this session's edits and leaves other people's later edits in place.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const MAX_SETS = 300; // kept on disk
const MAX_SET_BYTES = 12 * 1024 * 1024; // before+after content kept per set; beyond it the set cannot be undone
const MANUAL_IDLE_MS = 45 * 1000; // edits made by hand (no session): one set per quiet period
const STALE_MS = 15 * 60 * 1000; // a session that never said "done"
const CLOSE_DELAY_MS = 1500; // the last file of a turn may arrive just after its Stop

const sha1 = (b) => crypto.createHash('sha1').update(b).digest('hex');
const isBinary = (buf) => !!buf && buf.subarray(0, 8000).includes(0);

function createChangesets({ dataDir, log = () => {}, rootOf = (k) => k, onClose = () => {}, noDisk = false, closeDelayMs = CLOSE_DELAY_MS, manualIdleMs = Number(process.env.KOPA_MANUAL_IDLE_MS) || MANUAL_IDLE_MS }) {
  const dir = path.join(dataDir, 'changesets');
  const sets = new Map(); // seq -> meta
  const blobs = new Map(); // seq -> Map(path -> [{before: Buffer|null, after: Buffer|null}])
  const openBy = new Map(); // owner key -> seq
  const turns = new Map(); // root session key -> { prompt, label, user, at }
  const closeTimers = new Map(); // owner key -> timer
  const turnOver = new Set(); // session owner keys whose turn has ended (a write after that is a straggler)
  let nextSeq = 1;

  if (!noDisk) {
    try { fs.mkdirSync(dir, { recursive: true }); } catch (_) {}
    try {
      for (const n of fs.readdirSync(dir)) {
        const m = /^(\d+)\.meta\.json$/.exec(n);
        if (!m) continue;
        try {
          const meta = JSON.parse(fs.readFileSync(path.join(dir, n), 'utf8'));
          if (meta.status === 'open') { meta.status = 'closed'; meta.endedAt = meta.endedAt || meta.lastAt || meta.startedAt; meta.interrupted = true; }
          sets.set(meta.seq, meta);
          nextSeq = Math.max(nextSeq, meta.seq + 1);
        } catch (_) {}
      }
    } catch (_) {}
  }

  const metaFile = (seq) => path.join(dir, `${seq}.meta.json`);
  const blobFile = (seq) => path.join(dir, `${seq}.blobs.json`);
  function saveMeta(meta) {
    if (noDisk) return;
    try { fs.writeFileSync(metaFile(meta.seq), JSON.stringify(meta)); } catch (e) { log(t('izmaiņu kopu nevar saglabāt: ', 'cannot save the change set: ') + e.message); }
  }
  function saveBlobs(seq) {
    if (noDisk) return;
    const b = blobs.get(seq);
    if (!b) return;
    const out = {};
    for (const [p, segs] of b) out[p] = segs.map((s) => ({ before: s.before ? s.before.toString('base64') : null, after: s.after ? s.after.toString('base64') : null }));
    try { fs.writeFileSync(blobFile(seq), JSON.stringify(out)); } catch (e) { log(t('izmaiņu kopas saturu nevar saglabāt: ', 'cannot save the change set contents: ') + e.message); }
  }
  function loadBlobs(seq) {
    if (blobs.has(seq)) return blobs.get(seq);
    if (noDisk) return null;
    try {
      const raw = JSON.parse(fs.readFileSync(blobFile(seq), 'utf8'));
      const m = new Map();
      for (const p of Object.keys(raw)) m.set(p, raw[p].map((s) => ({ before: s.before == null ? null : Buffer.from(s.before, 'base64'), after: s.after == null ? null : Buffer.from(s.after, 'base64') })));
      return m;
    } catch (_) { return null; }
  }
  function prune() {
    if (sets.size <= MAX_SETS) return;
    const old = [...sets.keys()].sort((a, b) => a - b).slice(0, sets.size - MAX_SETS);
    for (const seq of old) {
      if (sets.get(seq).status === 'open') continue;
      sets.delete(seq); blobs.delete(seq);
      if (!noDisk) { try { fs.unlinkSync(metaFile(seq)); } catch (_) {} try { fs.unlinkSync(blobFile(seq)); } catch (_) {} }
    }
  }

  function ownerOf(origin) {
    if (origin && origin.system === 'undo') return { key: 'x:undo:' + origin.undoOf, kind: 'undo' };
    if (origin && origin.sessionKey) return { key: 's:' + rootOf(origin.sessionKey), kind: 'session' };
    return { key: 'u:' + String((origin && origin.user) || '?').toLowerCase(), kind: 'manual' };
  }
  function open(owner, origin) {
    const now = Date.now();
    const turn = owner.kind === 'session' ? turns.get(owner.key.slice(2)) : null;
    const meta = {
      seq: nextSeq++, kind: owner.kind, status: 'open',
      sessionKey: owner.kind === 'session' ? owner.key.slice(2) : null,
      label: (turn && turn.label) || (origin && origin.label) || null,
      user: (turn && turn.user) || (origin && origin.user) || '?',
      prompt: owner.kind === 'session' ? ((turn && turn.prompt) || null) : null,
      undoOf: owner.kind === 'undo' ? origin.undoOf : null,
      startedAt: now, lastAt: now, endedAt: null,
      files: {}, bytes: 0, noUndo: false, undone: false, commit: null,
    };
    sets.set(meta.seq, meta);
    blobs.set(meta.seq, new Map());
    openBy.set(owner.key, meta.seq);
    return meta;
  }

  // A new prompt of a session: its previous set (if any) is finished; what it writes from now on belongs
  // to this prompt.
  function begin(sessionKey, info) {
    const key = 's:' + rootOf(sessionKey);
    end(key, 'next-prompt');
    turnOver.delete(key);
    turns.set(rootOf(sessionKey), { prompt: info.prompt || null, label: info.label || null, user: info.user || null, at: Date.now() });
  }

  // Every write the hub accepts goes through here. `before`/`after` are the store's entries ({version,
  // hash, buf, deleted}); `before` is undefined for a file the hub has never seen.
  function note(p, origin, before, after) {
    const owner = ownerOf(origin || {});
    const t = closeTimers.get(owner.key);
    if (t) { clearTimeout(t); closeTimers.delete(owner.key); scheduleClose(owner.key, 'turn-end'); } // a late file of the turn that just ended
    let meta = openBy.has(owner.key) ? sets.get(openBy.get(owner.key)) : null;
    if (!meta) meta = open(owner, origin);
    const b = blobs.get(meta.seq);
    const beforeBuf = before && !before.deleted ? before.buf : null;
    const afterBuf = after && !after.deleted ? after.buf : null;
    let f = meta.files[p];
    if (!f) f = meta.files[p] = { created: !beforeBuf, deleted: false, writes: 0, v0: before ? before.version : 0, v1: 0 };
    f.writes++;
    f.deleted = !afterBuf;
    f.v1 = after.version;
    meta.lastAt = Date.now();
    if (meta.noUndo) return meta;
    let segs = b.get(p);
    if (!segs) b.set(p, (segs = []));
    const last = segs[segs.length - 1];
    const same = (x, y) => (x == null && y == null) || (x != null && y != null && (x === y || x.equals(y)));
    if (last && same(last.after, beforeBuf)) {
      meta.bytes += (afterBuf ? afterBuf.length : 0) - (last.after ? last.after.length : 0);
      last.after = afterBuf; // nobody wrote in between: one continuous edit
    } else {
      segs.push({ before: beforeBuf, after: afterBuf });
      meta.bytes += (beforeBuf ? beforeBuf.length : 0) + (afterBuf ? afterBuf.length : 0);
    }
    if (meta.bytes > MAX_SET_BYTES) { meta.noUndo = true; b.clear(); meta.bytes = 0; }
    if (owner.kind === 'manual') scheduleClose(owner.key, 'idle', manualIdleMs);
    else if (owner.kind === 'session' && turnOver.has(owner.key)) scheduleClose(owner.key, 'turn-end'); // no Stop will come for it
    return meta;
  }

  function scheduleClose(key, why, ms = closeDelayMs) {
    const old = closeTimers.get(key);
    if (old) clearTimeout(old);
    if (!openBy.has(key) && why !== 'turn-end') return;
    const t = setTimeout(() => { closeTimers.delete(key); end(key, why); }, ms);
    if (t.unref) t.unref();
    closeTimers.set(key, t);
  }
  // The session's turn is over (Stop). Its set closes a moment later, so the last file still gets in.
  function endSoon(sessionKey) { const key = 's:' + rootOf(sessionKey); turnOver.add(key); if (openBy.has(key)) scheduleClose(key, 'turn-end'); }
  function endSession(sessionKey) { const key = 's:' + rootOf(sessionKey); end(key, 'session-end'); turns.delete(rootOf(sessionKey)); turnOver.delete(key); }

  function end(key, why) {
    const timer = closeTimers.get(key);
    if (timer) { clearTimeout(timer); closeTimers.delete(key); }
    const seq = openBy.get(key);
    if (seq == null) return null;
    openBy.delete(key);
    const meta = sets.get(seq);
    if (!meta) return null;
    meta.status = 'closed';
    meta.endedAt = Date.now();
    meta.closedBy = why;
    // a set whose every file ended up exactly where it started is nothing (wrote and reverted in one turn)
    const b = blobs.get(seq);
    if (b && !meta.noUndo) {
      for (const [p, segs] of [...b]) {
        const net = segs.length === 1 && ((segs[0].before == null && segs[0].after == null) || (segs[0].before && segs[0].after && segs[0].before.equals(segs[0].after)));
        if (net) { b.delete(p); delete meta.files[p]; }
      }
    }
    if (!Object.keys(meta.files).length) { sets.delete(seq); blobs.delete(seq); return null; }
    saveMeta(meta); saveBlobs(seq);
    prune();
    try { onClose(meta); } catch (e) { log(t('izmaiņu kopas aizvēršana: ', 'change set close: ') + e.message); }
    return meta;
  }

  function sweep() {
    const now = Date.now();
    for (const [key, seq] of [...openBy]) {
      const meta = sets.get(seq);
      if (meta && now - meta.lastAt > STALE_MS) end(key, 'stale');
    }
  }
  function closeAll(why = 'shutdown') { for (const key of [...openBy.keys()]) end(key, why); for (const t of closeTimers.values()) clearTimeout(t); closeTimers.clear(); }

  const view = (m) => ({
    seq: m.seq, kind: m.kind, status: m.status, user: m.user, label: m.label, prompt: m.prompt, undoOf: m.undoOf || undefined,
    startedAt: m.startedAt, endedAt: m.endedAt, undone: m.undone || undefined, undoneBy: m.undoneBy || undefined, noUndo: m.noUndo || undefined,
    commit: m.commit || undefined, interrupted: m.interrupted || undefined, check: m.check || undefined,
    files: Object.keys(m.files).map((p) => ({ path: p, created: m.files[p].created || undefined, deleted: m.files[p].deleted || undefined, writes: m.files[p].writes })),
  });
  function list(n = 30) { return [...sets.values()].sort((a, b) => b.seq - a.seq).slice(0, n).map(view); }
  function get(seq) { return sets.get(Number(seq)) || null; }
  function update(meta) { saveMeta(meta); }
  // content of `p` right after this set's last write to it (undefined when the set keeps no content)
  function lastAfter(seq, p) { const b = loadBlobs(seq); const segs = b && b.get(p); return segs && segs.length ? segs[segs.length - 1].after : undefined; }

  return { begin, note, endSoon, endSession, end, sweep, closeAll, list, get, view, update, lastAfter, blobsOf: loadBlobs, isBinary, sha1 };
}

module.exports = { createChangesets, isBinary };
