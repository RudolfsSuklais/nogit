'use strict';
// One-link onboarding: generates the installer scripts served at /i/<token> (bash) and /i/<token>.ps1.
// Everything interpolated into a script is sanitized here, server-side.
//
// Both scripts follow the same shape: check the tools, check that the link is still alive, download the
// plugin into ~/.kopa/plugin, enable it for the project folder only, join, and hand over ONE next command.
// The bash script never starts Claude itself (under `curl | bash` Claude Code's stdin is not a terminal).

// -> [a-z0-9._-]; safe inside any shell / PowerShell string and as a folder name.
function slugify(s, fallback) {
  const out = String(s == null ? '' : s)
    .normalize('NFKD').replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^[-.]+|[-.]+$/g, '')
    .slice(0, 40);
  return out || fallback || '';
}

const shq = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`; // bash single-quoted literal
const psq = (s) => `'${String(s).replace(/'/g, "''")}'`; // PowerShell single-quoted literal

function scriptVars({ base, token, project, host, name }) {
  const slug = slugify(project, 'projekts');
  const tokenEnc = encodeURIComponent(String(token));
  return {
    base,
    token: String(token),
    tokenEnc,
    link: `${base}/?token=${tokenEnc}`,
    slug,
    host: slugify(host, 'kopa'),
    name: slugify(name, ''),
  };
}

