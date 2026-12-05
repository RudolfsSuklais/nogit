'use strict';
const { t } = require('../shared/lang');
// Build stamp. In the bundled plugin, dist/version.json sits next to kopa.cjs (written by scripts/build-plugin.js);
// when running from source there is no stamp, only the package version.
const fs = require('fs');
const path = require('path');
const { VERSION } = require('../shared/protocol');

let cached = null;
function info() {
  if (cached) return cached;
  const self = process.argv[1] ? path.resolve(process.argv[1]) : '';
  const cands = [];
  if (/kopa\.cjs$/.test(self)) cands.push(path.join(path.dirname(self), 'version.json'));
  cands.push(path.join(__dirname, 'version.json'));
  for (const f of cands) {
    try {
      const j = JSON.parse(fs.readFileSync(f, 'utf8'));
      if (j && j.version) { cached = { version: String(j.version), built: j.built || null, bundled: true }; return cached; }
    } catch (_) {}
  }
  cached = { version: VERSION, built: null, bundled: false };
  return cached;
}

// "0.1.0 (2026-12-04 18:20)" or "0.1.0 (no pirmkoda)"
function label(v = info()) {
  if (!v.built) return `${v.version} (${t('no pirmkoda', 'from source')})`;
  return `${v.version} (${String(v.built).replace('T', ' ').slice(0, 16)})`;
}

function readStamp(file) {
  try {
    const j = JSON.parse(fs.readFileSync(file, 'utf8'));
    return j && j.version ? { version: String(j.version), built: j.built || null } : null;
  } catch (_) { return null; }
}

module.exports = { info, label, readStamp };
