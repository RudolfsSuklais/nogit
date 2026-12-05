'use strict';
// Ignore matcher: DEFAULT_IGNORE + .kopaignore (gitignore-ish globs via picomatch).
const fs = require('fs');
const path = require('path');
const picomatch = require('picomatch');
const { DEFAULT_IGNORE } = require('../shared/protocol');

function readKopaignore(root) {
  try {
    return fs.readFileSync(path.join(root, '.kopaignore'), 'utf8')
      .split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith('#'));
  } catch (_) {
    return [];
  }
}

// Temp files of the daemon's own atomic writes (".<name>.kopa-tmp-<rand>"): never synced, never watched.
const TMP_RE = /(^|\/)\.[^/]*\.kopa-tmp-[a-z0-9]+$/i;
function isTmpName(name) { return /^\..*\.kopa-tmp-[a-z0-9]+$/i.test(name); }

function compile(root, extra) {
  const patterns = [...DEFAULT_IGNORE, ...readKopaignore(root), ...(extra || [])];
  const rules = [];
  for (let p of patterns) {
    let neg = false;
    if (p.startsWith('!')) { neg = true; p = p.slice(1); }
    p = p.replace(/\\/g, '/');
    let anchored = false;
    if (p.startsWith('/')) { anchored = true; p = p.slice(1); }
    if (p.endsWith('/')) p = p.slice(0, -1);
    if (!p) continue;
    const opts = { dot: true, nocase: process.platform === 'win32' };
    let m;
    try { m = picomatch(p, opts); } catch (_) { continue; } // a broken line in .kopaignore must not stop sync
    if (!anchored && !p.includes('/')) {
      // matches any segment (dir or basename)
      rules.push({ neg, test: (rel) => rel.split('/').some((seg) => m(seg)) });
    } else {
      // path pattern: matches the path itself or any parent dir prefix
      rules.push({
        neg,
        test: (rel) => {
          const segs = rel.split('/');
          for (let i = 1; i <= segs.length; i++) if (m(segs.slice(0, i).join('/'))) return true;
          return false;
        },
      });
    }
  }
  return rules;
}

// Returns fn(relPosixPath) -> true if ignored. Negations ("!pattern") re-include.
// fn.reload() re-reads .kopaignore in place (everyone holding the function sees the new rules);
// it returns true when the rules text changed.
function createIgnore(root, extra) {
  let rules = compile(root, extra);
  let text = readKopaignore(root).join('\n');
  function ignored(rel) {
    if (!rel) return false;
    if (TMP_RE.test(rel)) return true;
    let res = false;
    for (const r of rules) {
      if (r.neg ? res : !res) { if (r.test(rel)) res = !r.neg; }
    }
    return res;
  }
  ignored.reload = () => {
    const t = readKopaignore(root).join('\n');
    if (t === text) return false;
    text = t;
    rules = compile(root, extra);
    return true;
  };
  return ignored;
}

module.exports = { createIgnore, isTmpName, TMP_RE };
