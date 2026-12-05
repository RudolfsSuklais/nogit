#!/usr/bin/env node
'use strict';
// Apply the saved UI language before anything prints (English by default; `nogit lang lv` turns on Latvian).
// Children we spawn (daemon, agent, hub) inherit KOPA_LANG from the environment we set here.
try {
  if (!process.env.NOGIT_LANG && !process.env.KOPA_LANG) {
    const saved = require('../src/agent/home').readLang();
    if (saved) process.env.KOPA_LANG = saved;
  }
} catch (_) { /* language is best-effort; default English */ }
const path = require('path');
const { t } = require('../src/shared/lang');

function parseArgs(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const [k, v] = a.slice(2).split('=');
      if (v !== undefined) out[k] = v;
      else if (i + 1 < argv.length && !argv[i + 1].startsWith('--')) out[k] = argv[++i];
      else out[k] = true;
    } else out._.push(a);
  }
  return out;
}

const HELP = t(`nogit — live kopdarbs vairākām Claude Code sesijām (komanda: nogit; kopa ir alias)

 Spraudņa režīms (bez init / up; fona aģents palaižas pats):
  nogit start [--name V] [--cwd MAPE] [--no-tunnel] [--copy] [--partner V] [--json]
            šī mape kļūst par kopīgu projektu: palaiž hub + publisku saiti, izdrukā uzaicinājumu
  nogit join <saite> [--name V] [--cwd MAPE] [--json]   pieslēdz mapi cita cilvēka projektam
  nogit link            šī projekta live paneļa / uzaicinājuma saite
  nogit leave           atvieno šo mapi        nogit stop   aptur fona aģentu
  nogit status          kas ir tiešsaistē un ko katra sesija dara
  nogit agents          visu cilvēku aģenti un to stāvoklis (strādā / gaida tevi / salūza)
  nogit notify [on|off|errors]   darbvirsmas paziņojumi (noklusējums: errors)
  nogit say [--to <vārds|anna#2|all>] <teksts>   ziņa citām sesijām (pamodina arī gaidošās)
  nogit conflicts [ask|latest|off]   ko darīt, ja divi grib vienu un to pašu
  nogit doctor          pārbauda, kas strādā un kas ne (aģents, hub, saite, AI)
  nogit trace [--n 120] koordinatora lēmumu žurnāls: kurš ko prasīja, kas tika pajautāts un kāpēc (ne)
  nogit log [--n 20]    izmaiņu kopas: kura sesija ar kuru promptu mainīja kurus failus
  nogit undo [numurs]   atceļ vienu izmaiņu kopu (bez numura: tavu pēdējo)
  nogit ship [-m "ziņa"] [--force]   pabeidz: pārbauda build un iefiksē projektu git (init ja vajag)
  nogit update          ielādē jaunāko kopa versiju no GitHub
  nogit lang [en|lv]    valoda (pēc noklusējuma angļu; "lv" ieslēdz latviešu)
  nogit key [--remove]  sava Anthropic API atslēga ātrākai konfliktu pārbaudei (ielīmē, netiek rādīta)
  Visām komandām: --json
  nogit agent [--port 4546]   fona aģents (parasti palaižas pats)

 Klasiskais režīms:

  nogit hub  [--tunnel] [--conflicts ask|latest|off] [--port 4545] [--data ./kopa-hub-data] [--token T] [--project nosaukums]
            palaiž centrālo hub (vienu komandai) + live paneli
            --tunnel: uzreiz publiska https adrese caur Cloudflare (bez konta)
            --copy: iekopē otram cilvēkam domāto instrukciju starpliktuvē  --partner <vārds>
            --open: atver live paneli pārlūkā
  nogit init --hub <url> --token <T> --name <vārds> [--hook-port 4546]
            pieslēdz šo projekta mapi (ieraksta .kopa/config.json + Claude Code hooks)
  nogit up   palaiž lokālo daemon šajā mapē (sync + hooks). Turi to vaļā, kamēr strādā
  nogit status          kas kurā sesijā notiek
  nogit say [--to <vārds|anna#2|all>] <teksts>   ziņa citām sesijām
  nogit open            atver live paneli
  nogit mcp [--root <mape>]     MCP serveris (stdio) Claude desktop app / Cowork — kopa_* rīki
  nogit mcp-install [--root <mape>]   pievieno kopa MCP serveri Claude desktop app konfigurācijai
  nogit hook <Event> [--port N] [--ensure]  iekšēji: Claude Code command hook (SessionStart)
  nogit wait            iekšēji: asyncRewake Stop hook, kas pamodina gaidošu sesiju, kad atnāk ziņa
  nogit conflicts [ask|latest|off]
            konfliktu režīms visai komandai: ask = jautā cilvēkam, latest = jaunākā norāde uzvar,
            off = nemeklē konfliktus (failu apvienošana joprojām automātiska)
`,
`nogit: live collaboration for several Claude Code sessions (command: nogit; kopa is an alias)

 Plugin mode (no init / up; the background agent starts by itself):
  nogit start [--name N] [--cwd DIR] [--no-tunnel] [--copy] [--partner N] [--json]
            this folder becomes a shared project: starts the hub + a public link, prints an invite
  nogit join <link> [--name N] [--cwd DIR] [--json]   connect this folder to someone else's project
  nogit link            the live panel / invite link of this project
  nogit leave           disconnect this folder      nogit stop   stop the background agent
  nogit status          who is online and what each session is doing
  nogit agents          every person's agents and their state (working / needs you / broke)
  nogit notify [on|off|errors]   desktop notifications (default: errors)
  nogit say [--to <name|anna#2|all>] <text>   message other sessions (wakes idle ones too)
  nogit conflicts [auto|ask|latest|off]   what to do when two sessions want the same thing
  nogit doctor          checks what works and what does not (agent, hub, link, AI)
  nogit trace [--n 120] the coordinator's decision log: who asked what, what was asked and why (not)
  nogit log [--n 20]    change sets: which session changed which files with which prompt
  nogit undo [number]   undo one change set (no number: your last one)
  nogit ship [-m "msg"] [--force]   finish: run the build check and capture the project in git (init if needed)
  nogit update          load the latest nogit version from GitHub
  nogit lang [en|lv]    language (English by default; "lv" turns on Latvian)
  nogit key [--remove]  your own Anthropic API key for faster conflict checks (pasted, not shown)
  nogit telemetry [on|off]   anonymous usage numbers
  All commands: --json
  nogit agent [--port 4546]   background agent (usually starts by itself)

 Classic mode:

  nogit hub  [--tunnel] [--conflicts ask|latest|off] [--port 4545] [--data ./kopa-hub-data] [--token T] [--project name]
            starts the central hub (one per team) + live panel
            --tunnel: a public https address right away through Cloudflare (no account)
            --copy: copies the instructions for the other person to the clipboard  --partner <name>
            --open: opens the live panel in the browser
  nogit init --hub <url> --token <T> --name <name> [--hook-port 4546]
            connects this project folder (writes .kopa/config.json + Claude Code hooks)
  nogit up   starts the local daemon in this folder (sync + hooks). Keep it running while you work
  nogit status          what is happening in which session
  nogit say [--to <name|anna#2|all>] <text>   message other sessions
  nogit open            opens the live panel
  nogit mcp [--root <dir>]     MCP server (stdio) for the Claude desktop app / Cowork, kopa_* tools
  nogit mcp-install [--root <dir>]   adds the kopa MCP server to the Claude desktop app config
  nogit hook <Event> [--port N] [--ensure]  internal: Claude Code command hook (SessionStart)
  nogit wait            internal: asyncRewake Stop hook that wakes an idle session when a message arrives
  nogit conflicts [auto|ask|latest|off]
            overlap mode for the whole team: auto = the team lead decides, ask = ask a person,
            latest = the newest instruction wins, off = no overlap checks (file merging stays automatic)
`);

