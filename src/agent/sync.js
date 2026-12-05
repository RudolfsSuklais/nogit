'use strict';
const { t } = require('../shared/lang');
// Two-way live file sync between the project folder and the hub.
// Invariant: state[rel] = {version, hash} = last hub version known to be on local disk.
const fs = require('fs');
const path = require('path');
const EventEmitter = require('events');
const chokidar = require('chokidar');
const { sha1, toRel, fromRel, MAX_FILE_BYTES } = require('../shared/protocol');
const { isTmpName } = require('./ignore');

const DEBOUNCE_MS = 30;
const TRAILING_MS = 55;
const SWEEP_MS = 2500;
const INFLIGHT_TIMEOUT_MS = 10000;
// ENOTDIR/EEXIST/EISDIR/ENOTEMPTY: a file and a directory are swapping places and the other half of the
// swap (the delete) has not been applied yet
const RETRY_CODES = new Set(['EPERM', 'EBUSY', 'EACCES', 'EMFILE', 'ENFILE', 'ENOTDIR', 'EEXIST', 'EISDIR', 'ENOTEMPTY']);
const SETTLE_MS = 200; // how long a file that looks half-written is held back before it is uploaded anyway
const ATOMIC_TRIES = 3; // temp+rename attempts before falling back to an in-place write (Windows: target open elsewhere)

const metaOf = (buf) => ({ size: buf.length, nl: buf.length > 0 && buf[buf.length - 1] === 0x0a });
// what _readLocal saw on disk, for the "did somebody write it meanwhile?" check right before we replace the file
const seenOf = (local) => (!local ? null : (local.hash ? { size: local.size, mtimeMs: local.mtimeMs } : undefined));

function validRel(rel) {
  return typeof rel === 'string' && rel.length > 0 && !rel.includes('\0') &&
    !rel.startsWith('/') && !/^[a-zA-Z]:/.test(rel) && !rel.split('/').some((s) => s === '..' || s === '' || s === '.');
}