function bashInstaller(input) {
  const v = scriptVars(input);
  return `#!/usr/bin/env bash
# kopa (nogit): join project "${v.slug}". Run with:  curl -fsSL '${v.base}/i/<token>' | bash
# Everything is inside a function, so a partly downloaded script runs nothing.
# Messages are in Latvian when LC_ALL / LC_MESSAGES / LANG starts with "lv" (or NOGIT_LANG / KOPA_LANG = lv), English otherwise.
set -u

kopa_install() {
  local BASE=${shq(v.base)}
  local LINK=${shq(v.link)}
  local TOK=${shq(v.tokenEnc)}
  local SLUG=${shq(v.slug)}
  local HOST=${shq(v.host)}
  local AS=${shq(v.name)}
  local P="$HOME/.kopa/plugin"

  # ---- language: Latvian for Latvian systems, English for everyone else ----
  local LV=
  case "\${NOGIT_LANG:-\${KOPA_LANG:-}}" in
    lv|LV) LV=1 ;;
    en|EN) ;;
    *) case "\${LC_ALL:-\${LC_MESSAGES:-\${LANG:-}}}" in lv*|LV*) LV=1 ;; esac ;;
  esac
  # m "latviski" "in English": prints the one for this system
  m() { if [ -n "$LV" ]; then printf '%s' "$1"; else printf '%s' "$2"; fi; }

  # ---- izskats: krāsas un "dzīvā" rinda tikai īstā terminālī ----
  local TTY= A= G= R= Y= D= B= Z=
  if [ -t 1 ] && [ -z "\${NO_COLOR:-}" ] && [ "\${TERM:-dumb}" != dumb ]; then
    TTY=1
    A=$'\\033[38;5;99m'; G=$'\\033[38;5;35m'; R=$'\\033[38;5;203m'; Y=$'\\033[38;5;214m'
    D=$'\\033[2m'; B=$'\\033[1m'; Z=$'\\033[0m'
  fi
  local tmp= SPIN= T0=0 CUR= COARSE= PERL=
  local FR=(⠋ ⠙ ⠹ ⠸ ⠼ ⠴ ⠦ ⠧ ⠇ ⠏)
  command -v perl >/dev/null 2>&1 && PERL=1

  # pulkstenis ar milisekundēm: bash 5, GNU date, perl (macOS) vai tikai sekundes
  local CLK=sec dchk
  if [ -n "\${EPOCHREALTIME:-}" ]; then CLK=bash
  else
    dchk=$(date +%s%N 2>/dev/null)
    case "$dchk" in ''|*N) [ -n "$PERL" ] && CLK=perl ;; *) CLK=date ;; esac
  fi
  [ "$CLK" = sec ] && COARSE=1
  now_ms() {
    local e
    case "$CLK" in
      bash) e="\${EPOCHREALTIME/[.,]/}"; printf '%s' "\${e%???}" ;;
      date) e=$(date +%s%N); printf '%s' "\${e%??????}" ;;
      perl) perl -MTime::HiRes=time -e 'printf("%d", time * 1000)' ;;
      *) printf '%s000' "$(date +%s)" ;;
    esac
  }
  unspin() {
    if [ -n "\${SPIN:-}" ]; then
      kill "$SPIN" 2>/dev/null; wait "$SPIN" 2>/dev/null; SPIN=
      printf '\\r\\033[K'
    fi
  }
  # step "teksts": sāk soli. Terminālī rāda rindu, kas griežas, līdz solis pabeigts.
  step() {
    CUR="$1"; T0=$(now_ms)
    [ -n "$TTY" ] || return 0
    ( i=0; while :; do printf '\\r%s%s%s %s…' "$A" "\${FR[$((i % 10))]}" "$Z" "$CUR"; i=$((i + 1)); sleep 0.08; done ) &
    SPIN=$!
  }
  took() {
    [ "$T0" -gt 0 ] 2>/dev/null || return 0
    local t=$(( $(now_ms) - T0 ))
    [ "$t" -ge 0 ] 2>/dev/null || return 0
    if [ -n "$COARSE" ] && [ "$t" -lt 1000 ]; then return 0; fi
    [ "$t" -ge 100 ] || return 0
    printf '  %s%d.%ds%s' "$D" $((t / 1000)) $(((t % 1000) / 100)) "$Z"
  }
  ok() { unspin; printf '%s✓%s %s%s\\n' "$G" "$Z" "$1" "$(took)"; T0=0; }
  note() { unspin; printf '%s!%s %s\\n' "$Y" "$Z" "$1"; }
  fail() {
    unspin
    printf '%s✗%s %s\\n' "$R" "$Z" "$1"
    [ -n "\${2:-}" ] && printf '  %s\\n' "$2"
    exit 1
  }
  # runs again at script exit, when this function's locals are gone: hence the \${x:-} forms
  cleanup() { unspin; if [ -n "\${tmp:-}" ]; then rm -rf "$tmp"; fi; tmp=; }
  trap cleanup EXIT
  trap 'exit 130' INT TERM

  if [ -n "$LV" ]; then printf '%skopa%s · %s aicina tevi uz „%s”\\n' "$B$A" "$Z" "$HOST" "$SLUG"
  else printf '%snogit%s · %s invited you to "%s"\\n' "$B$A" "$Z" "$HOST" "$SLUG"; fi

  local name="$AS"
  if [ -z "$name" ]; then
    name=$(printf '%s' "\${KOPA_NAME:-$(id -un 2>/dev/null)}" | LC_ALL=C tr '[:upper:]' '[:lower:]' | LC_ALL=C tr -cd 'a-z0-9._-')
  fi
  [ -n "$name" ] || name=viesis

  # ---- 0) vide ----
  case "$(uname -s 2>/dev/null)" in
    MINGW*|MSYS*|CYGWIN*)
      fail "$(m "Šis ir Git Bash uz Windows: šeit kopa nevar uzstādīt." "This is Git Bash on Windows: nogit can't be installed from here.")" "$(m "Atver PowerShell un ielīmē:" "Open PowerShell and paste:")  irm '$BASE/i/$TOK.ps1?as=$name' | iex" ;;
  esac
  local os_hint="https://nodejs.org"
  [ "$(uname -s 2>/dev/null)" = Darwin ] && os_hint="brew install node  ($(m vai or) https://nodejs.org)"
  command -v curl >/dev/null 2>&1 || fail "$(m "Nav atrasts curl." "curl not found.")" "$(m "Uzinstalē curl un palaid šo pašu komandu vēlreiz." "Install curl and run the same command again.")"
  command -v tar >/dev/null 2>&1 || fail "$(m "Nav atrasts tar." "tar not found.")" "$(m "Uzinstalē tar un palaid šo pašu komandu vēlreiz." "Install tar and run the same command again.")"
  command -v node >/dev/null 2>&1 || fail "$(m "Nav atrasts Node.js." "Node.js not found.")" "$(m "Uzinstalē: $os_hint, tad palaid šo pašu komandu vēlreiz." "Install it: $os_hint, then run the same command again.")"
  local nv
  nv=$(node -p 'process.versions.node.split(".")[0]' 2>/dev/null </dev/null) || nv=0
  case "$nv" in ''|*[!0-9]*) nv=0 ;; esac
  [ "$nv" -ge 18 ] || fail "$(m "Node.js v$nv ir par vecu (vajag 18 vai jaunāku)." "Node.js v$nv is too old (18 or newer needed).")" "$(m "Atjauno: $os_hint, tad palaid šo pašu komandu vēlreiz." "Update it: $os_hint, then run the same command again.")"
  command -v claude >/dev/null 2>&1 || fail "$(m "Nav atrasts Claude Code." "Claude Code not found.")" "$(m "Uzinstalē: npm i -g @anthropic-ai/claude-code  un palaid šo pašu komandu vēlreiz." "Install it: npm i -g @anthropic-ai/claude-code  and run the same command again.")"
  ok "$(m "Node.js v$nv un Claude Code ir" "Node.js v$nv and Claude Code found")"

  # ---- 1) vai saite vēl dzīva + lejupielāde -> ~/.kopa/plugin ----
  local had=0
  [ -f "$P/dist/kopa.cjs" ] && had=1
  if [ "$had" = 1 ]; then step "$(m "Atjauninu kopa" "Updating nogit")"; else step "$(m "Lejupielādēju kopa" "Downloading nogit")"; fi
  local code
  code=$(curl -sS -o /dev/null -m 20 -w '%{http_code}' "$BASE/api/invite?token=$TOK" 2>/dev/null </dev/null) || code=000
  case "$code" in
    200) ;;
    401|403|404) fail "$(m "Saite vairs nav derīga, palūdz jaunu." "This link is no longer valid. Ask for a new one.")" "$(m "Palūdz $HOST atsūtīt jaunu saiti (tā mainās, kad kopa pie viņa tiek palaista no jauna)." "Ask $HOST for a new link (it changes when they restart nogit).")" ;;
    429) fail "$(m "Par daudz mēģinājumu īsā laikā." "Too many attempts in a short time.")" "$(m "Pagaidi minūti un palaid šo pašu komandu vēlreiz." "Wait a minute and run the same command again.")" ;;
    *) fail "$(m "kopa pie $HOST nav sasniedzama ($BASE)." "Can't reach nogit on $HOST's computer ($BASE).")" "$(m "Iespējams, viņa dators ir izslēgts vai saite ir mainījusies. Pārbaudi internetu vai palūdz jaunu saiti." "Their computer may be off or the link may have changed. Check your internet or ask for a new link.")" ;;
  esac
  tmp=$(mktemp -d "\${TMPDIR:-/tmp}/kopa.XXXXXX" 2>/dev/null) || { tmp=; fail "$(m "Neizdevās izveidot pagaidu mapi." "Could not create a temp folder.")" "$(m "Pārbaudi brīvo vietu diskā." "Check your free disk space.")"; }
  curl -fsSL --retry 2 --retry-delay 1 -m 180 "$BASE/kopa.tgz" -o "$tmp/kopa.tgz" 2>/dev/null </dev/null \\
    || fail "$(m "Neizdevās lejupielādēt kopa no $BASE." "Could not download nogit from $BASE.")" "$(m "Savienojums pārtrūka vai kopa pie $HOST vēl gatavojas. Palaid šo pašu komandu vēlreiz." "The connection dropped or nogit on $HOST's computer is still getting ready. Run the same command again.")"
  mkdir -p "$tmp/x" && tar -xzf "$tmp/kopa.tgz" -C "$tmp/x" 2>/dev/null \\
    || fail "$(m "Lejupielādētā pakotne ir bojāta." "The downloaded package is broken.")" "$(m "Palaid šo pašu komandu vēlreiz." "Run the same command again.")"
  local src="$tmp/x" d
  if [ ! -f "$src/dist/kopa.cjs" ]; then
    for d in "$tmp/x"/*/; do
      if [ -f "\${d}dist/kopa.cjs" ]; then src="\${d%/}"; break; fi
    done
  fi
  [ -f "$src/dist/kopa.cjs" ] || fail "$(m "Pakotnē trūkst dist/kopa.cjs." "The package has no dist/kopa.cjs.")" "$(m "Palūdz $HOST atjaunot kopa un atsūtīt saiti vēlreiz." "Ask $HOST to update nogit and send the link again.")"
  if [ "$had" = 1 ]; then node "$P/dist/kopa.cjs" stop >/dev/null 2>&1 </dev/null; fi
  { mkdir -p "$HOME/.kopa" && rm -rf "$P" && mv "$src" "$P"; } 2>/dev/null \\
    || fail "$(m "Nav tiesību rakstīt mapē $HOME/.kopa." "No permission to write to $HOME/.kopa.")" "$(m "Pārbaudi:" "Check:") ls -ld \\"$HOME/.kopa\\"  $(m "(mapei jāpieder tev, nevis root)." "(the folder must belong to you, not root).")"
  if [ "$had" = 1 ]; then ok "$(m "kopa atjaunināts" "nogit updated")"; else ok "$(m "kopa lejupielādēts" "nogit downloaded")"; fi

  # ---- 2) projekta mape ----
  local dir="\${KOPA_DIR:-}" moved=
  if [ -z "$dir" ]; then
    dir="$HOME/$SLUG"
    local n=1
    while [ -d "$dir" ] && [ -n "$(ls -A "$dir" 2>/dev/null)" ] && [ ! -f "$dir/.kopa/config.json" ]; do
      if [ "$n" = 1 ]; then dir="$HOME/$SLUG-kopa"; else dir="$HOME/$SLUG-kopa-$n"; fi
      n=$((n + 1))
    done
    [ "$dir" != "$HOME/$SLUG" ] && moved=1
  fi
  local disp="$dir"
  case "$dir" in "$HOME"/*) disp="~/\${dir#"$HOME"/}" ;; esac
  [ -n "$moved" ] && note "$(m "~/$SLUG jau ir citi faili, tāpēc izmantoju $disp" "~/$SLUG already has other files, so using $disp")"
  mkdir -p "$dir" 2>/dev/null || fail "$(m "Neizdevās izveidot mapi $dir." "Could not create the folder $dir.")" "$(m "Norādi citu: KOPA_DIR=/cits/ceļš un palaid komandu vēlreiz." "Pick another one: KOPA_DIR=/other/path and run the command again.")"
  [ -w "$dir" ] || fail "$(m "Nav tiesību rakstīt mapē $dir." "No permission to write to $dir.")" "$(m "Norādi citu: KOPA_DIR=/cits/ceļš un palaid komandu vēlreiz." "Pick another one: KOPA_DIR=/other/path and run the command again.")"

  # ---- 3) Claude Code spraudnis: tikai šai mapei (--scope local), lai citas Claude sesijas tas neskar ----
  step "$(m "Ieslēdzu Claude Code spraudni" "Enabling the Claude Code plugin")"
  claude plugin marketplace add "$P" >/dev/null 2>&1 </dev/null
  if [ "$had" = 1 ]; then claude plugin marketplace update kopa-tools >/dev/null 2>&1 </dev/null; fi
  (cd "$dir" && claude plugin install kopa@kopa-tools --scope local >/dev/null 2>&1 </dev/null)
  if [ "$had" = 1 ]; then (cd "$dir" && claude plugin update kopa@kopa-tools --scope local >/dev/null 2>&1 </dev/null); fi
  (cd "$dir" && claude plugin list 2>/dev/null </dev/null) | grep -q 'kopa@kopa-tools' \\
    || fail "$(m "Claude Code spraudni neizdevās uzinstalēt." "Could not install the Claude Code plugin.")" "$(m "Palaid pats:" "Run it yourself:") claude plugin marketplace add ~/.kopa/plugin && cd \\"$dir\\" && claude plugin install kopa@kopa-tools --scope local"
  ok "$(m "Claude Code spraudnis ieslēgts šai mapei" "Claude Code plugin enabled for this folder")"

  # ---- 4) pieslēgšanās ----
  step "$(m "Pieslēdzos projektam" "Joining the project")"
  local out rc last
  out=$(node "$P/dist/kopa.cjs" join "$LINK" --cwd "$dir" --name "$name" 2>&1 </dev/null); rc=$?
  last=$(printf '%s\\n' "$out" | grep -v '^[[:space:]]*$' | tail -n 1)
  if [ "$rc" -ne 0 ]; then
    case "$out" in
      *401*|*nederīg*|*tokens*) fail "$(m "Saite vairs nav derīga, palūdz jaunu." "This link is no longer valid. Ask for a new one.")" "$(m "Palūdz $HOST atsūtīt jaunu saiti." "Ask $HOST for a new link.")" ;;
    esac
    fail "$(m "Neizdevās pieslēgties:" "Could not join:") \${last:-$(m "nezināma kļūda" "unknown error")}" "$(m "Pārbaudi, vai kopa pie $HOST vēl darbojas, un palaid komandu vēlreiz." "Check that nogit is still running on $HOST's computer and run the command again.")"
  fi
  ok "\${last:-$(m "Pieslēgts kā $name" "Joined as $name")}"
  rm -rf "$tmp"; tmp=

  # ---- 5) kopsavilkums. Claude no šejienes netiek palaists: zem "curl | bash" tā ievade nav terminālis,
  # un Claude Code uz macOS ar pāradresētu /dev/tty krīt (EINVAL kqueue). Tāpēc viena rinda, ko ielīmēt. ----
  local next="cd \\"$dir\\" && claude" copied= paste="Cmd+V"
  if [ "\${KOPA_NO_CLAUDE:-}" != 1 ]; then
    if command -v pbcopy >/dev/null 2>&1; then printf '%s' "$next" | pbcopy 2>/dev/null && copied=1
    elif [ -n "\${WAYLAND_DISPLAY:-}" ] && command -v wl-copy >/dev/null 2>&1; then printf '%s' "$next" | wl-copy 2>/dev/null && copied=1; paste="Ctrl+Shift+V"
    elif [ -n "\${DISPLAY:-}" ] && command -v xclip >/dev/null 2>&1; then printf '%s' "$next" | xclip -selection clipboard 2>/dev/null && copied=1; paste="Ctrl+Shift+V"
    fi
  fi
  local bar="\${A}│\${Z}"
  if [ -n "$LV" ]; then
    printf '\\n%s %sGatavs.%s Projekts ir mapē %s\\n' "$bar" "$B" "$Z" "$disp"
    if [ -n "$copied" ]; then printf '%s Tālāk ielīmē (%s) un nospied Enter:\\n' "$bar" "$paste"
    else printf '%s Tālāk palaid:\\n' "$bar"; fi
  else
    printf '\\n%s %sDone.%s The project is in %s\\n' "$bar" "$B" "$Z" "$disp"
    if [ -n "$copied" ]; then printf '%s Next, paste (%s) and press Enter:\\n' "$bar" "$paste"
    else printf '%s Next, run:\\n' "$bar"; fi
  fi
  printf '%s   %s%s%s\\n' "$bar" "$B" "$next" "$Z"
  printf '%s %s%s%s\\n' "$bar" "$D" "$(m "Pirmajā reizē Claude pajautās, vai uzticies mapei: atbildi Jā." "The first time, Claude asks whether you trust this folder: answer Yes.")" "$Z"
}

kopa_install
`;
}

