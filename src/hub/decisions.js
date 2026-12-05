'use strict';
// Shared decisions: prevent breaks before they happen. When a change set closes we diff each file for
// CONTRACT changes — the things a teammate's agent would get wrong if it did not know: exported functions
// /types removed or renamed, a changed function signature, routes, required env vars, DB schema. A cheap
// heuristic finds them; the AI coordinator is only asked to summarise when the heuristic finds something.
// The relevant sessions then get the decision in their next hook reply, so session 2 uses getSession()
// before it ever writes getUser().

const EXPORT_RE = /\bexport\s+(?:default\s+)?(?:async\s+)?(?:function\*?|const|let|var|class|interface|type|enum)\s+([A-Za-z_$][\w$]*)/g;
const EXPORT_LIST_RE = /\bexport\s*\{([^}]*)\}/g;
const CJS_RE = /\b(?:module\.)?exports\.([A-Za-z_$][\w$]*)\s*=/g;
const FUNC_SIG_RE = /\b(?:export\s+)?(?:default\s+)?(?:async\s+)?function\*?\s+([A-Za-z_$][\w$]*)\s*\(([^)]*)\)/g;
const ROUTE_RE = /\.(get|post|put|patch|delete|options|head|all)\s*\(\s*['"`]([^'"`]+)['"`]/gi;
const ENV_RE = /process\.env\.([A-Za-z_][A-Za-z0-9_]*)|process\.env\[\s*['"]([A-Za-z_][A-Za-z0-9_]*)['"]\s*\]/g;
const SQL_RE = /\b(ALTER\s+TABLE|CREATE\s+TABLE|DROP\s+TABLE|DROP\s+COLUMN|ADD\s+COLUMN|RENAME\s+COLUMN|RENAME\s+TO)\b[^\n;]*/gi;

const CODE_EXT = /\.(js|jsx|ts|tsx|mjs|cjs|mts|cts|py|go|rb|rs|java|php)$/i;
const text = (b) => (b && typeof b.toString === 'function' ? b.toString('utf8') : (b == null ? '' : String(b)));

function allMatches(re, s, pick) {
  const out = new Set();
  re.lastIndex = 0;
  let m;
  while ((m = re.exec(s))) { const v = pick(m); if (Array.isArray(v)) v.forEach((x) => x && out.add(x)); else if (v) out.add(v); }
  return out;
}
function exportNames(s) {
  const a = allMatches(EXPORT_RE, s, (m) => m[1]);
  for (const x of allMatches(EXPORT_LIST_RE, s, (m) => m[1].split(',').map((p) => p.trim().split(/\s+as\s+/)[0].trim()).filter(Boolean))) a.add(x);
  for (const x of allMatches(CJS_RE, s, (m) => m[1])) a.add(x);
  return a;
}
function signatures(s) {
  const map = new Map();
  FUNC_SIG_RE.lastIndex = 0;
  let m;
  while ((m = FUNC_SIG_RE.exec(s))) map.set(m[1], m[2].replace(/\s+/g, ' ').trim());
  return map;
}
const routes = (s) => allMatches(ROUTE_RE, s, (m) => `${m[1].toUpperCase()} ${m[2]}`);
const envVars = (s) => allMatches(ENV_RE, s, (m) => m[1] || m[2]);
const sqlStmts = (s) => allMatches(SQL_RE, s, (m) => m[0].replace(/\s+/g, ' ').trim().slice(0, 80));

const diffSets = (before, after) => ({
  removed: [...before].filter((x) => !after.has(x)),
  added: [...after].filter((x) => !before.has(x)),
});

// Contract changes between the before/after of ONE file. Returns [{ kind, name, detail? }], newest-intent first.
function contractChanges(path, beforeBuf, afterBuf) {
  const before = text(beforeBuf);
  const after = text(afterBuf);
  if (before === after) return [];
  const out = [];
  const isCode = CODE_EXT.test(path);
  if (isCode) {
    const ex = diffSets(exportNames(before), exportNames(after));
    for (const name of ex.removed) out.push({ kind: 'export-removed', name });
    for (const name of ex.added) out.push({ kind: 'export-added', name });
    const sb = signatures(before); const sa = signatures(after);
    for (const [name, sig] of sa) if (sb.has(name) && sb.get(name) !== sig) out.push({ kind: 'signature-changed', name, detail: `(${sig})` });
    const rt = diffSets(routes(before), routes(after));
    for (const name of rt.removed) out.push({ kind: 'route-removed', name });
    for (const name of rt.added) out.push({ kind: 'route-added', name });
    const ev = diffSets(envVars(before), envVars(after));
    for (const name of ev.added) out.push({ kind: 'env-added', name });
    for (const name of ev.removed) out.push({ kind: 'env-removed', name });
  }
  const sq = diffSets(sqlStmts(before), sqlStmts(after));
  for (const name of sq.added) out.push({ kind: 'db-schema', name });
  // env vars also live in .env.example / config files
  if (/\.env|config/i.test(path) && !isCode) {
    const envKey = (s) => new Set(s.split(/\r?\n/).map((l) => (l.match(/^\s*([A-Z][A-Z0-9_]*)\s*=/) || [])[1]).filter(Boolean));
    const ek = diffSets(envKey(before), envKey(after));
    for (const name of ek.added) out.push({ kind: 'env-added', name });
    for (const name of ek.removed) out.push({ kind: 'env-removed', name });
  }
  return out;
}

const KIND_TEXT = {
  'export-removed': (lv) => (lv ? 'vairs neeksportē' : 'no longer exports'),
  'export-added': (lv) => (lv ? 'tagad eksportē' : 'now exports'),
  'signature-changed': (lv) => (lv ? 'mainījās parametri' : 'signature changed'),
  'route-removed': (lv) => (lv ? 'noņēma maršrutu' : 'removed route'),
  'route-added': (lv) => (lv ? 'pievienoja maršrutu' : 'added route'),
  'env-added': (lv) => (lv ? 'vajag jaunu env mainīgo' : 'needs a new env var'),
  'env-removed': (lv) => (lv ? 'vairs nelieto env' : 'no longer uses env'),
  'db-schema': (lv) => (lv ? 'DB shēmas izmaiņa' : 'DB schema change'),
};

// A short line for the other sessions (<= ~600 chars). `t` is the lang helper.
function decisionText(dec, t) {
  const lv = t('x', 'y') === 'x';
  const who = dec.label || dec.user || (lv ? 'kāds' : 'someone');
  const parts = [];
  for (const c of dec.changes.slice(0, 6)) {
    const base = (c.file || '').split('/').pop();
    parts.push(`${base}: ${KIND_TEXT[c.kind] ? KIND_TEXT[c.kind](lv) : c.kind} ${c.name}${c.detail ? ' ' + c.detail : ''}`);
  }
  const head = t(`Komandas lēmums no ${who}: `, `Team decision from ${who}: `);
  const tail = t('. Ja tavs darbs to lieto, pielāgojies pirms raksti.', '. If your work uses it, adjust before you write.');
  let s = head + parts.join('; ') + tail;
  if (s.length > 600) s = s.slice(0, 597) + '…';
  return s;
}

module.exports = { contractChanges, decisionText, KIND_TEXT };
