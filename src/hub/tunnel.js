'use strict';
const { t } = require('../shared/lang');
// Optional public URL for the hub via a Cloudflare quick tunnel (free, no account).
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');

const URL_RE = /https:\/\/[a-z0-9-]+\.trycloudflare\.com/i;
const MAX_LOG = 1024 * 1024;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function installHint() {
  if (process.platform === 'win32') return t('scoop install cloudflared   (vai: winget install --id Cloudflare.cloudflared)', 'scoop install cloudflared   (or: winget install --id Cloudflare.cloudflared)');
  if (process.platform === 'darwin') return 'brew install cloudflared';
  return 'https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/';
}

// Find a cloudflared binary: env override, PATH, then common Windows install locations
// (winget does not refresh PATH of an already open console).
function findCloudflared() {
  const cands = [];
  if (process.env.KOPA_CLOUDFLARED) cands.push(process.env.KOPA_CLOUDFLARED);
  cands.push('cloudflared');
  if (process.platform === 'win32') {
    const pf = [process.env['ProgramFiles(x86)'], process.env.ProgramFiles, process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Microsoft', 'WinGet', 'Links')];
    for (const d of pf) if (d) cands.push(path.join(d, 'cloudflared', 'cloudflared.exe'), path.join(d, 'cloudflared.exe'));
    if (process.env.USERPROFILE) cands.push(path.join(process.env.USERPROFILE, 'scoop', 'shims', 'cloudflared.exe'));
  } else {
    cands.push('/opt/homebrew/bin/cloudflared', '/usr/local/bin/cloudflared');
  }
  for (const c of cands) {
    if (c !== 'cloudflared' && !fs.existsSync(c)) continue;
    try {
      const { cmd, pre, shell } = command(c);
      const r = spawnSync(cmd, [...pre, '--version'], { shell, stdio: 'ignore', timeout: 8000, windowsHide: true });
      if (r.status === 0) return c;
    } catch (_) {}
  }
  return null;
}

// How to run a binary found by findCloudflared. A .js file (KOPA_CLOUDFLARED in tests) runs with node, so the
// same fake works on Windows. exact: on Windows turn the bare PATH name into the real .exe, so no cmd.exe
// sits between us and cloudflared and the pid we keep is cloudflared's own.
function command(bin, { exact = false } = {}) {
  if (/\.[cm]?js$/i.test(bin)) return { cmd: process.execPath, pre: [bin], shell: false };
  if (process.platform === 'win32' && bin === 'cloudflared') {
    if (exact) {
      try {
        const r = spawnSync('where', ['cloudflared'], { encoding: 'utf8', timeout: 5000, windowsHide: true });
        const exe = String(r.stdout || '').split(/\r?\n/).map((l) => l.trim()).find((l) => /\.exe$/i.test(l) && fs.existsSync(l));
        if (exe) return { cmd: exe, pre: [], shell: false };
      } catch (_) {}
    }
    return { cmd: bin, pre: [], shell: true };
  }
  return { cmd: bin, pre: [], shell: false };
}

function hasCloudflared() { return !!findCloudflared(); }

// Resolves { url, close() } or rejects with an Error whose message is human readable (Latvian).
function start(port, { timeoutMs = 40000 } = {}) {
  return new Promise((resolve, reject) => {
    const bin = findCloudflared();
    if (!bin) {
      reject(new Error(t(`cloudflared nav atrasts. Instalē: ${installHint()}`, `cloudflared not found. Install: ${installHint()}`)));
      return;
    }
    const { cmd, pre, shell } = command(bin);
    const child = spawn(cmd, [...pre, 'tunnel', '--no-autoupdate', '--url', `http://localhost:${port}`], {
      shell,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let done = false;
    const timer = setTimeout(() => {
      if (done) return;
      done = true;
      try { child.kill(); } catch (_) {}
      reject(new Error(t('cloudflared neatgrieza adresi laikā.', 'cloudflared did not return an address in time.')));
    }, timeoutMs);
    const onData = (buf) => {
      const m = String(buf).match(URL_RE);
      if (m && !done) {
        done = true;
        clearTimeout(timer);
        resolve({ url: m[0], close: () => { try { child.kill(); } catch (_) {} } });
      }
    };
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);
    child.on('exit', (code) => {
      if (!done) {
        done = true;
        clearTimeout(timer);
        reject(new Error(t(`cloudflared beidza darbu (kods ${code}).`, `cloudflared exited (code ${code}).`)));
      }
    });
    const stop = () => { try { child.kill(); } catch (_) {} };
    process.once('exit', stop);
    process.once('SIGINT', () => { stop(); process.exit(0); });
  });
}

// ---------- detached tunnel (machine agent) ----------
// The agent's tunnel must outlive the agent: when the agent is replaced by a newer version, a new quick
// tunnel would get a new public address and cut off everyone who joined through the old one. So cloudflared
// runs detached and writes to a log file (a dead parent's pipe would kill it), the address is read from that
// file, and {pid, url, port, startedAt} goes into agent.json for the next agent to pick up.

function alive(pid) {
  pid = Number(pid);
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return !!(e && e.code === 'EPERM'); }
}

const imageOf = (file) => path.basename(String(file || '')).toLowerCase().replace(/\.(exe|cmd|bat)$/, '');

// Is the pid from agent.json still the cloudflared we started? A pid alone proves nothing (the system reuses
// them), and we may be about to kill it.
function ours(rec) {
  if (!rec || !alive(rec.pid)) return false;
  // started before this boot: whatever has that pid now is something else
  if (Number(rec.startedAt) && Number(rec.startedAt) < Date.now() - os.uptime() * 1000 - 5000) return false;
  try {
    if (process.platform === 'win32') {
      const r = spawnSync('tasklist', ['/FI', `PID eq ${Number(rec.pid)}`, '/FO', 'CSV', '/NH'], { encoding: 'utf8', timeout: 5000, windowsHide: true });
      const m = /^"([^"]+)"/m.exec(String(r.stdout || ''));
      return !!m && imageOf(m[1]) === (rec.image || 'cloudflared');
    }
    const r = spawnSync('ps', ['-p', String(Number(rec.pid)), '-o', 'args='], { encoding: 'utf8', timeout: 5000 });
    return String(r.stdout || '').includes(`localhost:${Number(rec.port)}`);
  } catch (_) { return false; }
}

