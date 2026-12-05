'use strict';
// Minimal .tar.gz writer in pure Node (ustar). The hub serves the plugin folder as /kopa.tgz so a
// teammate can install it; building it here means the host needs no `tar` program (on Windows the
// one found on PATH may be GNU tar from Git, which cannot handle C:\ paths).
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

function octal(n, len) {
  return Buffer.from(n.toString(8).padStart(len - 1, '0') + '\0', 'ascii');
}

function header(name, size, mode, mtime, isDir) {
  let prefix = '';
  if (Buffer.byteLength(name) > 100) {
    // split at a slash so that name <= 100 and prefix <= 155 bytes
    let cut = -1;
    for (let i = name.indexOf('/'); i !== -1; i = name.indexOf('/', i + 1)) {
      if (Buffer.byteLength(name.slice(i + 1)) <= 100 && Buffer.byteLength(name.slice(0, i)) <= 155) { cut = i; break; }
    }
    if (cut === -1) throw new Error('path too long for tar: ' + name);
    prefix = name.slice(0, cut);
    name = name.slice(cut + 1);
  }
  const h = Buffer.alloc(512);
  h.write(name, 0, 100, 'utf8');
  octal(mode & 0o777, 8).copy(h, 100);
  octal(0, 8).copy(h, 108);
  octal(0, 8).copy(h, 116);
  octal(size, 12).copy(h, 124);
  octal(Math.floor(mtime / 1000), 12).copy(h, 136);
  h.fill(' ', 148, 156); // checksum field counts as spaces while summing
  h.write(isDir ? '5' : '0', 156, 1, 'ascii');
  h.write('ustar\0', 257, 6, 'ascii');
  h.write('00', 263, 2, 'ascii');
  h.write(prefix, 345, 155, 'utf8');
  let sum = 0;
  for (let i = 0; i < 512; i++) sum += h[i];
  Buffer.from(sum.toString(8).padStart(6, '0') + '\0 ', 'ascii').copy(h, 148);
  return h;
}

// Pack every file under `root` (paths relative to it, "./" prefix like `tar -C root .`) into a gzip buffer.
function packDir(root, { skip } = {}) {
  const chunks = [];
  const walk = (dir, rel) => {
    const entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1));
    for (const e of entries) {
      const abs = path.join(dir, e.name);
      const r = rel ? rel + '/' + e.name : e.name;
      if (skip && skip(r, e)) continue;
      if (e.isDirectory()) {
        const st = fs.statSync(abs);
        chunks.push(header('./' + r + '/', 0, 0o755, st.mtimeMs, true));
        walk(abs, r);
      } else if (e.isFile()) {
        const st = fs.statSync(abs);
        const data = fs.readFileSync(abs);
        const exec = process.platform !== 'win32' && (st.mode & 0o111);
        chunks.push(header('./' + r, data.length, exec ? 0o755 : 0o644, st.mtimeMs, false));
        chunks.push(data);
        const pad = (512 - (data.length % 512)) % 512;
        if (pad) chunks.push(Buffer.alloc(pad));
      }
    }
  };
  walk(root, '');
  chunks.push(Buffer.alloc(1024));
  return zlib.gzipSync(Buffer.concat(chunks), { level: 6 });
}

function packDirToFile(root, file, opts) {
  const buf = packDir(root, opts);
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, buf);
  fs.renameSync(tmp, file);
  return buf.length;
}

module.exports = { packDir, packDirToFile };
