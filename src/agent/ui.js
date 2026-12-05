'use strict';
// Terminal output for the kopa CLI: one consistent, quiet look. No deps.
const { t } = require('../shared/lang');
// Colours only on a TTY (and never with NO_COLOR); when Claude's Bash tool runs us the output is plain text
// that still reads well inside a code block.

function make(stream) {
  const out = stream || process.stdout;
  const env = process.env;
  const tty = !!(out && out.isTTY);
  const color = env.KOPA_COLOR === '1' || (tty && !env.NO_COLOR && env.TERM !== 'dumb' && env.KOPA_COLOR !== '0');
  // legacy Windows console (not Windows Terminal / VS Code) can't be trusted with these glyphs
  const ascii = env.KOPA_ASCII === '1' ||
    (process.platform === 'win32' && tty && !env.WT_SESSION && env.TERM_PROGRAM !== 'vscode' && env.KOPA_ASCII !== '0');
  const width = Math.max(40, Math.min(tty && out.columns ? out.columns : 100, 140));

  const sgr = (code) => (s) => (color ? `\x1b[${code}m${s}\x1b[0m` : String(s));
  const c = {
    brand: sgr('1;38;5;99'), bold: sgr('1'), dim: sgr('2'), ok: sgr('38;5;35'), warn: sgr('38;5;214'),
    bad: sgr('38;5;203'), link: sgr('38;5;75'), plain: (s) => String(s),
  };
  const G = ascii
    ? { ok: '+', warn: '!', bad: 'x', on: '*', off: 'o', run: '>', idle: '-', dot: '-', ell: '...' }
    : { ok: '✓', warn: '!', bad: '×', on: '●', off: '○', run: '▶', idle: '·', dot: '·', ell: '…' };

  // stable colour per person (same idea as the live panel)
  const PEOPLE = ['38;5;99', '38;5;37', '38;5;204', '38;5;75', '38;5;208', '38;5;35'];
  function person(name) {
    const u = String(name || '');
    if (!color) return u;
    let h = 0;
    for (const ch of u.toLowerCase()) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
    return `\x1b[1;${PEOPLE[h % PEOPLE.length]}m${u}\x1b[0m`;
  }

  const strip = (s) => String(s).replace(/\x1b\[[0-9;]*m/g, '');
  const vlen = (s) => [...strip(s)].length;
  function trunc(s, n) {
    s = String(s == null ? '' : s).replace(/\s+/g, ' ').trim();
    const a = [...s];
    if (n <= 0) return '';
    return a.length > n ? a.slice(0, Math.max(0, n - G.ell.length)).join('') + G.ell : s;
  }
  function pad(s, n) {
    const l = vlen(s);
    return l >= n ? s : s + ' '.repeat(n - l);
  }

  const sep = ` ${G.dot} `;
  const lines = [];
  const api = {
    c, G, width, color, ascii, tty, person, trunc, pad, vlen, strip, sep,
    // "kopa · Demo · …"
    head(...bits) { lines.push([c.brand(t('kopa', 'nogit')), ...bits.filter(Boolean)].join(c.dim(sep))); return api; },
    ok(t) { lines.push(`  ${c.ok(G.ok)} ${t}`); return api; },
    warn(t) { lines.push(`  ${c.warn(G.warn)} ${t}`); return api; },
    bad(t) { lines.push(`  ${c.bad(G.bad)} ${t}`); return api; },
    line(t) { lines.push(t == null ? '' : `  ${t}`); return api; },
    raw(t) { lines.push(t == null ? '' : String(t)); return api; },
    blank() { if (lines.length && lines[lines.length - 1] !== '') lines.push(''); return api; },
    // aligned key/value rows: [[key, value], …]; rows with an empty value are skipped
    rows(pairs) {
      const rows = pairs.filter((p) => p && p[1] != null && p[1] !== '');
      const w = Math.max(0, ...rows.map((p) => vlen(p[0])));
      for (const [k, v] of rows) lines.push(`  ${c.dim(pad(k, w))}  ${v}`);
      return api;
    },
    toString() { return lines.join('\n') + '\n'; },
    print() { out.write(api.toString()); return api; },
  };
  return api;
}

function ago(ts, now = Date.now()) {
  if (!ts) return '';
  const s = Math.max(0, Math.round((now - ts) / 1000));
  if (s < 5) return t('tagad', 'now');
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.round(s / 60)} min`;
  if (s < 86400) return `${Math.round(s / 3600)} h`;
  return `${Math.round(s / 86400)} d`;
}

// "1 fails" / "3 faili" / "21 fails"
function files(n) {
  n = Number(n) || 0;
  return t(`${n} ${n % 10 === 1 && n % 100 !== 11 ? 'fails' : 'faili'}`, `${n} ${n === 1 ? 'file' : 'files'}`);
}
function sessionsWord(n) {
  n = Number(n) || 0;
  return t(`${n} ${n % 10 === 1 && n % 100 !== 11 ? 'sesija' : 'sesijas'}`, `${n} ${n === 1 ? 'session' : 'sessions'}`);
}

const MODE_NAMES = {
  auto: t('komandas vadītājs', 'team lead'),
  ask: t('pajautāt', 'ask'),
  latest: t('jaunākais uzvar', 'newest wins'),
  off: t('izslēgti', 'off'),
};

// Tool name -> plain verb (same wording as the live panel)
function verb(tool) {
  switch (tool) {
    case 'Edit': case 'Write': case 'MultiEdit': case 'NotebookEdit': return t('labo', 'editing');
    case 'Read': return t('lasa', 'reading');
    case 'Bash': return t('palaiž komandu', 'running a command');
    case 'Grep': case 'Glob': return t('meklē', 'searching');
    default: return tool ? t('strādā', 'working') : '';
  }
}
const base = (p) => String(p || '').split('/').pop();

module.exports = { make, ago, files, sessionsWord, MODE_NAMES, verb, base };