function killPid(pid) {
  pid = Number(pid);
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    if (process.platform === 'win32') {
      // /T: a shim or cmd.exe in front of cloudflared goes together with it
      const r = spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', timeout: 5000, windowsHide: true });
      if (r.status !== 0) process.kill(pid);
      return true;
    }
    try { process.kill(-pid, 'SIGTERM'); } catch (_) { process.kill(pid, 'SIGTERM'); }
    return true;
  } catch (_) { return false; }
}

// Kill the tunnel a previous agent left in agent.json, but only when it really is that cloudflared.
function killRecorded(rec) {
  return !!(rec && rec.pid && ours(rec) && killPid(rec.pid));
}

function readFrom(file, offset) {
  let fd = null;
  try {
    fd = fs.openSync(file, 'r');
    const size = fs.fstatSync(fd).size;
    const start = Math.min(Math.max(0, Number(offset) || 0), size);
    const len = Math.min(size - start, 512 * 1024);
    const buf = Buffer.alloc(len);
    fs.readSync(fd, buf, 0, len, start);
    return buf.toString('utf8');
  } catch (_) { return ''; } finally { if (fd != null) { try { fs.closeSync(fd); } catch (_) {} } }
}

// The public address cloudflared printed into its log (after logOffset). Rejects when it exits or takes too long.
async function waitUrl(tun, timeoutMs) {
  const t0 = Date.now();
  for (;;) {
    const gone = tun.exited || !alive(tun.pid);
    const m = readFrom(tun.logFile, tun.logOffset).match(URL_RE);
    if (m) return m[0];
    if (gone) throw new Error(t(`cloudflared beidza darbu (kods ${tun.exitCode == null ? '?' : tun.exitCode}).`, `cloudflared exited (code ${tun.exitCode == null ? '?' : tun.exitCode}).`));
    if (Date.now() - t0 > timeoutMs) throw new Error(t('cloudflared neatgrieza adresi laikā.', 'cloudflared did not return an address in time.'));
    await sleep(100);
  }
}

// Start cloudflared detached. Returns at once: {pid, port, startedAt, image, logFile, logOffset, url: null,
// ready: Promise<this> (url set), close()}. Throws an Error with a human readable message.
function spawnDetached(port, { logFile, timeoutMs = 40000 } = {}) {
  const bin = findCloudflared();
  if (!bin) throw new Error(t(`cloudflared nav atrasts. Instalē: ${installHint()}`, `cloudflared not found. Install: ${installHint()}`));
  const { cmd, pre, shell } = command(bin, { exact: true });
  let fd = null;
  let offset = 0;
  let child;
  try {
    fs.mkdirSync(path.dirname(logFile), { recursive: true });
    try { if (fs.statSync(logFile).size > MAX_LOG) fs.renameSync(logFile, logFile + '.1'); } catch (_) {}
    fd = fs.openSync(logFile, 'a');
    offset = fs.fstatSync(fd).size;
    child = spawn(cmd, [...pre, 'tunnel', '--no-autoupdate', '--url', `http://localhost:${port}`], {
      detached: true, stdio: ['ignore', fd, fd], windowsHide: true, shell,
    });
  } catch (e) {
    throw new Error(t('cloudflared neizdevās palaist: ', 'could not start cloudflared: ') + ((e && e.message) || e));
  } finally {
    if (fd != null) { try { fs.closeSync(fd); } catch (_) {} }
  }
  const tun = {
    // image: what the pid looks like in the process list (through a shell it is cmd.exe, not cloudflared)
    pid: child.pid, url: null, port, startedAt: Date.now(), image: shell ? 'cmd' : imageOf(cmd), logFile, logOffset: offset,
    adopted: false, exited: !child.pid, exitCode: null,
  };
  child.on('error', () => { tun.exited = true; });
  child.on('exit', (code) => { tun.exited = true; tun.exitCode = code; });
  child.unref();
  tun.close = () => { if (!tun.exited) killPid(tun.pid); };
  tun.ready = waitUrl(tun, timeoutMs).then((url) => { tun.url = url; return tun; }, (e) => { tun.close(); throw e; });
  tun.ready.catch(() => {});
  return tun;
}

