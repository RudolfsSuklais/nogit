'use strict';
const { t } = require('../shared/lang');
// Canonical file store with version history and debounced disk persistence.
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const { sha1, fromRel } = require('../shared/protocol');

const HISTORY = 30;
const HISTORY_KEEP_MS = Number(process.env.KOPA_HISTORY_KEEP_MS) || 10 * 60 * 1000;
const HISTORY_MAX = 400;
const HISTORY_MAX_BYTES = 32 * 1024 * 1024;
const INLINE_MAX = 256 * 1024; // contents up to this size ride inside the journal line (one sequential write)
const HISTORY_ON_DISK = 3; // merge bases that survive a hub restart (best effort, written with the flush)
const histName = (p, version) => `${sha1(Buffer.from(p))}@${version}`;

class FileStore {
  constructor(dataDir, log) {
    this.dataDir = dataDir;
    this.filesDir = path.join(dataDir, 'files');
    this.metaPath = path.join(dataDir, 'meta.json');
    this.journalPath = path.join(dataDir, 'journal.log');
    this.histDir = path.join(dataDir, 'history');
    this.histDirty = new Set();
    this.histOnDisk = new Map(); // path -> Set(version)
    this.knownDirs = new Set();
    this.journalSeq = 0;
    this.appending = 0;
    this.tmpSeq = 0;
    this.log = log || (() => {});
    this.files = new Map(); // path -> {version, hash, buf|null, deleted, updatedAt, origin}
    this.history = new Map(); // path -> [{version, buf}]
    this.events = []; // persisted tail of events (restored on start)
    this.project = null;
    this.settings = {};
    this.inbox = {}; // user -> [{id, to, from, text, ts}] messages waiting for a user with no agent online
    this.dirty = new Set();
    this.metaDirty = false;
    this.flushTimer = null;
    this.flushing = null;
    this.getEvents = () => this.events;
  }

  load() {
    this.loadMeta();
    this.loadJournal();
    this.loadHistory();
    if (this.dirty.size) this.scheduleFlush();
  }

  loadMeta() {
    fs.mkdirSync(this.filesDir, { recursive: true });
    let meta = null;
    try { meta = JSON.parse(fs.readFileSync(this.metaPath, 'utf8')); } catch (_) {}
    if (!meta) return;
    this.project = meta.project || null;
    this.settings = meta.settings && typeof meta.settings === 'object' ? meta.settings : {};
    this.events = Array.isArray(meta.events) ? meta.events : [];
    this.inbox = meta.inbox && typeof meta.inbox === 'object' && !Array.isArray(meta.inbox) ? meta.inbox : {};
    for (const [p, m] of Object.entries(meta.files || {})) {
      if (m.deleted) {
        this.files.set(p, { version: m.version, hash: null, buf: null, deleted: true, updatedAt: m.updatedAt || 0, origin: m.origin || null });
        continue;
      }
      let buf;
      try { buf = fs.readFileSync(fromRel(this.filesDir, p)); } catch (e) { this.log(t(`trūkst faila ${p} datu mapē, izlaižu`, `file ${p} missing in the data folder, skipping`)); continue; }
      const hash = sha1(buf);
      this.files.set(p, { version: m.version, hash, buf, deleted: false, updatedAt: m.updatedAt || 0, origin: m.origin || null });
      this.history.set(p, [{ version: m.version, buf, ts: Date.now() }]); // loaded versions count as fresh: agents may still hold them as base
    }
  }

  // Versions acked after the last meta.json write live in the journal: without it a hub that dies
  // between two flushes would come back with older version numbers than its agents hold.
  loadJournal() {
    let text = '';
    try { text = fs.readFileSync(this.journalPath, 'utf8'); } catch (_) { return; }
    for (const line of text.split('\n')) {
      if (!line) continue;
      let j; try { j = JSON.parse(line); } catch (_) { continue; } // torn last line after a crash
      const cur = this.files.get(j.p);
      if (cur && cur.version >= j.v) continue;
      if (j.d) {
        this.files.set(j.p, { version: j.v, hash: null, buf: null, deleted: true, updatedAt: j.t || 0, origin: j.o || null });
        this.history.delete(j.p);
        continue;
      }
      let buf;
      if (typeof j.b === 'string') {
        buf = Buffer.from(j.b, 'base64'); // content travelled in the journal; files/ gets it with the next flush
        this.dirty.add(j.p);
        this.metaDirty = true;
      } else {
        try { buf = fs.readFileSync(fromRel(this.filesDir, j.p)); } catch (_) { continue; }
      }
      const hash = sha1(buf);
      if (hash !== j.h) this.log(t(`${j.p}: saturs diskā neatbilst žurnālam (hub apstājās rakstīšanas laikā?), lietoju to, kas ir diskā`, `${j.p}: the content on disk does not match the journal (did the hub stop mid-write?), using what is on disk`));
      this.files.set(j.p, { version: j.v, hash, buf, deleted: false, updatedAt: j.t || 0, origin: j.o || null });
      this.history.set(j.p, [{ version: j.v, buf, ts: Date.now() }]);
    }
  }

