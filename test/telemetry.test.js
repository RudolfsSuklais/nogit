'use strict';
// Anonymous usage events: what is sent, that it is opt-out, and that nothing private ever leaves.
// Run: node test/telemetry.test.js
const fs = require('fs');
const os = require('os');
const path = require('path');

process.env.KOPA_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'kopa-tele-'));
delete process.env.NOGIT_TELEMETRY; delete process.env.KOPA_TELEMETRY; delete process.env.DO_NOT_TRACK;
delete process.env.NOGIT_TELEMETRY_URL;

let failed = 0; let total = 0;
function ok(cond, name, extra) { total++; if (!cond) failed++; console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${extra ? '  (' + extra + ')' : ''}`); }

const tele = require('../src/agent/telemetry');
const sent = [];
const send = (p) => sent.push(p);
const resetHome = () => { fs.rmSync(process.env.KOPA_HOME, { recursive: true, force: true }); fs.mkdirSync(process.env.KOPA_HOME, { recursive: true }); };

// payload shape + no PII
resetHome(); sent.length = 0;
const p = tele.track('start', { token: 'super-secret-hub-token', send });
ok(p && sent.length === 1, 'track returns and sends one event');
ok(p && Object.keys(p).sort().join(',') === 'event,install,project,ts,version', 'payload has exactly install, project, event, ts, version', p && Object.keys(p).join(','));
const flat = JSON.stringify(p);
ok(!flat.includes('super-secret-hub-token'), 'the raw project token is NEVER sent');
ok(p.project && p.project.length === 16 && p.project !== 'super-secret-hub-token', 'project is a short one-way hash of the token', p && p.project);
ok(/^\d{4}-\d\d-\d\dT/.test(p.ts) && typeof p.version === 'string', 'timestamp and version present');
ok(tele.projectId('a') === tele.projectId('a') && tele.projectId('a') !== tele.projectId('b'), 'project hash is stable and distinct per token');
ok(tele.projectId(null) === null, 'no token -> no project id (e.g. install event)');

// unknown event ignored
ok(tele.track('nope', { send }) === null, 'an unknown event is not sent');

// install fires once per computer
resetHome(); sent.length = 0;
ok(tele.track('install', { send }) && tele.track('install', { send }) === null, 'install is counted once per computer');

// session_active: at most once per day per session
resetHome(); sent.length = 0;
ok(tele.track('session_active', { sessionKey: 's1', send }), 'first session_active for a session is sent');
ok(tele.track('session_active', { sessionKey: 's1', send }) === null, 'same session, same day -> not sent again');
ok(tele.track('session_active', { sessionKey: 's2', send }), 'a different session is counted');

// opt-out: env
resetHome(); sent.length = 0;
process.env.NOGIT_TELEMETRY = '0';
ok(tele.track('start', { send }) === null && sent.length === 0, 'NOGIT_TELEMETRY=0 turns it off');
delete process.env.NOGIT_TELEMETRY;
process.env.KOPA_TELEMETRY = 'off';
ok(tele.track('start', { send }) === null, 'KOPA_TELEMETRY=off also turns it off');
delete process.env.KOPA_TELEMETRY;
process.env.DO_NOT_TRACK = '1';
ok(tele.track('start', { send }) === null, 'DO_NOT_TRACK=1 turns it off');
delete process.env.DO_NOT_TRACK;

// opt-out: the setting (nogit telemetry off)
resetHome(); sent.length = 0;
tele.cli({ _: ['off'] });
ok(tele.enabled() === false && tele.track('start', { send }) === null, 'nogit telemetry off disables it');
tele.cli({ _: ['on'] });
ok(tele.enabled() === true && tele.track('start', { send }), 'nogit telemetry on re-enables it');

// the first-start notice shows once, then not again
resetHome();
ok(/turn off/i.test(tele.NOTICE) && /NOGIT_TELEMETRY=0/.test(tele.NOTICE), 'the notice says how to turn it off');
ok(tele.noticeOnce() && tele.noticeOnce() === null, 'the notice is shown once per computer');

console.log(`\n${total - failed}/${total} passed`);
process.exit(failed ? 1 : 0);
