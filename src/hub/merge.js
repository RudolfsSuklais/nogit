'use strict';
// Line-based three-way merge using node-diff3 (ESM-only, loaded lazily).

let diff3Promise = null;
function loadDiff3() {
  if (!diff3Promise) diff3Promise = import('node-diff3');
  return diff3Promise;
}

function splitLines(s) {
  if (!s) return [];
  return s.split(/(?<=\n)/);
}

// ---- line endings ----
// 'crlf' | 'lf' | null (no line breaks). Dominant = the more frequent one.
function eolOf(s) {
  if (!s) return null;
  let crlf = 0, lf = 0;
  for (let i = s.indexOf('\n'); i !== -1; i = s.indexOf('\n', i + 1)) {
    if (i > 0 && s.charCodeAt(i - 1) === 13) crlf++; else lf++;
  }
  if (!crlf && !lf) return null;
  return crlf > lf ? 'crlf' : 'lf';
}
const isMixed = (s) => /\r\n/.test(s) && /(^|[^\r])\n/.test(s);
const toLf = (s) => s.replace(/\r\n/g, '\n');
const toCrlf = (s) => toLf(s).replace(/\n/g, '\r\n');

// How to merge three versions whose line endings disagree (e.g. a Windows editor saved CRLF, a Mac LF):
// compare on LF-normalised text so the EOL difference alone is never a conflict, then give the result the
// file's established style = the dominant EOL of the version currently on the hub (theirs).
// When all sides already agree (the normal case) nothing is normalised and every line keeps its own ending.
function eolPlan(ours, base, theirs) {
  const kinds = [ours, base, theirs].map(eolOf).filter(Boolean);
  const same = kinds.every((k) => k === kinds[0]);
  if (same && ![ours, base, theirs].some(isMixed)) return { normalize: false, eol: kinds[0] || null };
  return { normalize: true, eol: eolOf(theirs) || eolOf(ours) || 'lf' };
}
function applyEol(text, plan) {
  if (!plan.normalize) return text;
  return plan.eol === 'crlf' ? toCrlf(text) : toLf(text);
}