  loadHistory() {
    let names = [];
    try { names = fs.readdirSync(this.histDir); } catch (_) { return; }
    const byKey = new Map();
    for (const n of names) {
      const i = n.lastIndexOf('@');
      if (i < 0) continue;
      const v = Number(n.slice(i + 1));
      if (!Number.isInteger(v)) continue;
      const k = n.slice(0, i);
      if (!byKey.has(k)) byKey.set(k, []);
      byKey.get(k).push(v);
    }
    for (const [p, f] of this.files) {
      const vs = byKey.get(sha1(Buffer.from(p)));
      if (!vs || f.deleted) continue;
      const h = this.history.get(p) || [];
      const disk = new Set();
      for (const v of vs.sort((a, b) => a - b)) {
        if (v >= f.version) continue;
        try { h.push({ version: v, buf: fs.readFileSync(path.join(this.histDir, histName(p, v))), ts: Date.now() }); disk.add(v); } catch (_) {}
      }
      h.sort((a, b) => a.version - b.version);
      this.history.set(p, h);
      this.histOnDisk.set(p, disk);
    }
  }

  get(p) { return this.files.get(p); }

  manifest() {
    const out = [];
    for (const [p, f] of this.files) if (!f.deleted) out.push({ path: p, version: f.version, hash: f.hash });
    return out;
  }

  deletedList() {
    const out = [];
    for (const [p, f] of this.files) if (f.deleted) out.push({ path: p, version: f.version });
    return out;
  }

  historyBuf(p, version) {
    const h = this.history.get(p);
    if (!h || version == null) return null;
    const e = h.find((x) => x.version === version);
    return e ? e.buf : null;
  }

  // Merge bases: always the last HISTORY versions, plus everything younger than HISTORY_KEEP_MS (a hot
  // file can move 30 versions in seconds while a slow or briefly offline agent still holds an older
  // base), within a per-file budget so one busy file cannot eat the memory.
  trimHistory(h, now) {
    if (h.length <= HISTORY) return;
    let drop = 0;
    let bytes = 0;
    for (const e of h) bytes += e.buf.length;
    while (h.length - drop > HISTORY && (h.length - drop > HISTORY_MAX || bytes > HISTORY_MAX_BYTES || now - (h[drop].ts || 0) > HISTORY_KEEP_MS)) {
      bytes -= h[drop].buf.length;
      drop++;
    }
    if (drop) h.splice(0, drop);
  }

  set(p, buf, hash, origin) {
    const cur = this.files.get(p);
    const version = (cur ? cur.version : 0) + 1;
    const entry = { version, hash, buf, deleted: false, updatedAt: Date.now(), origin: origin || null };
    this.files.set(p, entry);
    let h = this.history.get(p);
    if (!h) this.history.set(p, (h = []));
    h.push({ version, buf, ts: entry.updatedAt });
    this.trimHistory(h, entry.updatedAt);
    this.histDirty.add(p);
    this.markDirty(p);
    return entry;
  }

  del(p, origin) {
    const cur = this.files.get(p);
    const version = (cur ? cur.version : 0) + 1;
    const entry = { version, hash: null, buf: null, deleted: true, updatedAt: Date.now(), origin: origin || null };
    this.files.set(p, entry);
    this.histDirty.add(p);
    this.markDirty(p);
    return entry;
  }

  async writeContent(p, f) {
    const abs = fromRel(this.filesDir, p);
    if (!f || f.deleted) { await fsp.rm(abs, { force: true }); return; }
    const dir = path.dirname(abs);
    if (!this.knownDirs.has(dir)) { await fsp.mkdir(dir, { recursive: true }); this.knownDirs.add(dir); }
    const tmp = `${abs}.kopa-tmp-${process.pid}-${++this.tmpSeq}`;
    try {
      await fsp.writeFile(tmp, f.buf);
      await fsp.rename(tmp, abs);
    } catch (e) {
      this.knownDirs.delete(dir);
      await fsp.rm(tmp, { force: true }).catch(() => {});
      await fsp.mkdir(dir, { recursive: true });
      await fsp.writeFile(abs, f.buf);
    }
  }

  journalWrite(line) {
    if (!this.jstream) {
      this.jstream = fs.createWriteStream(this.journalPath, { flags: 'a' });
      this.jstream.on('error', (e) => { this.log(t('žurnāla kļūda: ', 'journal error: ') + e.message); this.jstream = null; });
    }
    const js = this.jstream;
    return new Promise((resolve) => { js.write(line, () => resolve()); });
  }