// Names another OS can hold but this one cannot (a Mac teammate creating "a:b.txt", "notes.", "CON.md" …).
const WIN_RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;
function unsafeReason(rel, platform, rootLen) {
  if (platform !== 'win32') return null;
  for (const seg of rel.split('/')) {
    if (/[<>:"|?*\\\x00-\x1f]/.test(seg)) return t('rakstzīmes, ko Windows neatļauj', 'characters Windows does not allow');
    if (/[. ]$/.test(seg)) return 'nosaukums beidzas ar punktu vai atstarpi';
    if (WIN_RESERVED.test(seg)) return t('Windows rezervēts nosaukums', 'reserved name on Windows');
  }
  if ((rootLen || 0) + 1 + rel.length > 259) return t('ceļš garāks par 260 zīmēm', 'path longer than 260 characters');
  return null;
}

class Sync extends EventEmitter {
  constructor({ root, conn, ignored, machine, user, platform, caseInsensitive }) {
    super();
    this.platform = platform || process.platform;
    // Windows and macOS folders are case-insensitive by default: "Readme.md" and "README.md" are ONE file there
    this.ci = caseInsensitive != null ? !!caseInsensitive : (this.platform === 'win32' || this.platform === 'darwin');
    this.lower = new Map(); // lower-cased rel -> rel (only used when ci)
    this.skipped = new Map(); // rel -> {rel, reason}: hub files this machine cannot hold
    this.skipTimer = null;
    this.readRetries = new Map(); // rel -> attempts (file locked / unreadable)
    this.refetches = new Map(); // rel -> attempts (a write that kept failing)
    this.orphaned = false;
    this.root = root;
    this.conn = conn;
    this.ignored = ignored;
    this.machine = machine;
    this.user = user;
    this.statePath = path.join(root, '.kopa', 'sync-state.json');
    this.state = {};
    this.inflight = new Map(); // rel -> {reqId, hash, again, timer, skipped}
    this.holds = new Map(); // rel -> {sig, until}: a local file that looks half-written
    this.quiet = new Set(); // unknown local files discovery should leave alone until they change (unreadable)
    this.rejected = new Map(); // rel -> hash the hub refused (do not send the same bytes again)
    this.tmpSeq = 0;
    this.expect = new Map(); // rel -> hash we just wrote from hub (echo suppression)
    this.expectDel = new Set();
    this.timers = new Map(); // debounce timers
    this.trailing = new Map(); // trailing re-check timers
    this.pendingGets = new Set(); // reqIds of file.get still being answered
    this.sweepTimer = null;
    this.sweeping = false;
    this.saveTimer = null;
    this.watcher = null;
    this.ready = false;
    this.stats = { up: 0, down: 0, merges: 0, lastSyncAt: 0 };
    this.attribute = () => null; // rel -> sessionKey (set by daemon)
  }

  // ---------- lifecycle ----------
  start() {
    try {
      const s = JSON.parse(fs.readFileSync(this.statePath, 'utf8'));
      if (s && typeof s === 'object') this.state = s;
    } catch (_) {}
    for (const rel of Object.keys(this.state)) this.lower.set(rel.toLowerCase(), rel);
    const root = this.root;
    this.watcher = chokidar.watch(root, {
      ignoreInitial: true,
      persistent: true,
      followSymlinks: false,
      awaitWriteFinish: false,
      atomic: 60,
      ignored: (p) => {
        const rel = toRel(root, p);
        return rel ? this.ignored(rel) : false;
      },
    });
    // 'raw' = every underlying fs.watch event, NOT throttled (chokidar drops a 2nd 'change' within 50 ms)
    this.watcher.on('raw', (_ev, evPath, details) => {
      if (typeof evPath !== 'string' || !evPath || !details || typeof details.watchedPath !== 'string') return;
      const wp = details.watchedPath;
      const abs = path.basename(wp) === path.basename(evPath) && !fs.existsSync(path.join(wp, evPath)) ? wp : path.join(wp, evPath);
      const rel = toRel(root, abs);
      if (!rel || this.ignored(rel)) return;
      if (!this.state[rel] && !this.inflight.has(rel)) return; // new files come via chokidar 'add'
      this._onFsEvent(abs);
    });
    this.watcher.on('add', (p) => this._onFsEvent(p));
    this.watcher.on('change', (p) => this._onFsEvent(p));
    this.watcher.on('unlink', (p) => this._onFsUnlink(p));
    this.watcher.on('unlinkDir', (p) => this._onFsUnlinkDir(p));
    this.watcher.on('error', () => {});
    this.watcher.on('ready', () => { this.ready = true; this.emit('ready'); });
    this.sweepTimer = setInterval(() => { this._sweep().catch(() => {}); }, SWEEP_MS);
    if (this.sweepTimer.unref) this.sweepTimer.unref();
    return this;
  }

  async close() {
    clearInterval(this.sweepTimer);
    clearTimeout(this.skipTimer);
    for (const t of this.trailing.values()) clearTimeout(t);
    for (const t of this.timers.values()) clearTimeout(t);
    for (const f of this.inflight.values()) clearTimeout(f.timer);
    clearTimeout(this.saveTimer);
    this._saveNow();
    if (this.watcher) await this.watcher.close().catch(() => {});
  }

  fileCount() {
    return Object.keys(this.state).length;
  }

  // ---------- guards ----------
  // The project folder was moved, renamed or deleted (or `leave` removed its config). From here on every file
  // looks "deleted": never turn that into deletes for the whole team.
  _rootAlive() {
    if (this.orphaned) return false;
    try { fs.accessSync(path.join(this.root, '.kopa', 'config.json')); return true; } catch (_) {}
    this.orphaned = true;
    clearInterval(this.sweepTimer);
    for (const t of this.timers.values()) clearTimeout(t);
    this.timers.clear();
    for (const t of this.trailing.values()) clearTimeout(t);
    this.trailing.clear();
    setImmediate(() => this.emit('orphaned'));
    return false;
  }

  // Why this machine cannot hold `rel` (null = it can).
  _cannotHold(rel) {
    const r = unsafeReason(rel, this.platform, path.resolve(this.root).length);
    if (r) return r;
    if (this.ci) {
      const other = this.lower.get(rel.toLowerCase());
      if (other && other !== rel) return t(`šajā datorā tas ir tas pats fails, kas ${other} (atšķiras tikai lielie/mazie burti)`, `on this computer it is the same file as ${other} (only upper/lower case differs)`);
    }
    return null;
  }

  _skip(rel, reason) {
    if (this.skipped.has(rel)) return;
    this.skipped.set(rel, { rel, reason });
    if (this.skipped.size > 500) this.skipped.delete(this.skipped.keys().next().value);
    this._fresh = this._fresh || [];
    this._fresh.push({ rel, reason });
    clearTimeout(this.skipTimer);
    this.skipTimer = setTimeout(() => { const l = this._fresh; this._fresh = []; this.emit('skipped', l); }, 200);
  }

  // ---------- local fs helpers ----------
  _abs(rel) { return fromRel(this.root, rel); }

  _readLocal(rel) {
    let abs;
    try { abs = this._abs(rel); } catch (_) { return null; }
    try {
      const st = fs.statSync(abs);
      if (!st.isFile()) return null;
      if (st.size > MAX_FILE_BYTES) return { tooBig: true };
      const buf = fs.readFileSync(abs);
      let st2 = null;
      try { st2 = fs.statSync(abs); } catch (_) {}
      // somebody wrote to it while we were reading: the bytes we hold may be a mix of two versions
      const unstable = !st2 || st2.size !== buf.length || st2.mtimeMs !== st.mtimeMs;
      return { buf, hash: sha1(buf), size: buf.length, mtimeMs: st2 ? st2.mtimeMs : st.mtimeMs, unstable };
    } catch (e) {
      if (e.code === 'ENOENT' || e.code === 'ENOTDIR') return null;
      return { error: e.code || 'ERR' };
    }
  }

  _restoreState(rel, prev, hash) {
    const cur = this.state[rel];
    if (!cur || cur.hash !== hash) return;
    if (prev) this.state[rel] = prev; else { delete this.state[rel]; this.lower.delete(rel.toLowerCase()); }
    this._save();
  }

  // The hub version could not be written (locked by another program for seconds, name too long, no permission).
  // State goes back to what the disk really holds, so a later local edit is merged on the right base instead of
  // overwriting the teammate's change, and the file is asked for again a little later.
  _writeFailed(rel, prev, hash) {
    this.expect.delete(rel);
    this._restoreState(rel, prev, hash);
    const n = (this.refetches.get(rel) || 0) + 1;
    this.refetches.set(rel, n);
    if (n > 5) { this._skip(rel, t('neizdevās ierakstīt (fails aizņemts vai nav atļaujas)', 'could not write (file busy or no permission)')); return; }
    setTimeout(() => {
      if (!this.conn.welcomed || this.orphaned) return;
      this.conn.send({ t: 'file.get', paths: [rel], reqId: this.conn.nextReqId() });
    }, 1500 * n).unref();
  }

  // Replace a file so that no reader ever sees it empty or half-written: temp file in the same folder + rename.
  // `seen` = what the file looked like when we decided it was safe to replace (undefined: no check, null: absent).
  // Returns true, or 'dirty' when the file changed since then (somebody saved it in between: never overwrite).
  _atomicWrite(abs, buf, seen, inPlace) {
    // a symlink stays a symlink: write through it instead of replacing the link with a regular file
    try { if (fs.lstatSync(abs).isSymbolicLink()) inPlace = true; } catch (_) {}
    // 1. the new content goes to a temp file first, so that step 2 and 3 are only a few system calls apart
    let tmp = null;
    if (!inPlace) {
      tmp = path.join(path.dirname(abs), `.${path.basename(abs)}.kopa-tmp-${process.pid.toString(36)}${(++this.tmpSeq).toString(36)}`);
      try { fs.writeFileSync(tmp, buf); } catch (e) {
        try { fs.unlinkSync(tmp); } catch (_) {}
        if (e.code !== 'ENAMETOOLONG') throw e; // the temp name did not fit: write in place below
        tmp = null;
      }
    }
    try {
      // 2. is the target still what we decided to replace?
      let st = null;
      try { st = fs.statSync(abs); } catch (e) { if (e.code !== 'ENOENT' && e.code !== 'ENOTDIR') throw e; }
      if (st && st.isDirectory()) {
        fs.rmdirSync(abs); // a file takes the place of a directory: only an empty one may go (ENOTEMPTY -> retried)
        st = null;
      }
      if (seen !== undefined) {
        const changed = seen === null ? !!st : (!st || st.size !== seen.size || st.mtimeMs !== seen.mtimeMs);
        if (changed) { if (tmp) { try { fs.unlinkSync(tmp); } catch (_) {} } return 'dirty'; }
      }
      // 3. swap it in
      if (!tmp) { fs.writeFileSync(abs, buf); return true; }
      if (st && this.platform !== 'win32') { try { fs.chmodSync(tmp, st.mode & 0o7777); } catch (_) {} } // keep +x etc.
      fs.renameSync(tmp, abs);
      return true;
    } catch (e) {
      if (tmp) { try { fs.unlinkSync(tmp); } catch (_) {} }
      throw e;
    }
  }

  _writeLocal(rel, buf, hash, seen, attempt = 0, prev) {
    let abs;
    try { abs = this._abs(rel); } catch (_) { return false; }
    if (attempt === 0) prev = this.state[rel] ? { ...this.state[rel] } : null;
    this.expect.set(rel, hash);
    try {
      const dir = path.dirname(abs);
      const newDir = attempt === 0 && !fs.existsSync(dir);
      fs.mkdirSync(dir, { recursive: true });
      if (this._atomicWrite(abs, buf, seen, attempt >= ATOMIC_TRIES) === 'dirty') {
        this.expect.delete(rel);
        // a retry: state already points at the hub version we failed to write -> back to what the disk holds
        if (attempt > 0) { this._restoreState(rel, prev, hash); this.push(rel); }
        return 'dirty';
      }
      this.refetches.delete(rel);
      // synchronously: the very next message in the same network packet may be a file the new rules un-ignore
      if (rel === '.kopaignore') this._ignoreChanged();
      if (newDir) {
        // the watcher attaches to a brand-new folder asynchronously; catch a delete/edit made before that
        for (const ms of [150, 600]) {
          setTimeout(() => {
            if (!this.state[rel] || this.inflight.has(rel)) return;
            const l = this._readLocal(rel);
            if (!l) this._localDeleted(rel);
            else if (l.hash && l.hash !== this.state[rel].hash) this.push(rel);
          }, ms);
        }
      }
      return true;
    } catch (e) {
      if (RETRY_CODES.has(e.code) && attempt < 12) {
        setTimeout(() => {
          const cur = this.state[rel];
          if (cur && cur.hash === hash) this._writeLocal(rel, buf, hash, seen, attempt + 1, prev);
        }, 25 * (attempt + 1));
        return true;
      }
      // setImmediate: the caller sets state[rel] right after this returns
      setImmediate(() => this._writeFailed(rel, prev, hash));
      return false;
    }
  }

  _deleteLocal(rel, attempt = 0) {
    let abs;
    try { abs = this._abs(rel); } catch (_) { return; }
    this.expectDel.add(rel);
    try {
      fs.unlinkSync(abs);
      this._pruneEmptyDirs(path.dirname(abs));
    } catch (e) {
      if (e.code === 'ENOENT') return;
      if (RETRY_CODES.has(e.code) && attempt < 12) setTimeout(() => this._deleteLocal(rel, attempt + 1), 25 * (attempt + 1));
    }
  }

  _pruneEmptyDirs(dir) {
    const root = path.resolve(this.root);
    let cur = path.resolve(dir);
    while (cur.length > root.length && cur.startsWith(root)) {
      try {
        if (fs.readdirSync(cur).length) return;
        fs.rmdirSync(cur);
      } catch (_) { return; }
      cur = path.dirname(cur);
    }
  }

  _moveAside(rel, kind) {
    try {
      const abs = this._abs(rel);
      const dest = path.join(this.root, '.kopa', kind, rel.split('/').join(path.sep) + '.' + Date.now());
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.copyFileSync(abs, dest);
      return dest;
    } catch (_) { return null; }
  }

  // Walk project (respecting ignore). Returns Map rel -> {hash}
  walk() {
    const out = new Map();
    const stack = [this.root];
    while (stack.length) {
      const dir = stack.pop();
      let ents;
      try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch (_) { continue; }
      for (const d of ents) {
        const abs = path.join(dir, d.name);
        if (isTmpName(d.name) && d.isFile()) { try { fs.unlinkSync(abs); } catch (_) {} continue; } // leftover of a crashed write
        const rel = toRel(this.root, abs);
        if (!rel || this.ignored(rel)) continue;
        if (d.isDirectory()) stack.push(abs);
        else if (d.isFile()) {
          const r = this._readLocal(rel);
          if (r && r.hash) out.set(rel, { hash: r.hash, size: r.size, nl: metaOf(r.buf).nl });
        }
      }
    }
    return out;
  }

  // ---------- state persistence ----------
  _save() {
    clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => this._saveNow(), 300);
  }

  _saveNow() {
    try {
      fs.mkdirSync(path.dirname(this.statePath), { recursive: true });
      fs.writeFileSync(this.statePath, JSON.stringify(this.state));
    } catch (_) {}
  }

  // meta {size, nl}: shape of the synced content, used to recognise a half-written local file
  _setState(rel, version, hash, meta) {
    const old = this.state[rel];
    if (!meta && old && old.hash === hash && old.size != null) meta = { size: old.size, nl: old.nl };
    this.state[rel] = meta ? { version, hash, size: meta.size, nl: !!meta.nl } : { version, hash };
    this.lower.set(rel.toLowerCase(), rel);
    this.stats.lastSyncAt = Date.now();
    this._save();
  }

  _delState(rel) {
    if (this.lower.get(rel.toLowerCase()) === rel) this.lower.delete(rel.toLowerCase());
    if (this.state[rel]) { delete this.state[rel]; this._save(); }
  }

  // ---------- watcher events ----------
  _onFsEvent(p, fromDiscover) {
    const rel = toRel(this.root, p);
    if (rel === '.kopaignore') this._ignoreChanged(); // new rules apply before anything else is looked at
    if (!rel || this.ignored(rel)) return;
    if (!fromDiscover) this.quiet.delete(rel);
    clearTimeout(this.timers.get(rel));
    this.timers.set(rel, setTimeout(() => { this.timers.delete(rel); this.push(rel); }, DEBOUNCE_MS));
    // chokidar drops a 2nd 'change' within 50 ms with no trailing event -> re-check once after the window
    clearTimeout(this.trailing.get(rel));
    this.trailing.set(rel, setTimeout(() => { this.trailing.delete(rel); this.push(rel); }, TRAILING_MS));
  }

  // .kopaignore changed (edited here, or a teammate's version arrived): re-read it and stop syncing what is now
  // ignored. Nothing is deleted anywhere: the files stay on every disk and on the hub, they just stop moving.
  _ignoreChanged() {
    if (typeof this.ignored.reload !== 'function' || !this.ignored.reload()) return false;
    for (const rel of Object.keys(this.state)) {
      if (!this.ignored(rel)) continue;
      clearTimeout(this.timers.get(rel)); this.timers.delete(rel);
      clearTimeout(this.trailing.get(rel)); this.trailing.delete(rel);
      this._clearInflight(rel);
      this.holds.delete(rel);
      this._delState(rel);
    }
    this.emit('ignore-changed');
    // files that are no longer ignored are found by the next discovery pass
    setTimeout(() => { this._discover().catch(() => {}); }, 60).unref();
    return true;
  }

  // Safety net for events a watcher can miss (e.g. delete inside a just-created folder before it is watched).
  // Async stats in small batches: never blocks hook replies.
  async _sweep() {
    if (this.sweeping || !this.conn.welcomed || !this._rootAlive()) return;
    this.sweeping = true;
    try {
      this._ignoreChanged(); // in case the watcher missed an edit of .kopaignore
      const rels = Object.keys(this.state);
      for (let i = 0; i < rels.length; i += 100) {
        await Promise.all(rels.slice(i, i + 100).map(async (rel) => {
          // expect: a hub version we are still trying to write (e.g. a folder is in its way) is not a local delete
          if (this.inflight.has(rel) || this.timers.has(rel) || this.expectDel.has(rel) || this.expect.has(rel)) return;
          let abs; try { abs = this._abs(rel); } catch (_) { return; }
          try {
            const st = await fs.promises.stat(abs);
            if (!st.isFile()) this._localDeleted(rel); // the path is a directory now
          } catch (e) { if (e.code === 'ENOENT' || e.code === 'ENOTDIR') this._localDeleted(rel); }
        }));
      }
      await this._discover();
    } finally {
      this.sweeping = false;
    }
  }

  // Files on disk the watcher never told us about (a folder that took the place of a file, a folder created and
  // filled before the watcher attached, a path that just stopped being ignored). Async readdir only.
  async _discover(startDir) {
    if (!this.conn.welcomed || this.orphaned) return 0;
    const stack = [startDir || this.root];
    let found = 0;
    while (stack.length) {
      const dir = stack.pop();
      let ents;
      try { ents = await fs.promises.readdir(dir, { withFileTypes: true }); } catch (_) { continue; }
      for (const d of ents) {
        const abs = path.join(dir, d.name);
        if (isTmpName(d.name)) {
          // a temp file of ours only exists inside one synchronous write; one that is still here is a leftover
          if (d.isFile()) fs.promises.stat(abs).then((st) => { if (Date.now() - st.mtimeMs > 30000) return fs.promises.unlink(abs); }).catch(() => {});
          continue;
        }
        const rel = toRel(this.root, abs);
        if (!rel || this.ignored(rel)) continue;
        if (d.isDirectory()) stack.push(abs);
        else if (d.isFile() && !this.state[rel] && !this.inflight.has(rel) && !this.timers.has(rel) &&
          !this.skipped.has(rel) && !this.expect.has(rel) && !this.quiet.has(rel)) { found++; this._onFsEvent(abs, true); }
      }
    }
    return found;
  }

  _onFsUnlink(p) {
    const rel = toRel(this.root, p);
    if (!rel || this.ignored(rel)) return;
    clearTimeout(this.timers.get(rel));
    this.timers.set(rel, setTimeout(() => { this.timers.delete(rel); this._localDeleted(rel); }, DEBOUNCE_MS));
  }

  _onFsUnlinkDir(p) {
    const relDir = toRel(this.root, p);
    if (!relDir) return;
    const prefix = relDir + '/';
    for (const rel of Object.keys(this.state)) {
      if (rel.startsWith(prefix)) this._onFsUnlink(this._abs(rel));
    }
  }

  _localDeleted(rel) {
    if (this.expectDel.has(rel)) { this.expectDel.delete(rel); return; }
    const local = this._readLocal(rel);
    if (local && local.hash) return this.push(rel); // re-created meanwhile
    this.holds.delete(rel);
    // the file was replaced by a FOLDER of the same name: watchers often do not report what is inside it
    try {
      const abs = this._abs(rel);
      if (fs.statSync(abs).isDirectory()) {
        try { this.watcher.add(abs); } catch (_) {}
        setTimeout(() => { this._discover(abs).catch(() => {}); }, 20).unref();
      }
    } catch (_) {}
    const cur = this.state[rel];
    if (!cur) return;
    if (!this.conn.welcomed) return; // reconcile on reconnect handles it
    if (!this._rootAlive()) return; // the whole project folder is gone: that is not "the user deleted this file"
    const sent = this.conn.send({
      t: 'file.del', path: rel, baseVersion: cur.version, reqId: this.conn.nextReqId(),
      origin: { sessionKey: this.attribute(rel) || undefined },
    });
    if (sent) { this._delState(rel); this.stats.up++; this.emit('activity'); }
  }

  // ---------- push local -> hub ----------
  // Immediate push (no debounce). sessionKey optional attribution.
  pushNow(rel, sessionKey) {
    clearTimeout(this.timers.get(rel));
    this.timers.delete(rel);
    this.holds.delete(rel);
    return this.push(rel, sessionKey, true);
  }

  _later(rel, ms, sessionKey) {
    clearTimeout(this.timers.get(rel));
    this.timers.set(rel, setTimeout(() => { this.timers.delete(rel); this.push(rel, sessionKey); }, ms));
  }

  // A synced file that suddenly is empty, much shorter, or lost its final newline is usually a program in the
  // middle of saving it (truncate, then write in pieces). Publishing that would hand teammates a broken file.
  _looksPartial(cur, local) {
    if (!cur || cur.size == null || local.size >= cur.size) return false;
    if (local.size === 0) return true;
    if (local.size < cur.size * 0.75) return true;
    return !!cur.nl && local.buf[local.size - 1] !== 0x0a;
  }

  // immediate = the caller knows the file is complete (Claude's own Edit/Write just returned)
  push(rel, sessionKey, immediate) {
    if (!rel || this.ignored(rel) || this.orphaned) return false;
    if (!this.conn.welcomed) return false;
    const fl = this.inflight.get(rel);
    const local = this._readLocal(rel);
    if (!local) { this._localDeleted(rel); return false; }
    if (local.tooBig) { this._skip(rel, t('fails ir lielāks par 5 MB un netiek sinhronizēts', 'file is larger than 5 MB and is not synced')); return false; }
    if (local.error) {
      // locked while another program writes it (Windows) or unreadable: back off, give up until the next change
      const n = (this.readRetries.get(rel) || 0) + 1;
      clearTimeout(this.timers.get(rel));
      if (n > 9) { this.readRetries.delete(rel); this.timers.delete(rel); this.quiet.add(rel); return false; }
      this.readRetries.set(rel, n);
      this.timers.set(rel, setTimeout(() => { this.timers.delete(rel); this.push(rel, sessionKey); }, Math.min(50 * 2 ** (n - 1), 2000)));
      return false;
    }
    this.readRetries.delete(rel);
    if (!immediate) {
      // being written right now: look again when it has stopped changing
      if (local.unstable) { this._later(rel, DEBOUNCE_MS, sessionKey); return false; }
      const known = this.state[rel];
      if (known && known.hash !== local.hash && this._looksPartial(known, local)) {
        const sig = local.size + ':' + local.mtimeMs;
        const h = this.holds.get(rel);
        if (!h || h.sig !== sig) {
          this.holds.set(rel, { sig, until: Date.now() + SETTLE_MS });
          this._later(rel, SETTLE_MS, sessionKey);
          return false;
        }
        if (Date.now() < h.until) { this._later(rel, h.until - Date.now() + 1, sessionKey); return false; }
        // unchanged for SETTLE_MS: it really was shortened on purpose
      }
    }
    this.holds.delete(rel);
    if (this.ci && !this.state[rel]) {
      // a local rename that only changes letter case would create a second hub file that is the same file here
      const other = this.lower.get(rel.toLowerCase());
      if (other && other !== rel) { this._skip(rel, t(`nosaukums atšķiras no ${other} tikai ar lielajiem/mazajiem burtiem; pārdēvēšana netiek sinhronizēta`, `the name differs from ${other} only in upper/lower case; the rename is not synced`)); return false; }
    }
    const cur = this.state[rel];
    if (cur && cur.hash === local.hash) { this.expect.delete(rel); return false; }
    if (this.expect.get(rel) === local.hash) return false;
    this.expect.delete(rel);
    if (this.rejected.get(rel) === local.hash) return false;
    this.rejected.delete(rel);
    if (fl) {
      if (fl.hash !== local.hash) fl.again = true;
      return false;
    }
    const reqId = this.conn.nextReqId();
    const origin = {};
    const sk = sessionKey || this.attribute(rel);
    if (sk) origin.sessionKey = sk;
    const ok = this.conn.send({
      t: 'file.put', path: rel, b64: local.buf.toString('base64'), hash: local.hash,
      baseVersion: cur ? cur.version : null, reqId, origin,
    });
    if (!ok) return false;
    const entry = { reqId, hash: local.hash, again: false, timer: null, skipped: null, meta: metaOf(local.buf) };
    entry.timer = setTimeout(() => {
      if (this.inflight.get(rel) === entry) { this.inflight.delete(rel); this.push(rel); }
    }, INFLIGHT_TIMEOUT_MS);
    this.inflight.set(rel, entry);
    this.skipped.delete(rel); // it was too big / unreadable before and is fine again
    this.stats.up++;
    this.emit('activity');
    return true;
  }

  _clearInflight(rel) {
    const fl = this.inflight.get(rel);
    if (fl) { clearTimeout(fl.timer); this.inflight.delete(rel); }
    return fl;
  }

  // ---------- hub -> local ----------
  handle(msg) {
    switch (msg.t) {
      case 'file.ack': return this._onAck(msg);
      case 'file.update': return this._onUpdate(msg);
      case 'file.deleted': return this._onDeleted(msg);
      case 'file.data': return this._onData(msg);
      case 'error': return this._onError(msg);
      default: return undefined;
    }
  }

  _onAck(m) {
    const rel = m.path;
    if (!validRel(rel)) return;
    const fl = this.inflight.get(rel);
    const mine = fl && (!m.reqId || fl.reqId === m.reqId);
    if (m.deleted || m.hash == null) {
      // ack of our file.del: the hub no longer has the file
      const local = this._readLocal(rel);
      if (!local || !local.hash) this._delState(rel);
      return;
    }
    if (m.contained) {
      // our content is already part of the hub version; the merged file.update follows right after
      if (mine) this._clearInflight(rel);
      if (fl && fl.again) this._trailing(rel, 0);
      return;
    }
    if (mine) this._clearInflight(rel);
    const cur = this.state[rel];
    if (!cur || m.version >= cur.version) this._setState(rel, m.version, m.hash, mine && fl.hash === m.hash ? fl.meta : undefined);
    // A teammate's version that arrived while this put was still unanswered was held back (see _onUpdate).
    // If it is newer than the version our put became, it was built on top of ours: apply it now.
    if (mine && fl.skipped && fl.skipped.version > m.version) this._onUpdate(fl.skipped);
    // never drop the last write: re-check shortly (cheap hash compare)
    this._trailing(rel, fl && fl.again ? 0 : TRAILING_MS);
  }

  // the hub refused a put (it names the path and our reqId): stop waiting for an answer that will not come
  _onError(m) {
    const rel = m && m.path;
    if (!rel || !validRel(rel)) return;
    const fl = this.inflight.get(rel);
    if (!fl || (m.reqId != null && fl.reqId !== m.reqId)) return;
    this._clearInflight(rel);
    this.rejected.set(rel, fl.hash);
    if (this.rejected.size > 500) this.rejected.delete(this.rejected.keys().next().value);
  }

  _trailing(rel, ms) {
    clearTimeout(this.trailing.get(rel));
    this.trailing.set(rel, setTimeout(() => { this.trailing.delete(rel); this.push(rel); }, ms));
  }

  _onUpdate(m) {
    const rel = m.path;
    if (!validRel(rel) || this.ignored(rel) || this.orphaned) return;
    const why = this._cannotHold(rel);
    if (why) { this._clearInflight(rel); this._skip(rel, why); return; }
    const cur = this.state[rel];
    if (cur && m.version < cur.version) return; // older than what we have
    let buf;
    try { buf = Buffer.from(m.b64 || '', 'base64'); } catch (_) { return; }
    const hash = m.hash || sha1(buf);
    const fl = this.inflight.get(rel);
    const local = this._readLocal(rel);
    const localHash = local && local.hash;
    if (local && local.tooBig) {
      // the local copy outgrew the sync limit, so its content was never uploaded: a teammate's version must not
      // silently replace megabytes nobody else has
      this._skip(rel, t('tavs fails ir lielāks par 5 MB un netiek sinhronizēts; komandas jaunākā versija tam netika uzrakstīta virsū', 'your file is larger than 5 MB and is not synced; the team\'s newest version was not written over it'));
      return;
    }
    if (local && local.error) {
      // cannot be read right now (locked): we cannot tell whether it holds unsynced work. Look again shortly.
      const n = (m._tries || 0) + 1;
      if (n <= 8) { setTimeout(() => this._onUpdate(Object.assign({}, m, { _tries: n })), 40 * n).unref(); return; }
      setImmediate(() => this._writeFailed(rel, cur ? { ...cur } : null, hash));
      return;
    }
    // Is this the hub's answer to OUR unanswered put? (the merged result carries reqId + yourHash)
    const ours = !!fl && ((m.reqId != null && m.reqId === fl.reqId) || (m.yourHash != null && m.yourHash === fl.hash));
    // "synced" = the disk holds nothing the hub lacks: it is missing, equals the last synced version, equals this
    // very version, or is the content this merged version says it already contains (yourHash).
    const synced = !local || (cur && localHash === cur.hash) || localHash === hash ||
      (m.yourHash != null && localHash === m.yourHash);
    if (!synced && fl && !ours) {
      // The disk holds an edit the hub has not answered yet, and this version was made WITHOUT it (the hub
      // broadcast a teammate's change before it got to our put). Writing it would make the author's fresh edit
      // vanish from their own disk until the merge comes back. Keep the disk; the hub answers our put with an
      // ack or with a merged version that contains the edit. Remember this one in case the answer is older.
      if (!fl.skipped || m.version >= fl.skipped.version) fl.skipped = m;
      if (localHash !== fl.hash) fl.again = true; // edited again since the put: goes up right after the answer
      return;
    }
    let skipped = null;
    if (ours) { skipped = fl.skipped; this._clearInflight(rel); }
    if (m.merged) this.stats.merges++;
    if (synced) {
      const w = localHash !== hash ? this._writeLocal(rel, buf, hash, seenOf(local)) : (this.expect.delete(rel), true);
      if (w === 'dirty') { this.push(rel); return; } // saved by somebody in this very instant: merge instead
      this._setState(rel, m.version, hash, metaOf(buf));
      this.stats.down++;
      this.emit('remote', { rel, origin: m.origin || {}, merged: !!m.merged, version: m.version });
      this.emit('activity');
      if (skipped && skipped.version > m.version) this._onUpdate(skipped);
      else if (ours && fl.again) this.push(rel);
    } else {
      // unsynced local edit: send it on top of our base; hub merges and sends merged result back
      this.push(rel);
    }
  }

  _onDeleted(m) {
    const rel = m.path;
    if (!validRel(rel) || this.ignored(rel) || this.orphaned) return;
    if (this.skipped.has(rel)) { this.skipped.delete(rel); return; }
    this._clearInflight(rel);
    const cur = this.state[rel];
    const local = this._readLocal(rel);
    if (!local || !local.hash) { this._delState(rel); return; }
    if (!cur || local.hash === cur.hash) {
      this._deleteLocal(rel);
      this._delState(rel);
      this._retrySkippedCase(rel);
      this.stats.down++;
      this.emit('remote', { rel, origin: m.origin || {}, deleted: true, version: m.version });
      this.emit('activity');
    } else {
      // edited locally but deleted remotely: keep local, re-add on hub
      this._delState(rel);
      this.push(rel);
    }
  }

  // "A.txt" was deleted: a hub file skipped only because it clashed with it by letter case can come in now
  _retrySkippedCase(rel) {
    if (!this.ci || !this.skipped.size) return;
    const lc = rel.toLowerCase();
    const again = [...this.skipped.keys()].filter((k) => k !== rel && k.toLowerCase() === lc);
    if (!again.length) return;
    for (const k of again) this.skipped.delete(k);
    this.conn.send({ t: 'file.get', paths: again, reqId: this.conn.nextReqId() });
  }

  _onData(m) {
    if (m.done !== false) { if (m.reqId) this.pendingGets.delete(m.reqId); else this.pendingGets.clear(); }
    for (const f of m.files || []) {
      const rel = f.path;
      if (!validRel(rel) || this.ignored(rel)) continue;
      const why = f.deleted ? null : this._cannotHold(rel);
      if (why) { this._skip(rel, why); continue; }
      if (f.deleted) { this._onDeleted({ path: rel, version: f.version, origin: {} }); continue; }
      let buf;
      try { buf = Buffer.from(f.b64 || '', 'base64'); } catch (_) { continue; }
      const hash = f.hash || sha1(buf);
      const cur = this.state[rel];
      const local = this._readLocal(rel);
      const force = this._forceFetch && this._forceFetch.has(rel);
      if (force) this._forceFetch.delete(rel);
      if (local && local.tooBig) { this._skip(rel, t('tavs fails ir lielāks par 5 MB un netiek sinhronizēts; komandas versija tam netika uzrakstīta virsū', 'your file is larger than 5 MB and is not synced; the team\'s version was not written over it')); continue; }
      if (local && local.error) { this._writeFailed(rel, cur ? { ...cur } : null, hash); continue; } // locked: ask again later
      if (local && local.hash === hash) { this._setState(rel, f.version, hash, metaOf(buf)); continue; }
      if (!local || !local.hash || force || !cur || local.hash === cur.hash) {
        if (this._writeLocal(rel, buf, hash, seenOf(local)) === 'dirty') { this.push(rel); continue; }
        this._setState(rel, f.version, hash, metaOf(buf));
        this.stats.down++;
        this.emit('remote', { rel, origin: f.origin || {}, version: f.version, initial: true });
      } else {
        this.push(rel);
      }
    }
    this.emit('activity');
  }

  // ---------- reconcile after (re)connect ----------
  // true when nothing is in flight in either direction (used to wait for the first sync)
  idle() {
    return this.conn.welcomed && this.pendingGets.size === 0 && this.inflight.size === 0 && this.timers.size === 0;
  }

  reconcile(manifest, deletedList) {
    this.pendingGets.clear();
    for (const rel of [...this.inflight.keys()]) this._clearInflight(rel);
    this.expect.clear();
    this.holds.clear();
    if (typeof this.ignored.reload === 'function') this.ignored.reload();
    const hub = new Map();
    if (!this._rootAlive()) return { fetch: 0, put: 0, del: 0, backups: [] };
    this.lower.clear();
    for (const rel of Object.keys(this.state)) this.lower.set(rel.toLowerCase(), rel);
    for (const f of manifest || []) {
      if (!validRel(f.path) || this.ignored(f.path)) continue;
      // names this OS cannot hold never reach the disk; they must not be mistaken for local deletes either
      const why = unsafeReason(f.path, this.platform, path.resolve(this.root).length);
      if (why) { this._skip(f.path, why); delete this.state[f.path]; continue; }
      hub.set(f.path, f);
    }
    const hubDeleted = Array.isArray(deletedList) ? new Set(deletedList.map((d) => d && d.path)) : null;
    const local = this.walk();
    const toFetch = [];
    const toPut = [];
    const toDel = [];
    // A folder that has synced before knows what it had (state). One joining for the first time may hold any old copy.
    const firstJoin = Object.keys(this.state).length === 0;
    this._forceFetch = this._forceFetch || new Set();
    const backups = [];

    for (const [rel, h] of hub) {
      const l = local.get(rel);
      const s = this.state[rel];
      if (!l) {
        if (s && s.version === h.version && s.hash === h.hash) toDel.push(rel); // deleted locally while offline
        else toFetch.push(rel);
      } else if (l.hash === h.hash) {
        this.state[rel] = { version: h.version, hash: h.hash, size: l.size, nl: l.nl };
      } else if (s && l.hash === s.hash) {
        toFetch.push(rel); // hub newer, local untouched
      } else if (s) {
        toPut.push(rel); // local edits on top of s.version -> hub merges
      } else if (!firstJoin) {
        // the same new file was created here and by a teammate while we were offline: both are new work,
        // so let the hub merge them (no common base) instead of shelving ours
        toPut.push(rel);
      } else {
        // joined with a different copy: hub wins, local copy backed up
        const b = this._moveAside(rel, 'backup');
        if (b) backups.push(rel);
        this._forceFetch.add(rel);
        toFetch.push(rel);
      }
    }
    for (const [rel, l] of local) {
      if (hub.has(rel)) continue;
      const s = this.state[rel];
      const deletedOnHub = hubDeleted ? hubDeleted.has(rel) : hub.size > 0;
      if (s && deletedOnHub && l.hash === s.hash) {
        // deleted on hub while we were offline
        this._moveAside(rel, 'trash');
        this._deleteLocal(rel);
        delete this.state[rel];
      } else {
        delete this.state[rel];
        toPut.push(rel);
      }
    }
    for (const rel of Object.keys(this.state)) if (!hub.has(rel) && !local.has(rel)) delete this.state[rel];
    this._save();

    for (let i = 0; i < toFetch.length; i += 200) {
      const reqId = this.conn.nextReqId();
      this.pendingGets.add(reqId);
      this.conn.send({ t: 'file.get', paths: toFetch.slice(i, i + 200), reqId });
    }
    for (const rel of toDel) {
      const s = this.state[rel];
      this.conn.send({ t: 'file.del', path: rel, baseVersion: s ? s.version : null, reqId: this.conn.nextReqId(), origin: {} });
      delete this.state[rel];
    }
    // puts in small batches so the event loop (and hook replies) stay responsive
    let i = 0;
    const step = () => {
      if (!this.conn.welcomed) return;
      const end = Math.min(i + 25, toPut.length);
      for (; i < end; i++) this.push(toPut[i]);
      if (i < toPut.length) setImmediate(step);
    };
    step();
    this.emit('reconciled', { fetch: toFetch.length, put: toPut.length, del: toDel.length, backups });
    this.emit('activity');
    return { fetch: toFetch.length, put: toPut.length, del: toDel.length, backups };
  }
}

module.exports = { Sync, validRel, unsafeReason };