// ---- second pass over a diff3 conflict region ----
// diff3 reports every pair of touching or same-position changes as a conflict. Many of those are not
// real ones, and each needless AI merge costs seconds. A region {a: ours, o: base, b: theirs} is settled
// here when the two sides did not really touch the same lines:
//   1. one side contains the other (o ⊆ b ⊆ a as line subsequences): the sender's file is a later state
//      of something the hub already has (it saved twice before the first ack came back) → the superset.
//   2. the two sides changed different base lines inside the region (adjacent hunks) → apply both.
//   3. both only INSERTED at the same spot, and the inserted blocks have nothing to do with each other
//      (two new imports, two new functions) → keep both, theirs first. Lines that look like two versions
//      of the same thing (same `key:` / `name =`, or mostly the same words) stay a conflict.
const isSubseq = (small, big) => {
  let i = 0;
  for (let j = 0; j < big.length && i < small.length; j++) if (big[j] === small[i]) i++;
  return i === small.length;
};
const toks = (l) => new Set(l.match(/[\p{L}\p{N}_$]+/gu) || []);
const keyOf = (l) => { const m = /^\s*([^:=(]{2,60}?)\s*[:=(]/.exec(l); return m ? m[1].trim() : ''; };
function looksRelated(la, lb) {
  const ta = la.trim(), tb = lb.trim();
  if (!ta || !tb) return false;
  const A = toks(ta), B = toks(tb);
  if (ta === tb) return [...A].join('').length >= 3; // the same real line on both sides: overlapping work
  const ka = keyOf(ta), kb = keyOf(tb);
  if (ka && ka === kb) return true;
  if (!A.size || !B.size) return false;
  let inter = 0;
  for (const w of A) if (B.has(w)) inter++;
  return inter / (A.size + B.size - inter) >= 0.6;
}
function insertBoth(a, b, opts) {
  if (isSubseq(b, a)) return a;
  if (isSubseq(a, b)) return b;
  if (!opts.union) return null;
  if (a.length * b.length > 40000) return null;
  for (const la of a) for (const lb of b) if (looksRelated(la, lb)) return null;
  // theirs (already on the hub) first; make sure the two blocks do not end up glued on one line
  const first = b.length && !b[b.length - 1].endsWith('\n') ? [...b.slice(0, -1), b[b.length - 1] + (opts.eol === 'crlf' ? '\r\n' : '\n')] : b;
  return [...first, ...a];
}
function resolveRegion(c, diffIndices, opts) {
  const { a, o, b } = c;
  if (isSubseq(o, b) && isSubseq(b, a)) return a;
  if (isSubseq(o, a) && isSubseq(a, b)) return b;
  if (!o.length) return insertBoth(a, b, opts);
  if (a.length + o.length + b.length > 4000) return null;
  const ha = diffIndices(o, a).map((h) => ({ s: h.buffer1[0], n: h.buffer1[1], lines: h.buffer2Content || a.slice(h.buffer2[0], h.buffer2[0] + h.buffer2[1]), side: 'a' }));
  const hb = diffIndices(o, b).map((h) => ({ s: h.buffer1[0], n: h.buffer1[1], lines: h.buffer2Content || b.slice(h.buffer2[0], h.buffer2[0] + h.buffer2[1]), side: 'b' }));
  const all = [];
  const usedB = new Set();
  for (const x of ha) {
    let merged = x;
    for (const y of hb) {
      const samePoint = x.n === 0 && y.n === 0 && x.s === y.s;
      const overlap = samePoint
        || (x.n > 0 && y.n > 0 && x.s < y.s + y.n && y.s < x.s + x.n)
        || (x.n === 0 && y.n > 0 && x.s > y.s && x.s < y.s + y.n)
        || (y.n === 0 && x.n > 0 && y.s > x.s && y.s < x.s + x.n);
      if (!overlap) continue;
      if (!samePoint) return null; // both sides rewrote the same base lines: a real conflict
      const both = insertBoth(x.lines, y.lines, opts);
      if (!both) return null;
      merged = { s: x.s, n: 0, lines: both, side: 'ab' };
      usedB.add(y);
    }
    all.push(merged);
  }
  for (const y of hb) if (!usedB.has(y)) all.push(y);
  // an insertion at position s goes before a replacement that starts at s
  all.sort((x, y) => x.s - y.s || x.n - y.n);
  const out = [];
  let pos = 0;
  for (const h of all) {
    if (h.s < pos) return null;
    out.push(...o.slice(pos, h.s), ...h.lines);
    pos = h.s + h.n;
  }
  out.push(...o.slice(pos));
  return out;
}

// Returns { clean: boolean, text: string|null, plan, secondPass?: number }
// opts.union (default true): allow rule 3 above. Pass false when there is no real common base.
async function diff3Texts(ours, base, theirs, opts = {}) {
  if (ours === theirs) return { clean: true, text: ours };
  if (base === theirs) return { clean: true, text: ours };
  if (base === ours) return { clean: true, text: theirs };
  const plan = eolPlan(ours, base, theirs);
  let o = ours, b = base, t = theirs;
  if (plan.normalize) {
    o = toLf(ours); b = toLf(base); t = toLf(theirs);
    // one side only changed line endings: keep the hub's version (and its style) plus the other side's edits
    if (o === t) return { clean: true, text: theirs, plan };
    if (b === t) return { clean: true, text: applyEol(o, plan), plan };
    if (b === o) return { clean: true, text: theirs, plan };
  }
  const { diff3Merge, diffIndices } = await loadDiff3();
  const regions = diff3Merge(splitLines(o), splitLines(b), splitLines(t), { excludeFalseConflicts: true });
  const ropts = { union: opts.union !== false && process.env.KOPA_MERGE_UNION !== 'off', eol: plan.normalize ? 'lf' : (eolOf(theirs) || 'lf') };
  const out = [];
  let secondPass = 0;
  for (const r of regions) {
    if (r.ok) { out.push(...r.ok); continue; }
    const fixed = opts.secondPass === false ? null : resolveRegion(r.conflict, diffIndices, ropts);
    if (!fixed) return { clean: false, text: null, plan };
    out.push(...fixed);
    secondPass++;
  }
  return { clean: true, text: applyEol(out.join(''), plan), plan, secondPass };
}

// The model answers in LF. Give its merge the line endings of the file as it is on the hub (theirs),
// whatever the three inputs looked like.
function eolForResult(text, ours, theirs) {
  const eol = eolOf(theirs) || eolOf(ours);
  if (eol === 'crlf') return toCrlf(text);
  if (eol === 'lf' && !isMixed(theirs)) return toLf(text);
  return text;
}

// Removes a single wrapping ``` fence the model may have added anyway.
function stripFence(text) {
  const t = text.replace(/^\s*\n/, '');
  const m = t.match(/^```[^\n]*\n([\s\S]*?)\n?```\s*$/);
  return m ? m[1] + (m[1].endsWith('\n') ? '' : '\n') : text;
}

module.exports = { diff3Texts, splitLines, stripFence, loadDiff3, eolOf, eolPlan, applyEol, toLf, toCrlf, eolForResult, resolveRegion, looksRelated };
