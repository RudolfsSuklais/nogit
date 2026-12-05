'use strict';
// UI language. English by default for everyone; Latvian only when it is turned on with
// `nogit lang lv` (saved in ~/.kopa) or the env NOGIT_LANG / KOPA_LANG = lv.
// The saved setting is turned into KOPA_LANG by the entry point before anything prints
// (see bin/kopa.js and the daemon/agent), so this module only ever looks at the env.
// Usage: t('Latviski', 'In English'), or t({ lv: '...', en: '...' }).
let cached = null;
function lang() {
  if (cached) return cached;
  const env = String(process.env.NOGIT_LANG || process.env.KOPA_LANG || '').toLowerCase();
  if (env === 'lv' || env === 'en') return (cached = env);
  return (cached = 'en'); // plain English by default
}
// Set the language for this process (used after reading the saved setting). 'lv' | 'en'.
function applyLang(v) {
  v = String(v || '').toLowerCase();
  if (v !== 'lv' && v !== 'en') return null;
  process.env.KOPA_LANG = v;
  cached = v;
  return v;
}
function t(lv, en) {
  if (lv && typeof lv === 'object') return lang() === 'lv' ? lv.lv : lv.en;
  return lang() === 'lv' ? lv : en;
}
function _reset() { cached = null; } // tests
module.exports = { lang, t, applyLang, _reset };
