'use strict';
const { t } = require('../shared/lang');
// kopa key — give kopa its OWN Anthropic API key for the fast conflict check and AI merges.
// Stored in ~/.kopa/anthropic-key (mode 600), read by the hub. It is deliberately not ANTHROPIC_API_KEY:
// setting that variable would switch the user's whole Claude Code to API billing.
// The key is never taken from argv (shell history), never echoed and never logged.
const fs = require('fs');
const path = require('path');
const home = require('./home');
const ui = require('./ui');
const { userError } = require('./config');

const keyFile = () => path.join(home.kopaHome(), 'anthropic-key');

function readHidden(prompt) {
  return new Promise((resolve, reject) => {
    const stdin = process.stdin;
    process.stderr.write(prompt);
    let buf = '';
    const done = (err) => {
      try { stdin.setRawMode(false); } catch (_) {}
      stdin.pause();
      stdin.removeListener('data', onData);
      process.stderr.write('\n');
      if (err) reject(err); else resolve(buf);
    };
    const onData = (chunk) => {
      for (const ch of String(chunk)) {
        if (ch === '\r' || ch === '\n' || ch === '\u0004') return done();
        if (ch === '\u0003') return done(userError(t('Atcelts.', 'Cancelled.')));
        if (ch === '\u007f' || ch === '\b') buf = buf.slice(0, -1);
        else if (ch >= ' ') buf += ch;
      }
      return undefined;
    };
    try { stdin.setRawMode(true); } catch (_) {}
    stdin.setEncoding('utf8');
    stdin.resume();
    stdin.on('data', onData);
  });
}

function readPiped() {
  return new Promise((resolve) => {
    let data = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (c) => { data += c; if (data.length > 4096) data = data.slice(0, 4096); });
    process.stdin.on('end', () => resolve(data));
    process.stdin.on('error', () => resolve(data));
  });
}

async function run(args = {}) {
  const u = ui.make();
  const file = keyFile();
  const json = (o) => process.stdout.write(JSON.stringify(o, null, 2) + '\n');
  if ((args._ || []).length) {
    throw userError(t('Nedod atslēgu kā argumentu (tā paliktu komandu vēsturē). Palaid "kopa key" un ielīmē atslēgu, kad prasa.', 'Do not pass the key as an argument (it would stay in your shell history). Run "kopa key" and paste the key when asked.'));
  }
  if (args.remove) {
    const had = fs.existsSync(file);
    try { fs.rmSync(file, { force: true }); } catch (_) {}
    if (args.json) return json({ ok: true, removed: had });
    u.head(t('AI atslēga', 'AI key')).ok(had ? t('Atslēga izdzēsta. kopa atkal izmanto tavu Claude kontu (lēnāk).', 'Key deleted. nogit uses your Claude account again (slower).') : t('Atslēga nebija saglabāta.', 'No key was saved.')).print();
    return { removed: had };
  }
  if (args.status) {
    const has = fs.existsSync(file);
    if (args.json) return json({ ok: true, saved: has });
    u.head(t('AI atslēga', 'AI key')).line(has ? t('Atslēga ir saglabāta.', 'A key is saved.') : t('Atslēga nav saglabāta: kopa izmanto tavu Claude kontu (lēnāk).', 'No key saved: nogit uses your Claude account (slower).')).print();
    return { saved: has };
  }
  const raw = process.stdin.isTTY ? await readHidden(t('Ielīmē Anthropic API atslēgu (netiek rādīta) un nospied Enter: ', 'Paste your Anthropic API key (not shown) and press Enter: ')) : await readPiped();
  const key = String(raw || '').trim().split(/\s+/)[0] || '';
  if (!key) throw userError(t('Atslēga ir tukša; nekas nav saglabāts.', 'The key is empty; nothing was saved.'));
  if (!/^sk-[A-Za-z0-9_-]{10,}$/.test(key)) throw userError(t('Tas neizskatās pēc Anthropic API atslēgas (jāsākas ar sk-). Nekas nav saglabāts.', 'That does not look like an Anthropic API key (it should start with sk-). Nothing was saved.'));
  fs.mkdirSync(home.kopaHome(), { recursive: true });
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, key + '\n', { mode: 0o600 });
  fs.renameSync(tmp, file);
  try { fs.chmodSync(file, 0o600); } catch (_) {}
  if (args.json) return json({ ok: true, saved: true });
  u.head(t('AI atslēga', 'AI key'))
    .ok(t('Atslēga saglabāta tikai šajā datorā (~/.kopa/anthropic-key).', 'Key saved on this computer only (~/.kopa/anthropic-key).'))
    .line(t('Konfliktu pārbaude un AI apvienošana tagad iet caur API: ātrāk, maksā centus.', 'Conflict checks and AI merges now go through the API: faster, costs cents.'))
    .line(t('Tā darbojas datorā, kas hostē projektu (kur palaists /nogit:start).', 'It is used on the computer that hosts the project (where /nogit:start was run).'))
    .line(u.c.dim(t('Tavu Claude Code abonementu tas neietekmē. Noņemt: kopa key --remove', 'It does not affect your Claude Code subscription. Remove: kopa key --remove')))
    .print();
  return { saved: true };
}

module.exports = { run, keyFile };