  // Make version `f` of `p` survive a crash NOW. The hub acks a put only after this, so "acked" always
  // means "on disk". Small files: one sequential append to the journal (content included), files/ follows
  // with the regular flush. Large files: written to files/ first, the journal line carries only the version.
  async durable(p) {
    const f = this.files.get(p);
    if (!f) return;
    this.journalSeq++; this.appending++;
    try {
      const rec = { p, v: f.version, h: f.hash, d: f.deleted ? 1 : 0, t: f.updatedAt, o: f.origin };
      if (!f.deleted) {
        if (f.buf.length <= INLINE_MAX) rec.b = f.buf.toString('base64');
        else { await this.writeContent(p, f); if (this.files.get(p) === f) this.dirty.delete(p); }
      }
      await this.journalWrite(JSON.stringify(rec) + '\n');
    } catch (e) {
      this.log(t(`neizdevās uzreiz saglabāt ${p}: ${e.message}`, `could not save ${p} right away: ${e.message}`));
    } finally { this.appending--; }
  }

  async flushHistory() {
    const paths = [...this.histDirty];
    this.histDirty.clear();
    if (!paths.length) return;
    await fsp.mkdir(this.histDir, { recursive: true });
    for (const p of paths) {
      const f = this.files.get(p);
      const disk = this.histOnDisk.get(p) || new Set();
      const keep = new Map();
      if (f && !f.deleted) for (const e of (this.history.get(p) || []).filter((e) => e.version < f.version).slice(-HISTORY_ON_DISK)) keep.set(e.version, e.buf);
      for (const v of [...disk]) if (!keep.has(v)) { await fsp.rm(path.join(this.histDir, histName(p, v)), { force: true }).catch(() => {}); disk.delete(v); }
      for (const [v, buf] of keep) if (!disk.has(v)) { try { await fsp.writeFile(path.join(this.histDir, histName(p, v)), buf); disk.add(v); } catch (_) {} }
      if (disk.size) this.histOnDisk.set(p, disk); else this.histOnDisk.delete(p);
    }
  }

  markDirty(p) {
    if (p) this.dirty.add(p);
    this.metaDirty = true;
    this.scheduleFlush();
  }

  scheduleFlush() {
    if (this.flushTimer) return;
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null;
      this.flush().catch((e) => this.log(t('persist kļūda: ', 'persist error: ') + e.message));
    }, 500);
  }

  async flush() {
    if (this.flushing) {
      await this.flushing;
      if (this.dirty.size || this.metaDirty) return this.flush();
      return;
    }
    this.flushing = (async () => {
      const seq0 = this.journalSeq; // journal entries up to here are covered by this flush
      const paths = [...this.dirty];
      this.dirty.clear();
      this.metaDirty = false;
      for (const p of paths) {
        const f = this.files.get(p);
        let abs;
        try { abs = fromRel(this.filesDir, p); } catch (_) { continue; }
        try { await this.writeContent(p, f); }
        catch (e) { this.log(t(`neizdevās saglabāt ${p}: ${e.message}`, `could not save ${p}: ${e.message}`)); }
      }
      await this.flushHistory().catch((e) => this.log(t('vēstures saglabāšana: ', 'history save: ') + e.message));
      const meta = { v: 1, project: this.project, settings: this.settings, savedAt: Date.now(), files: {}, events: this.getEvents().slice(-200), inbox: this.inbox };
      for (const [p, f] of this.files) meta.files[p] = { version: f.version, hash: f.hash, deleted: !!f.deleted, updatedAt: f.updatedAt, origin: f.origin };
      const tmp = this.metaPath + '.tmp';
      await fsp.writeFile(tmp, JSON.stringify(meta));
      try { await fsp.rename(tmp, this.metaPath); }
      catch (_) { await fsp.writeFile(this.metaPath, JSON.stringify(meta)); await fsp.rm(tmp, { force: true }); }
      // everything in the journal is now also in meta.json (nothing was appended meanwhile): start it afresh
      if (this.journalSeq === seq0 && this.appending === 0) {
        try {
          if (this.jstream && typeof this.jstream.fd === 'number') fs.ftruncateSync(this.jstream.fd, 0);
          else if (!this.jstream) fs.rmSync(this.journalPath, { force: true });
        } catch (_) {}
      }
    })();
    try { await this.flushing; } finally { this.flushing = null; }
  }

  async close() {
    if (this.flushTimer) { clearTimeout(this.flushTimer); this.flushTimer = null; }
    this.metaDirty = true;
    await this.flush();
    if (this.jstream) { const js = this.jstream; this.jstream = null; await new Promise((r) => js.end(r)); }
  }

  async saveConflict(p, buf) {
    const ts = Date.now();
    const rel = `${p}.${ts}`;
    try {
      const abs = fromRel(path.join(this.dataDir, 'conflicts'), rel);
      await fsp.mkdir(path.dirname(abs), { recursive: true });
      await fsp.writeFile(abs, buf);
    } catch (e) { this.log(t(`neizdevās saglabāt konflikta kopiju ${p}: ${e.message}`, `could not save the conflict copy of ${p}: ${e.message}`)); }
    return `conflicts/${rel}`;
  }
}

module.exports = { FileStore };
