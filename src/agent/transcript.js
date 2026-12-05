'use strict';
// Live tail of Claude Code transcript JSONL files -> assistant text activity.
const fs = require('fs');
const path = require('path');

class Tailer {
  constructor(onText) {
    this.onText = onText; // (sessionKey, text) => void
    this.tails = new Map(); // sessionKey -> tail
  }

  start(sessionKey, file) {
    if (!sessionKey || !file) return;
    const prev = this.tails.get(sessionKey);
    if (prev && prev.file === file) return;
    if (prev) this.stop(sessionKey);
    const t = { file, offset: null, partial: '', watcher: null, timer: null, reading: false, again: false, closed: false };
    this.tails.set(sessionKey, t);
    const init = () => {
      if (t.closed) return;
      try {
        const st = fs.statSync(file);
        if (t.offset == null) t.offset = st.size; // don't replay history
      } catch (_) {
        if (t.offset == null) t.offset = 0; // file will be created; read from start
      }
      try {
        t.watcher = fs.watch(file, { persistent: false }, () => this._read(sessionKey, t));
        t.watcher.on('error', () => {});
      } catch (_) {
        // not there yet — watch the directory for its creation
        try {
          const dir = path.dirname(file);
          const base = path.basename(file);
          t.watcher = fs.watch(dir, { persistent: false }, (_ev, name) => {
            if (name && String(name) === base) {
              try { t.watcher.close(); } catch (_) {}
              t.watcher = null;
              init();
              this._read(sessionKey, t);
            }
          });
          t.watcher.on('error', () => {});
        } catch (_) {}
      }
    };
    init();
    // safety net for platforms where fs.watch misses events (cheap stat)
    t.timer = setInterval(() => this._read(sessionKey, t), 1000);
    if (t.timer.unref) t.timer.unref();
  }

  _read(sessionKey, t) {
    if (t.closed) return;
    if (t.reading) { t.again = true; return; }
    t.reading = true;
    try {
      let st;
      try { st = fs.statSync(t.file); } catch (_) { return; }
      if (t.offset == null) t.offset = 0;
      if (st.size < t.offset) { t.offset = 0; t.partial = ''; } // truncated / rotated
      if (st.size === t.offset) return;
      const len = Math.min(st.size - t.offset, 4 * 1024 * 1024);
      const buf = Buffer.alloc(len);
      const fd = fs.openSync(t.file, 'r');
      try { fs.readSync(fd, buf, 0, len, t.offset); } finally { fs.closeSync(fd); }
      t.offset += len;
      const chunk = t.partial + buf.toString('utf8');
      const lines = chunk.split('\n');
      t.partial = lines.pop();
      for (const line of lines) this._line(sessionKey, line);
    } catch (_) {
      // ignore
    } finally {
      t.reading = false;
      if (t.again) { t.again = false; setImmediate(() => this._read(sessionKey, t)); }
    }
  }

  _line(sessionKey, line) {
    line = line.trim();
    if (!line) return;
    let o;
    try { o = JSON.parse(line); } catch (_) { return; }
    if (!o || o.type !== 'assistant' || !o.message) return;
    const content = o.message.content;
    if (typeof content === 'string') {
      if (content.trim()) this.onText(sessionKey, content.trim().slice(0, 400));
      return;
    }
    if (!Array.isArray(content)) return;
    for (const b of content) {
      if (b && b.type === 'text' && typeof b.text === 'string' && b.text.trim()) {
        this.onText(sessionKey, b.text.trim().slice(0, 400));
      }
    }
  }

  stop(sessionKey) {
    const t = this.tails.get(sessionKey);
    if (!t) return;
    t.closed = true;
    try { t.watcher && t.watcher.close(); } catch (_) {}
    clearInterval(t.timer);
    this.tails.delete(sessionKey);
  }

  closeAll() {
    for (const k of [...this.tails.keys()]) this.stop(k);
  }
}

module.exports = { Tailer };