// PowerShell 5.1+ (Windows). The script is pure ASCII: Latvian and English texts travel as base64 UTF-8 and are
// decoded at run time, so it works whatever encoding the shell assumes for the script itself.
function psInstaller(input) {
  const v = scriptVars(input);
  const b64 = (s) => `(T '${Buffer.from(s, 'utf8').toString('base64')}')`;
  // both languages travel in the script; Pick chooses at run time by the Windows culture
  const T = (lv, en) => `(Pick ${b64(lv)} ${b64(en)})`;
  return `# kopa (nogit): join project "${v.slug}". Run with:  irm '${v.base}/i/<token>.ps1' | iex
# Runs only in memory: nothing is written to disk as a script (Windows Smart App Control blocks downloaded script files).
& {
  $ErrorActionPreference = 'Continue'
  $ProgressPreference = 'SilentlyContinue'
  $base = ${psq(v.base)}
  $link = ${psq(v.link)}
  $tok = ${psq(v.tokenEnc)}
  $slug = ${psq(v.slug)}
  $hostName = ${psq(v.host)}
  $as = ${psq(v.name)}
  function T([string]$b) { [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($b)) }
  # language: Latvian when (Get-Culture) is lv-*, English otherwise; NOGIT_LANG / KOPA_LANG = lv | en override
  $lvUi = $false
  $forced = [string]$env:NOGIT_LANG
  if (-not $forced) { $forced = [string]$env:KOPA_LANG }
  if ($forced -eq 'lv') { $lvUi = $true }
  elseif ($forced -ne 'en') { try { $lvUi = ((Get-Culture).Name -like 'lv*') } catch { $lvUi = $false } }
  function Pick([string]$lv, [string]$en) { if ($lvUi) { $lv } else { $en } }
  $live = $false
  try { $live = -not [Console]::IsOutputRedirected } catch { $live = $false }
  $sw = [Diagnostics.Stopwatch]::StartNew()
  $timed = $false
  $cr = [string][char]13
  function Wipe { if ($live) { Write-Host ($cr + (' ' * 78) + $cr) -NoNewline } }
  function Step([string]$m) {
    $sw.Restart(); Set-Variable -Name timed -Value $true -Scope 1
    if ($live) { Write-Host ('  .. ' + $m) -NoNewline -ForegroundColor DarkGray }
  }
  function Ok([string]$m) {
    Wipe
    Write-Host '[ok] ' -ForegroundColor Green -NoNewline
    if ($timed) {
      Write-Host $m -NoNewline
      Write-Host ('  ' + $sw.Elapsed.TotalSeconds.ToString('0.0', [Globalization.CultureInfo]::InvariantCulture) + 's') -ForegroundColor DarkGray
    } else { Write-Host $m }
    Set-Variable -Name timed -Value $false -Scope 1
  }
  function Note([string]$m) { Wipe; Write-Host '[!]  ' -ForegroundColor Yellow -NoNewline; Write-Host $m }
  function Bad([string]$m, [string]$fix) {
    Wipe
    Write-Host '[x]  ' -ForegroundColor Red -NoNewline; Write-Host $m
    if ($fix) { Write-Host ('     ' + $fix) }
  }
  $again = ${T('Pēc tam palaid šo pašu komandu vēlreiz.', 'Then run the same command again.')}
  $newLink = ${T('Saite vairs nav derīga, palūdz jaunu.', 'This link is no longer valid. Ask for a new one.')}

  Write-Host (Pick 'kopa' 'nogit') -ForegroundColor Magenta -NoNewline
  Write-Host (${T(' · {0} aicina tevi uz „{1}”', ' · {0} invited you to "{1}"')} -f $hostName, $slug)

  # a) Node.js 18+ and Claude Code
  $nv = 0
  if (Get-Command node -ErrorAction SilentlyContinue) {
    try { $nv = [int]((& node -p "process.versions.node.split('.')[0]" 2>$null) | Select-Object -First 1) } catch { $nv = 0 }
  }
  if ($nv -lt 18) {
    Bad ${T('Nav atrasts Node.js 18 vai jaunāks.', 'Node.js 18 or newer not found.')} ('winget install OpenJS.NodeJS.LTS   (https://nodejs.org). ' + $again)
    return
  }
  if (-not (Get-Command claude -ErrorAction SilentlyContinue)) {
    Bad ${T('Nav atrasts Claude Code.', 'Claude Code not found.')} ('npm i -g @anthropic-ai/claude-code. ' + $again)
    return
  }
  Ok (${T('Node.js v{0} un Claude Code ir', 'Node.js v{0} and Claude Code found')} -f $nv)

  # b) is the link still alive, then download -> %USERPROFILE%\\.kopa\\plugin
  $root = Join-Path $env:USERPROFILE '.kopa'
  $plugin = Join-Path $root 'plugin'
  $cjs = Join-Path $plugin 'dist\\kopa.cjs'
  $had = Test-Path $cjs
  if ($had) { Step ${T('Atjauninu kopa', 'Updating nogit')} } else { Step ${T('Lejupielādēju kopa', 'Downloading nogit')} }
  try { [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12 } catch {}
  $code = 0
  try {
    $resp = Invoke-WebRequest -UseBasicParsing -Uri ($base + '/api/invite?token=' + $tok) -TimeoutSec 20 -ErrorAction Stop
    $code = [int]$resp.StatusCode
  } catch {
    try { $code = [int]$_.Exception.Response.StatusCode } catch { $code = 0 }
  }
  if ($code -eq 401 -or $code -eq 403 -or $code -eq 404) {
    Bad $newLink (${T('Palūdz {0} atsūtīt jaunu saiti (tā mainās, kad kopa pie viņa tiek palaista no jauna).', 'Ask {0} for a new link (it changes when they restart nogit).')} -f $hostName)
    return
  }
  if ($code -eq 429) {
    Bad ${T('Par daudz mēģinājumu īsā laikā.', 'Too many attempts in a short time.')} ${T('Pagaidi minūti un palaid šo pašu komandu vēlreiz.', 'Wait a minute and run the same command again.')}
    return
  }
  if ($code -ne 200) {
    Bad (${T('kopa pie {0} nav sasniedzama ({1}).', 'Can\'t reach nogit on {0}\'s computer ({1}).')} -f $hostName, $base) ${T('Iespējams, viņa dators ir izslēgts vai saite ir mainījusies. Pārbaudi internetu vai palūdz jaunu saiti.', 'Their computer may be off or the link may have changed. Check your internet or ask for a new link.')}
    return
  }
  $tmp = Join-Path ([IO.Path]::GetTempPath()) ('kopa-' + [Guid]::NewGuid().ToString('N'))
  $x = Join-Path $tmp 'x'
  New-Item -ItemType Directory -Force -Path $x | Out-Null
  $tgz = Join-Path $tmp 'kopa.tgz'
  $got = $false
  foreach ($attempt in 1, 2) {
    try { Invoke-WebRequest -UseBasicParsing -Uri ($base + '/kopa.tgz') -OutFile $tgz -TimeoutSec 180 -ErrorAction Stop; $got = $true; break } catch { Start-Sleep -Milliseconds 800 }
  }
  if (-not $got) {
    Bad (${T('Neizdevās lejupielādēt kopa no {0}.', 'Could not download nogit from {0}.')} -f $base) (${T('Savienojums pārtrūka vai kopa pie {0} vēl gatavojas. Palaid šo pašu komandu vēlreiz.', 'The connection dropped or nogit on {0}\'s computer is still getting ready. Run the same command again.')} -f $hostName)
    Remove-Item -Recurse -Force $tmp -ErrorAction SilentlyContinue
    return
  }
  $tar = Join-Path $env:SystemRoot 'System32\\tar.exe'
  if (-not (Test-Path $tar)) { $tar = 'tar' }
  try { & $tar -xzf $tgz -C $x 2>&1 | Out-Null } catch { $global:LASTEXITCODE = 1 }
  $src = $x
  if (-not (Test-Path (Join-Path $src 'dist\\kopa.cjs'))) {
    $sub = Get-ChildItem -Directory $x -ErrorAction SilentlyContinue | Where-Object { Test-Path (Join-Path $_.FullName 'dist\\kopa.cjs') } | Select-Object -First 1
    if ($sub) { $src = $sub.FullName } else { $src = $null }
  }
  if (-not $src) {
    Bad ${T('Lejupielādētā pakotne ir bojāta vai sistēmā nav tar (vajag Windows 10 vai jaunāku).', 'The downloaded package is broken, or this system has no tar (Windows 10 or newer needed).')} $again
    Remove-Item -Recurse -Force $tmp -ErrorAction SilentlyContinue
    return
  }
  if ($had) { try { & node $cjs stop 2>&1 | Out-Null } catch {} }
  New-Item -ItemType Directory -Force -Path $root -ErrorAction SilentlyContinue | Out-Null
  if (Test-Path $plugin) { Remove-Item -Recurse -Force $plugin -ErrorAction SilentlyContinue }
  if (Test-Path $plugin) { Copy-Item -Path (Join-Path $src '*') -Destination $plugin -Recurse -Force -ErrorAction SilentlyContinue }
  else { Move-Item -Path $src -Destination $plugin -ErrorAction SilentlyContinue }
  Remove-Item -Recurse -Force $tmp -ErrorAction SilentlyContinue
  if (-not (Test-Path $cjs)) {
    Bad (${T('Neizdevās ierakstīt {0}.', 'Could not write {0}.')} -f $plugin) ${T('Aizver visus Claude logus un palaid šo pašu komandu vēlreiz.', 'Close all Claude windows and run the same command again.')}
    return
  }
  if ($had) { Ok ${T('kopa atjaunināts', 'nogit updated')} } else { Ok ${T('kopa lejupielādēts', 'nogit downloaded')} }

  # c) project folder
  $dir = $env:KOPA_DIR
  if (-not $dir) {
    $first = Join-Path $env:USERPROFILE $slug
    $dir = $first
    $n = 1
    while ((Test-Path $dir) -and (@(Get-ChildItem -Force $dir -ErrorAction SilentlyContinue).Count -gt 0) -and (-not (Test-Path (Join-Path $dir '.kopa\\config.json')))) {
      if ($n -eq 1) { $dir = $first + '-kopa' } else { $dir = $first + '-kopa-' + $n }
      $n = $n + 1
    }
    if ($dir -ne $first) { Note (${T('{0} jau ir citi faili, tāpēc izmantoju {1}', '{0} already has other files, so using {1}')} -f $first, $dir) }
  }
  New-Item -ItemType Directory -Force -Path $dir -ErrorAction SilentlyContinue | Out-Null
  if (-not (Test-Path $dir)) {
    Bad (${T('Neizdevās izveidot mapi {0}.', 'Could not create the folder {0}.')} -f $dir) ${T('Norādi citu mapi mainīgajā KOPA_DIR un palaid komandu vēlreiz.', 'Set another folder in KOPA_DIR and run the command again.')}
    return
  }

  # d) Claude Code plugin: enabled for this folder only (--scope local)
  Step ${T('Ieslēdzu Claude Code spraudni', 'Enabling the Claude Code plugin')}
  try { & claude plugin marketplace add $plugin 2>&1 | Out-Null } catch {}
  if ($had) { try { & claude plugin marketplace update kopa-tools 2>&1 | Out-Null } catch {} }
  $list = ''
  Push-Location $dir
  try { & claude plugin install kopa@kopa-tools --scope local 2>&1 | Out-Null } catch {}
  if ($had) { try { & claude plugin update kopa@kopa-tools --scope local 2>&1 | Out-Null } catch {} }
  try { $list = (& claude plugin list 2>&1 | Out-String) } catch {}
  Pop-Location
  if ($list -notmatch 'kopa@kopa-tools') {
    Bad ${T('Claude Code spraudni neizdevās uzinstalēt.', 'Could not install the Claude Code plugin.')} ('claude plugin marketplace add "' + $plugin + '"; cd "' + $dir + '"; claude plugin install kopa@kopa-tools --scope local')
    return
  }
  Ok ${T('Claude Code spraudnis ieslēgts šai mapei', 'Claude Code plugin enabled for this folder')}

  # e) join
  Step ${T('Pieslēdzos projektam', 'Joining the project')}
  $name = $as
  if (-not $name) {
    $name = $env:KOPA_NAME
    if (-not $name) { $name = $env:USERNAME }
    $name = ([string]$name).ToLowerInvariant() -replace '[^a-z0-9._-]', ''
  }
  if (-not $name) { $name = 'viesis' }
  $out = @()
  $rc = 1
  try { $out = @(& node $cjs join $link --cwd $dir --name $name 2>&1); $rc = $LASTEXITCODE } catch { $out = @("$_") }
  $all = ($out | ForEach-Object { "$_" }) -join ' '
  $last = $out | ForEach-Object { "$_" } | Where-Object { $_.Trim() } | Select-Object -Last 1
  if ($rc -ne 0) {
    if ($all -match '401|token') { Bad $newLink (${T('Palūdz {0} atsūtīt jaunu saiti.', 'Ask {0} for a new link.')} -f $hostName) }
    else { Bad (${T('Neizdevās pieslēgties: {0}', 'Could not join: {0}')} -f $last) (${T('Pārbaudi, vai kopa pie {0} vēl darbojas, un palaid komandu vēlreiz.', 'Check that nogit is still running on {0}\'s computer and run the command again.')} -f $hostName) }
    return
  }
  if (-not $last) { $last = (${T('Pieslēgts kā {0}', 'Joined as {0}')} -f $name) }
  Ok $last

  # f) done
  Write-Host ''
  Write-Host ' | ' -ForegroundColor Magenta -NoNewline
  Write-Host (${T('Gatavs. Projekts ir mapē {0}', 'Done. The project is in {0}')} -f $dir)
  Write-Host ' | ' -ForegroundColor Magenta -NoNewline
  Write-Host ${T('Pirmajā reizē Claude pajautās, vai uzticies mapei: atbildi Jā.', 'The first time, Claude asks whether you trust this folder: answer Yes.')} -ForegroundColor DarkGray
  Set-Location $dir
  if ($env:KOPA_NO_CLAUDE -eq '1') {
    Write-Host ' | ' -ForegroundColor Magenta -NoNewline
    Write-Host ${T('Tālāk šajā mapē palaid: claude', 'Next, run in this folder: claude')}
    return
  }
  Write-Host ' | ' -ForegroundColor Magenta -NoNewline
  Write-Host ${T('Atveru Claude…', 'Opening Claude…')}
  claude
}
`;
}

module.exports = { slugify, bashInstaller, psInstaller, scriptVars };