// Does the public address still lead to our hub? KOPA_TUNNEL_PROBE (tests): "off" = trust the pid, or a base
// URL to ask instead of the public one.
async function probe(url, { project, tries = 2, timeoutMs = 3500 } = {}) {
  const over = process.env.KOPA_TUNNEL_PROBE;
  if (over === 'off') return true;
  const base = String(over || url).replace(/\/+$/, '');
  for (let i = 0; i < tries; i++) {
    if (i) await sleep(500);
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), timeoutMs);
    try {
      const r = await fetch(`${base}/health`, { signal: ac.signal });
      const j = await r.json();
      if (r.status === 200 && j && j.ok === true && (!project || !j.project || j.project === project)) return true;
    } catch (_) { /* next try */ } finally { clearTimeout(timer); }
  }
  return false;
}

// Take over the tunnel a previous agent left running: the process is alive and is that cloudflared, it points
// at the same hub port and its address still answers. Returns the tunnel ({url, pid, …, close()}) or null;
// a tunnel that cannot be reused is stopped, so the caller starts a fresh one exactly as before.
async function adopt(rec, { port, project, log = () => {} } = {}) {
  if (!rec || typeof rec !== 'object' || !rec.pid) return null;
  const drop = (why, kill) => {
    log(t(`iepriekšējo tuneli nevar izmantot (${why})`, `cannot reuse the previous tunnel (${why})`));
    if (kill) killRecorded(rec);
    return null;
  };
  try {
    if (!ours(rec)) return drop('process vairs nedarbojas', false);
    if (Number(rec.port) !== Number(port)) return drop(t('hub ports ir mainījies', 'the hub port has changed'), true);
    let url = rec.url && URL_RE.test(rec.url) ? rec.url : null;
    const young = !url;
    if (!url) {
      // the previous agent left before cloudflared printed its address: it is in the log file
      if (!rec.logFile) return drop(t('adrese nav zināma', 'address unknown'), true);
      try { url = await waitUrl({ pid: rec.pid, logFile: rec.logFile, logOffset: rec.logOffset || 0 }, 20000); } catch (_) { return drop(t('adrese nav zināma', 'address unknown'), true); }
    }
    if (!(await probe(url, { project, tries: young ? 6 : 2 }))) return drop('adrese vairs neatbild', true);
    const tun = {
      pid: Number(rec.pid), url, port: Number(rec.port), startedAt: Number(rec.startedAt) || Date.now(), image: rec.image || 'cloudflared',
      logFile: rec.logFile || null, logOffset: rec.logOffset || 0, adopted: true, exited: false, exitCode: null,
    };
    tun.close = () => { if (!tun.exited) killPid(tun.pid); };
    tun.ready = Promise.resolve(tun);
    return tun;
  } catch (e) {
    return drop((e && e.message) || t('kļūda', 'error'), false);
  }
}

// What goes into agent.json.
function record(tun) {
  if (!tun || !tun.pid) return null;
  return { pid: tun.pid, url: tun.url || null, port: tun.port, startedAt: tun.startedAt, image: tun.image, logFile: tun.logFile || null, logOffset: tun.logOffset || 0 };
}

// Copy text to the OS clipboard (best effort, never throws).
function copyToClipboard(text) {
  try {
    const cmd = process.platform === 'win32' ? 'clip' : process.platform === 'darwin' ? 'pbcopy' : 'xclip';
    const args = process.platform === 'linux' ? ['-selection', 'clipboard'] : [];
    // Windows clip.exe only keeps non-ASCII (ā, ē, ī…) intact when fed UTF-16LE with a BOM.
    const input = process.platform === 'win32'
      ? Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text.replace(/\r?\n/g, '\r\n'), 'utf16le')])
      : text;
    const r = spawnSync(cmd, args, { input, shell: process.platform === 'win32', timeout: 3000, windowsHide: true });
    return r.status === 0;
  } catch (_) { return false; }
}

function openUrl(url) {
  try {
    if (process.platform === 'win32') spawn('cmd', ['/c', 'start', '', url], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
    else spawn(process.platform === 'darwin' ? 'open' : 'xdg-open', [url], { detached: true, stdio: 'ignore' }).unref();
  } catch (_) {}
}

module.exports = {
  start, installHint, hasCloudflared, findCloudflared, copyToClipboard, openUrl,
  spawnDetached, adopt, record, killRecorded, alive, probe,
};
