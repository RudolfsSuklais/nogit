'use strict';
// Shared constants and helpers for hub, daemon and CLI. CommonJS, no deps.
const crypto = require('crypto');
const path = require('path');

const VERSION = '0.6.1';
const DEFAULT_HUB_PORT = 4545;
const DEFAULT_HOOK_PORT = 4546;
const CLAIM_LEASE_MS = 90 * 1000;
const ACTIVE_WINDOW_MS = 20 * 60 * 1000;
const MAX_FILE_BYTES = 5 * 1024 * 1024;
const HOOK_PATH_PREFIX = '/kopa-hook/';

// Glob patterns (picomatch, {dot:true}). A pattern without "/" matches any path segment / basename.
const DEFAULT_IGNORE = [
  '.git', '.svn', '.hg',
  'node_modules', 'vendor', 'bower_components',
  '.kopa', 'kopa-hub-data',
  '.claude/settings.local.json',
  '.next', '.nuxt', '.svelte-kit', '.turbo', '.cache', '.parcel-cache', '.vite', '.expo', '.expo-shared',
  'dist', 'build', 'out', 'coverage', '__pycache__', '.venv', 'venv', '.idea',
  '*.log', '.DS_Store', 'Thumbs.db', '*.swp', '*.swo', '*~', '*.tmp',
  '.env', '.env.*',
];

const EDIT_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit']);
const PATH_TOOLS = new Set(['Read', 'Edit', 'Write', 'MultiEdit', 'NotebookEdit']);

function sha1(buf) {
  return crypto.createHash('sha1').update(buf).digest('hex');
}

function randomToken(bytes = 12) {
  return crypto.randomBytes(bytes).toString('hex');
}

// Absolute (or relative) OS path -> POSIX path relative to root, or null if outside root.
function toRel(root, p) {
  if (!p) return null;
  const abs = path.isAbsolute(p) ? p : path.resolve(root, p);
  let rel = path.relative(root, abs);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return null;
  return rel.split(path.sep).join('/');
}

// POSIX relative path -> absolute OS path under root. Rejects traversal.
function fromRel(root, rel) {
  if (typeof rel !== 'string' || !rel || rel.includes('\0')) throw new Error('bad path');
  const parts = rel.split('/');
  if (parts.some((s) => s === '..' || s === '') || path.isAbsolute(rel)) throw new Error('bad path: ' + rel);
  return path.join(root, ...parts);
}

function isProbablyText(buf) {
  const n = Math.min(buf.length, 8192);
  for (let i = 0; i < n; i++) if (buf[i] === 0) return false;
  return true;
}

function wsUrl(hub, params) {
  const u = new URL(hub);
  u.protocol = u.protocol === 'https:' ? 'wss:' : 'ws:';
  u.pathname = (u.pathname.replace(/\/$/, '')) + '/ws';
  for (const [k, v] of Object.entries(params || {})) if (v != null) u.searchParams.set(k, String(v));
  return u.toString();
}

function sessionKeyOf(payload) {
  if (!payload || !payload.session_id) return null;
  return payload.agent_id ? `${payload.session_id}:${payload.agent_id}` : payload.session_id;
}

function short(s, n) {
  s = String(s == null ? '' : s).replace(/\s+/g, ' ').trim();
  return s.length > n ? s.slice(0, n - 1) + '…' : s;
}

module.exports = {
  VERSION, DEFAULT_HUB_PORT, DEFAULT_HOOK_PORT, CLAIM_LEASE_MS, ACTIVE_WINDOW_MS, MAX_FILE_BYTES,
  HOOK_PATH_PREFIX, DEFAULT_IGNORE, EDIT_TOOLS, PATH_TOOLS,
  sha1, randomToken, toRel, fromRel, isProbablyText, wsUrl, sessionKeyOf, short,
};