// npm pack the installed kopa package into <dir>/pkg, resolve the .tgz path (or reject).
function packSelf(dir) {
  const fs = require('fs');
  const { spawn } = require('child_process');
  const root = path.resolve(__dirname, '..');
  const dest = path.join(dir, 'pkg');
  fs.mkdirSync(dest, { recursive: true });
  return new Promise((resolve, reject) => {
    const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
    const child = spawn(npm, ['pack', '--silent', '--pack-destination', dest], {
      cwd: root, shell: process.platform === 'win32', windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'],
    });
    let out = '';
    child.stdout.on('data', (d) => (out += d));
    child.on('error', reject);
    child.on('exit', (code) => {
      const name = out.trim().split(/\r?\n/).pop();
      const file = name && path.join(dest, name);
      if (code === 0 && file && fs.existsSync(file)) resolve(file);
      else reject(new Error('npm pack failed'));
    });
  });
}

async function main() {
  const [cmd, ...rest] = process.argv.slice(2);
  const args = parseArgs(rest);
  switch (cmd) {
    case 'hub': {
      const hub = require('../src/hub/server.js');
      const tunnel = require('../src/hub/tunnel.js');
      // Pack this very package so others can install it straight from the hub: npm i -g <hub>/kopa.tgz
      let tarball = null;
      packSelf(args.data ? path.resolve(args.data) : path.resolve('kopa-hub-data')).then((p) => { tarball = p; }, () => {});
      const h = await hub.start({
        port: args.port ? Number(args.port) : undefined,
        data: args.data ? path.resolve(args.data) : undefined,
        token: args.token,
        project: args.project,
        conflictMode: args.conflicts,
        tarballPath: () => tarball,
        print: true,
      });
      if (args.open) tunnel.openUrl(`http://localhost:${h.port}/?token=${h.token}`);
      if (args.tunnel) {
        process.stdout.write(t('\nPalaižu publisku tuneli (Cloudflare)…\n', '\nStarting a public tunnel (Cloudflare)…\n'));
        try {
          const tun = await tunnel.start(h.port);
          const proj = String(h.project || args.project || t('projekts', 'project')).toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '') || t('projekts', 'project');
          const who = typeof args.partner === 'string' ? args.partner : t('partneris', 'partner');
          const oneLiner = `npm i -g ${tun.url}/kopa.tgz && mkdir -p ~/${proj} && cd ~/${proj} && kopa init --hub ${tun.url} --token ${h.token} --name ${who} && kopa up`;
          const forPartner = t(
            `Pieslēdzies mūsu kopa projektam (Mac/Linux terminālis, vajag Node 18+ un Claude Code):\n\n` +
            `1) Iekopē un palaid:\n${oneLiner}\n\n` +
            `2) Atver jaunu termināļa tabu (Cmd+T) un palaid:\ncd ~/${proj} && claude\n\n` +
            `3) Live panelis: ${tun.url}/?token=${h.token}\n`,
            `Join our nogit project (Mac/Linux terminal, needs Node 18+ and Claude Code):\n\n` +
            `1) Paste and run:\n${oneLiner}\n\n` +
            `2) Open a new terminal tab (Cmd+T) and run:\ncd ~/${proj} && claude\n\n` +
            `3) Live panel: ${tun.url}/?token=${h.token}\n`);
          process.stdout.write(t(
            `\nPubliskā adrese: ${tun.url}\n` +
            `Live panelis:     ${tun.url}/?token=${h.token}\n\n` +
            `──── Nosūti šo otram ────\n${forPartner}────────────────────────\n`,
            `\nPublic address: ${tun.url}\n` +
            `Live panel:     ${tun.url}/?token=${h.token}\n\n` +
            `──── Send this to the other person ────\n${forPartner}────────────────────────\n`));
          if (args.copy && tunnel.copyToClipboard(forPartner)) process.stdout.write(t('(Iekopēts starpliktuvē: vienkārši Ctrl+V čatā.)\n\n', '(Copied to the clipboard: just Ctrl+V in the chat.)\n\n'));
        } catch (e) {
          process.stdout.write(t(`Tunelis neizdevās: ${e.message}\nHub strādā lokāli; otram vajag tavu IP vai tuneli.\n`, `Tunnel failed: ${e.message}\nThe hub runs locally; the other person needs your IP or a tunnel.\n`));
        }
      }
      break;
    }
    case 'init':
      await require('../src/agent/init.js').run(args);
      break;
    case 'up': {
      const daemon = require('../src/agent/daemon.js');
      await daemon.start({ root: args.root ? path.resolve(args.root) : process.cwd(), print: true });
      break;
    }
    case 'status':
      await require('../src/agent/cli.js').status(args);
      break;
    case 'say':
      await require('../src/agent/cli.js').say(args);
      break;
    case 'open':
      await require('../src/agent/cli.js').open(args);
      break;
    case 'conflicts':
      await require('../src/agent/cli.js').conflicts(args);
      break;
    case 'agent':
      await require('../src/agent/machine.js').run(args);
      break;
    case 'start':
      await require('../src/agent/ctl.js').start(args);
      break;
    case 'join':
      await require('../src/agent/ctl.js').join(args);
      break;
    case 'leave':
      await require('../src/agent/ctl.js').leave(args);
      break;
    case 'stop':
      await require('../src/agent/ctl.js').stop(args);
      break;
    case 'link':
      await require('../src/agent/ctl.js').link(args);
      break;
    case 'agent-status':
      await require('../src/agent/ctl.js').agentStatus(args);
      break;
    case 'wait': {
      // asyncRewake Stop hook: exit 2 (text on stderr) wakes the idle Claude session; anything else exits 0
      let code = 0;
      try { code = await require('../src/agent/waitcli.js').run(args); } catch (_) { code = 0; }
      process.exit(code === 2 ? 2 : 0);
      break;
    }
    case 'update':
      await require('../src/agent/update.js').run(args);
      break;
    case 'doctor':
      await require('../src/agent/doctor.js').run(args);
      break;
    case 'telemetry':
      require('../src/agent/telemetry.js').cli(args);
      break;
    case 'lang':
      await require('../src/agent/cli.js').lang(args);
      break;
    case 'agents':
      await require('../src/agent/cli.js').agents(args);
      break;
    case 'notify':
      await require('../src/agent/notify.js').cli(args);
      break;
    case 'trace':
      await require('../src/agent/tracecli.js').run(args);
      break;
    case 'log':
      await require('../src/agent/logcli.js').log(args);
      break;
    case 'undo':
      await require('../src/agent/logcli.js').undo(args);
      break;
    case 'ship':
      await require('../src/agent/shipcli.js').ship(args);
      break;
    case 'key':
      await require('../src/agent/keycli.js').run(args);
      break;
    case 'version':
    case '--version':
    case '-v':
      process.stdout.write(require('../src/agent/version.js').label() + '\n');
      break;
    case 'hook':
      // Claude Code command hook shim: fast, silent, always exit 0
      try { await require('../src/agent/hookcli.js').run(args); } catch (_) { /* never fail a hook */ }
      process.exitCode = 0;
      break;
    case 'mcp':
      await require('../src/agent/mcp.js').run(args);
      break;
    case 'mcp-install':
      await require('../src/agent/mcp-install.js').run(args);
      break;
    case undefined:
    case 'help':
    case '--help':
    case '-h':
      process.stdout.write(HELP);
      break;
    default:
      process.stderr.write(t(`Nezināma komanda: ${cmd}\n\n`, `Unknown command: ${cmd}\n\n`) + HELP);
      process.exitCode = 1;
  }
}

main().catch((e) => {
  const usage = e && typeof e.message === 'string' && /^(Lietošana|Usage):/.test(e.message);
  const msg = e && (e.userFacing || usage) ? e.message : (e && e.stack) || String(e);
  process.stderr.write(t('kopa: ', 'nogit: ') + msg + '\n');
  process.exit(1);
});
