# kopa simulation report

Scale, chaos, session and onboarding simulations against the real hub and the real agents.
Everything runs on one Linux box (2 vCPUs, Node 22); "machines" are separate processes and folders.
AI is a local mock server or `KOPA_AI=off`. No real API call, the real `claude` is never spawned.

## What was tested, and when

The source changed continuously while this was written (other engineers were fixing things, partly from
these same scripts). So there are two columns everywhere:

| Label | Code | Runs |
|---|---|---|
| **v0** | commit `20ed15b` (first commit) | 1 round, seed 111, from a `git archive` copy |
| **v0.2.0** | commit `ee7fe64` (`src/` identical to the frozen copy used, except the version string) | 3 rounds (seeds 111, 222, 333) on a frozen copy + 1 round on the live tree (seeds 555 / 556) |

A work-in-progress copy frozen at 19:58 (uncommitted changes on top of `4d50c03`) was also run for 3 rounds,
seeds 101/202/303. Its results differed from v0.2.0 in one chaos row only (see F9). The three variant runs
under "Other numbers" were made on that copy.

Caveat on the 3 rounds: the box was shared. During them another process tree was running the same simulations
(I saw its processes; in the one round where I measured, the machine was at 166 % of 200 % CPU). This only
moved the hook-latency numbers, see "Flaky".

## How to run

```
node test/sim-scale.js        # ~70 s   SIM_PEOPLE=4 SIM_SECS=30 for one team size at full length
node test/sim-chaos.js        # ~85 s   SIM_ONLY=offline,crossed runs single phases
node test/sim-sessions.js     # ~27 s   SIM_ONLY=conflicts,messages ...
node test/sim-onboarding.js   # ~78 s   SIM_VERBOSE=1 prints every CLI call
node test/sim-netdrop.js      # ~32 s   extra: silently dead connection
```

All take `SIM_SEED=<n>` (always printed; drives every random choice, timing stays real) and `SIM_KEEP=1`
(keep the temp folders). Exit code 0/1, a PASS/FAIL table at the end. `test/sim-lib.js` holds the shared parts
(child-process hub and daemons, passive probe, fault-injecting TCP proxy, mock AI, token accounting).
Other `sim-scale` knobs: `SIM_AI=off`, `SIM_AI_MERGE_MS=3000,6000`, `SIM_NET_MS`, `SIM_STRESS=n`, `SIM_DRAIN_MS`.

To repeat the v0 column (the scripts only use interfaces that already existed there):

```
mkdir -p /tmp/kopa-v0/test && git archive 20ed15b src bin package.json plugin .claude-plugin | tar -x -C /tmp/kopa-v0
ln -s "$PWD/node_modules" /tmp/kopa-v0/node_modules && cp test/sim*.js /tmp/kopa-v0/test/
(cd /tmp/kopa-v0 && SIM_SEED=111 node test/sim-chaos.js)
```

How edits are checked: every simulated edit adds one unique token (`tk_…`). At the end every token must be in
the hub copy, every folder must be byte-identical to the hub (memory and data dir), no conflict markers, and
no version may appear for 3 s after the writers stop.

## Results

### sim-scale (2, 3, 4 people × 5 sessions, 300 files, own files + shared files in separate regions + same-line edits)

| Check | v0 | v0.2.0 (3 rounds + 1) |
|---|---|---|
| Initial sync of 300 files to empty folders | pass | pass |
| All folders byte-identical to each other and to the hub (memory and disk) | pass | pass |
| No conflict markers | pass | pass |
| No lost edit in distinct regions | pass in this run; **lost 35 and 3 tokens in 2 runs on a loaded CPU**, of about 8 four-person runs (F3) | pass (0 lost in 7 runs + 2 stressed runs) |
| No lost same-line edit (mock AI) | pass | pass |
| No ping-pong (versions stop when writers stop) | pass | pass |
| Distinct-region edits never need the AI | **FAIL** (1–5 AI merges per run) (F1) | pass |
| A saved edit never disappears from its author's own disk | **FAIL** (24 / 77 / 139 edits per team size, up to 3.4 s) (F1) | pass |
| A session never reads a half-written file | pass in this run; fails under load (F3) | pass |
| Hook replies p95 < 20 ms | pass at 2 and 3 people; 4 people 73 ms (box busy) | pass on a quiet box; **flaky** at 4 people when the box is shared |
| Save → other disk latency | pass | pass |
| Hub and daemons did not crash | pass | pass |

### sim-chaos (3 people, light background load, one fault after another, same assertions after each)

| Phase | v0 | v0.2.0 (3 rounds + 1) |
|---|---|---|
| Agent kill -9 mid-write + restart | **FAIL** (1 file diverged, 1 edit lost) | pass |
| Hub restart, graceful, same data dir | pass | pass |
| Hub kill -9 + restart | **FAIL**: 5 of 5 acked edits reverted on all 3 disks (F2) | pass |
| Offline 5 s, both sides edit (same file, same line, delete vs edit) | pass | pass |
| …same new file name created on both sides during the gap | **FAIL** (offline side moved to `.kopa/backup`, not merged) | pass |
| …offline edit vs 35 newer versions, AI unavailable | **FAIL**: 35 of 36 edits lost (F9) | pass |
| Delete vs edit races online (20 files) | pass | pass |
| Rename a 100-file directory while the other side edits inside | pass (see O7) | pass (see O7) |
| Rapid saves (10 writes 3 ms apart) | pass | pass |
| Big file 4 MB, concurrent edits, binary last-writer-wins | **FAIL** (binary stayed different on one machine) (F4) | pass |
| File outgrows the 5 MB limit, then a remote edit arrives | **FAIL** (local 6 MB file silently replaced) (F7) | pass |
| Crossed conflicting saves with no AI | **FAIL**: 5 of 5 files stay different forever (F4) | pass |
| Same new file name on two machines at once | pass | pass |
| CRLF file, different lines | pass | pass |
| CRLF file, same line (AI merge) keeps CRLF | **FAIL** (whole file became LF) (F8) | pass |
| One side re-saves as CRLF, other edits another line | **FAIL** (needed the AI, result LF) (F8) | pass |
| No flip-flop on alternating CRLF/LF saves | pass | pass |
| `.env`, `node_modules`, `.git`, `dist`, `*.log` never leave the machine | pass | pass |
| A rule added to `.kopaignore` applies to new files | **FAIL** (synced to everyone) (F6) | pass |
| Slow writer (two chunks 120 ms apart) is never published half-written | **FAIL** (F3) | pass |
| File ↔ directory of the same name | pass here; failed in 1 of 2 earlier runs (F10) | pass |
| Final convergence, no ping-pong, no crash | pass | pass |

### sim-sessions

| Check | v0 | v0.2.0 (3 rounds + 1) |
|---|---|---|
| Labels unique and stable, subagents `<parent>/<type>`, hub list = started − ended (260 random ops) | pass | pass |
| SessionEnd removes sessions, subagents, claims | pass | pass |
| 200 start/stop cycles: nothing left, memory flat | pass | pass |
| Session closed while idle is removed | n/a (no `kopa wait` yet) | pass |
| `ask`: two people → only the newer one stopped, exactly once | pass | pass |
| `ask`: two sessions of the same person | pass | pass |
| `ask`: three-way | pass | pass |
| `ask`: older session not stopped later for its own task | **FAIL** (F11) | pass |
| `ask`: a conflict not yet shown survives a second prompt | **FAIL** (dropped silently) (F11) | pass |
| Switching to `off` withdraws a pending conflict | **FAIL** (F11) | pass |
| `off` never blocks, `latest` never blocks and notifies the older session | pass | pass |
| Burst of 40 prompts in 2 s: hook p95 < 20 ms, sync unaffected | pass | pass |
| `say` → user / one session / all: right sessions, exactly once | pass | pass |
| `say` → idle session is woken, not repeated | n/a | pass |
| `say` → user with no open session, delivered once later | pass | pass |
| `say` → user whose agent is offline for a moment | **FAIL** (dropped) (F12) | pass |
| `kopa say` CLI | pass | pass |

### sim-onboarding (machine-agent CLI, 2,000-file project)

| Check | v0 | v0.2.0 (3 rounds + 1) |
|---|---|---|
| `kopa start` with 2,000 files | pass | pass |
| Join with wrong token / dead hub / silent hub / not a URL / no token / not a kopa server: one clean line, exit 1, folder untouched | pass (6 of 6) | pass (6 of 6) |
| Hub disappears right after the token check | **FAIL** (O3) | **FAIL** (O3) |
| Two guests join in the same second | pass | pass |
| Joining the same folder twice | pass | pass |
| Non-empty folder with conflicting files: hub wins, local copies kept in `.kopa/backup` | pass | pass |
| …and the person is told | **FAIL** | pass: told through the first hook reply, not by `kopa join` itself (I corrected this check after the 3 rounds; 1 run, seed 556) |
| Two folders of the same person on one machine sync with each other | **FAIL** (O4) | **FAIL** (O4) |
| Two machines using the same invite link are told apart | **FAIL** (O5) | **FAIL** (O5) |
| `leave`, edits on both sides, re-`join` | pass | pass |
| Hub dies mid-initial-sync: no partial files, no stack trace | pass | pass |
| …join says the project is not complete | **FAIL** | pass |
| Host restart after kill -9: same link, guests reconnect and converge, edits from both sides survive | pass | pass |
| Guest on 3 s round trip / 256 kbit/s: join returns, project arrives, hooks fast | pass | pass |
| …live edits on a quiet link | pass | pass |
| …live edits while the team is busy | **FAIL** (O2) | **FAIL** (O2) |

### sim-netdrop (extra)

| Check | v0.2.0 (3 runs) |
|---|---|
| A connection that dies silently is noticed within 30 s (and 45 s) | **FAIL** 3 of 3 (O1) |
| After the socket is finally reset: converges, nothing lost | pass |

## Measured numbers (v0.2.0, quiet box)

`sim-scale`, 30 s per size, seed 4242. Guests reach the hub through a 25 ms one-way proxy, the first person is
direct. Mock AI merge takes 250–600 ms. Latencies are save → the edit is on another person's disk.

| | 2 × 5 | 3 × 5 | 4 × 5 |
|---|---|---|---|
| Edits (per second) | 687 (21.9) | 1,048 (33.5) | 1,439 (46.2) |
| Lost edits, distinct regions / same line | 0 / 0 | 0 / 0 | 0 / 0 |
| 3-way merges / AI merges / lost merges | 65 / 26 / 0 | 144 / 34 / 0 | 215 / 80 / 0 |
| Hub versions per edit | 0.99 | 1.00 | 0.99 |
| Latency own files p50 / p95 / max (ms) | 30 / 61 / 65 | 49 / 86 / 133 | 55 / 88 / 126 |
| Latency shared file, different regions | 57 / 89 / 108 | 59 / 96 / 146 | 66 / 98 / 217 |
| Latency same line (through the mock AI) | 431 / 1,132 / 2,359 | 534 / 1,338 / 1,701 | 1,112 / 3,249 / 4,274 |
| Hook reply, no-op hook from a separate process, p50 / p95 / max (ms) | 0.8 / 2.2 / 9 | 0.8 / 3.5 / 32 | 1.0 / 5.9 / 21 |
| Hook reply, the sessions' real hooks (timed inside the busy simulator) | 1.2 / 4.3 / 19 | 1.3 / 5.9 / 79 | 1.7 / 9.0 / 42 |
| Hub RSS start → end, heap | 58 → 101 MB, 11 MB | 60 → 117 MB, 11 MB | 56 → 117 MB, 11 MB |
| Hub CPU (of one core), max event-loop lag | 9 %, 28 ms | 12 %, 41 ms | 15 %, 44 ms |
| Each agent: CPU, max RSS | 12 %, 94 MB | 15 %, 96 MB | 18 %, 99 MB |
| Hub → each agent traffic | 146 KB/s | 207 KB/s | 266 KB/s |
| …of which state snapshots / events / file updates | 103 / 14 / 22 | 134 / 22 / 43 | 163 / 29 / 66 |

At v0 the same traffic row was 458 / 754 / 1,014 KB/s per connection (state snapshots 24–29 per second,
17–32 KB each).

Other numbers, v0.2.0:

The next three variants were run once each on the 19:58 work-in-progress copy, not on v0.2.0:

- Variant, slow AI (`SIM_AI_MERGE_MS=3000,6000`, 3 people, 20 s): 0 lost. The system was quiet 29.5 s after the
  last write. A same-line edit reached other disks after p50 9.6 s; 131 watched arrivals took more than 12 s.
  42 AI calls for 34 accepted merges (8 calls were repeats).
- Variant, `SIM_AI=off`, 3 people: 30 of 66 same-line edits lost (last writer wins, by design, 30 `merge_lost`
  events). Folders converge.
- Variant, `SIM_STRESS=3` (3 busy loops on 2 vCPUs), 4 people, 2 runs: 0 lost, 0 torn reads; hook p95 37 and 100 ms.
The rest is v0.2.0:

- Chaos: agent back in sync 0.8 s after restart. After a graceful hub restart all agents were back in 0.4–0.9 s.
  After 5 s offline the agent reconnected 2.8 s after the link returned and merged in a further 0.9 s.
  Rapid saves: final content on the peers 48 ms after the last write. 4 MB file: first sync 303 ms, two
  concurrent edits merged in 616 ms, hub event loop blocked up to 203 ms (419 ms at v0). Hook replies over all
  phases p50 1.3 / p95 5.7 / max 64 ms. Hub RSS 166 MB at the end.
- Sessions: 200 cycles, hub heap 9.6 → 10.1 MB, agent heap 7.7 → 8.2 MB (after GC). Burst of 40 prompts in 2 s:
  hook p95 3.7 ms, max 5.6 ms; sync p95 36 ms during the burst, 35 ms before. Idle session woken 402 ms after
  the message. Hook replies over the run p50 1.0 / p95 3.3 / max 11 ms (n = 2,211).
- Onboarding: `kopa start` with 2,000 files returns in 1.1–1.7 s. Two guests in the same second: CLI 0.9 s,
  folders identical after 1.2–1.6 s. Failed joins answer in about 0.5 s (6.4 s for a hub that never answers).
  Slow guest: `kopa join` returns after 11.5 s saying files are still loading; 25 files/s; a live edit crosses
  in 1.56 s each way on a quiet link. Host killed for 5–6 s: guests identical again 2.3–2.8 s after `kopa start`,
  the guest cut off mid-sync 5.4–6.2 s after, the slow guest 26 s after.

## Flaky

Only one check was flaky at v0.2.0: **hook replies p95 < 20 ms** at 4 people. It failed in 3 of 3 rounds on the
frozen copy (p95 25–66 ms) and passed in every run on a quiet box (p95 6–9 ms at 4 people, 3 runs). In the
one failing round where I measured it, the whole machine was at 166 % of 200 % CPU while the simulation's own
processes used about 95 %. I rate this as my environment, not a kopa bug. The link to CPU is real, though: see O8.

Flaky before the fixes: file ↔ directory swap (1 of 2 runs), binary divergence (1 of 2), truncated file spreading
(2 runs on a loaded CPU). One 3-person run on an intermediate working-tree state lost 8 same-line and 1 region
edit with a `merge_lost` although the AI was available. I could not reproduce it on either frozen copy and
cannot attribute it.

## Open findings at v0.2.0, ranked by user impact

### O1. A silently dead connection is never noticed by the agent (kopa bug, high)

- Reproduce: `node test/sim-netdrop.js` (any seed). 3 of 3 runs.
- Observed: the proxy stops carrying an established agent↔hub connection without closing it. After 30 s and
  after 45 s the agent still reports connected, with one upload "in flight". Two edits made meanwhile never
  cross. The session's hook reply does not say sync is down. The hub drops the agent after 39 s by its own
  ping/pong check. Once the socket is reset, both sides converge in 0.84 s and nothing is lost.
- Expected: the agent notices within a few ping intervals and reconnects.
- Hypothesis: `src/agent/conn.js`, `Conn._connect()`. It sends `{t:'ping'}` every 15 s but never checks that a
  pong or anything else came back, so `welcomed` stays true until the OS gives up on the socket. I did not
  measure how long that takes; on Linux it can be many minutes.
- Realism: this is what NAT rebinding, Wi-Fi or VPN changes and laptop sleep do. My proxy models it by going
  silent on existing connections while accepting new ones.

### O2. Session chatter is pushed to every agent and starves slow links (kopa bug, medium; high on slow links)

- Reproduce: `SIM_SEED=111 node test/sim-onboarding.js`, last row. Numbers: `SIM_PEOPLE=4 SIM_SECS=30 SIM_SEED=4242 node test/sim-scale.js`, row "hub → each agent traffic".
- Observed: with 6 sessions making 21 tool calls per second, the hub pushed 46–48 KB/s of broadcasts at a guest
  whose link carries 32 KB/s. After 5 s of this a host edit needed 5.2 s to reach the guest instead of 1.56 s,
  and the delay grows for as long as the chatter lasts. At 4 × 5 every agent receives 266 KB/s, of which only
  66 KB/s is file data. A host with 3 guests uploads about 0.8 MB/s.
- Expected: file updates are not queued behind status traffic.
- Hypothesis: `src/hub/server.js`. `scheduleState()` sends the full snapshot with every claim (15–37 KB) to every
  connection 4–6 times per second (measured), and `emit()` broadcasts every `tool` / `tool_done` event to agents too.
  Shedding starts only when `ws.bufferedAmount` exceeds `HIGH_WATER` (8 MB), which is about 4 minutes of
  backlog at 256 kbit/s.
- Caveat: my proxy has no TCP backpressure, so the hub never sees `bufferedAmount` rise. The first 8 MB behave
  the same in reality. Already much better than v0 (1,014 KB/s per agent at 4 × 5).

### O3. `kopa join` reports success when it never connected (kopa bug, medium)

- Reproduce: `SIM_SEED=111 node test/sim-onboarding.js`, row "hub disappears right after the token check".
- Observed: exit 0, last line `Pieslēgts projektam anna-proj · 0 faili · tiešsaistē: tikai tu`. The agent says
  `connected=false`.
- Expected: a clear "not connected yet" line, or a non-zero exit.
- Hypothesis: `src/agent/machine.js` `ctlJoin()` returns `ok: true` with `connected: false`; `src/agent/ctl.js`
  `join()` prints the "Pieslēgts" line without looking at `r.connected`.

### O4. Two folders of the same person on one machine do not sync with each other (kopa bug, medium-low)

- Reproduce: same script, row "two folders of the same person".
- Observed: an edit in folder 1 reaches the host but never folder 2. No warning.
- Expected: it syncs, or the second join is refused with a reason.
- Hypothesis: `src/agent/machine.js` `writeProjectConfig()` builds the machine id as `<user>-<machineSuffix>`,
  the same for every folder of that person on that computer. `src/hub/server.js` `acceptPlain()`,
  `acceptMerged()` and `doDel()` skip every connection with `a.machine === c.machine`.

### O5. One invite link used on two machines gives two people the same identity (kopa bug, medium-low)

- Reproduce: same script, row "same invite link".
- Observed: two machines online as `janis`. Labels, `say --to janis` and conflict notices cannot tell them
  apart. File sync itself works.
- Expected: the second one gets a distinct name or a warning.
- Hypothesis: `ctlJoin()` takes the name from `?invite=`; `onConnection()` in `server.js` accepts any `user`.

### O6. A Claude killed mid-turn stays "working" for 10 minutes and listed for 30 (design limit, low)

- Reproduce: `SIM_ONLY=crash node test/sim-sessions.js` (INFO rows).
- Observed: the dead session still counts as active, and a new prompt on the same topic from someone else is
  stopped by a conflict with it. Also, a hook arriving after `SessionEnd` re-creates the session.
- Hypothesis: `src/agent/hooks.js` `sweepStale()` (`STALE_IDLE_MS`, `STALE_END_MS`). The late-hook case may not
  occur with the real Claude Code; I could not check its hook ordering.

### O7. A directory rename is delete + add (design limit, low)

- Reproduce: `SIM_ONLY=rename node test/sim-chaos.js`.
- Observed: the renamed directory is complete everywhere, no edit is lost, but the 10 files edited
  concurrently re-appear under the old name with the edit, and the renamed copies lack it.

### O8. Hook replies share one event loop with synchronous file I/O (risk, low on a quiet machine)

- Observed: hook p95 goes from 6–9 ms to 25–100 ms at 4 × 5 when the CPU is contended, and a 4 MB file blocks
  the hub loop for about 200 ms. The agent's sync path is synchronous (`sync.js` `_readLocal`, `_atomicWrite`,
  `walk`). I did not isolate which call stalls.

## Found at v0 and passing at v0.2.0

All were reproduced with the same scripts against the v0 copy (seed 111 unless noted). The causes are my
reading of the v0 code, not something I changed and re-tested.

- **F1. A saved edit disappeared from its author's own disk** for 27 ms (median) up to 3.4 s, 139 of 279 watched
  edits at 4 × 5. The agent wrote a teammate's version over a local edit whose upload was unanswered
  (`sync.js` `_onUpdate`, old "clean while in flight" rule). Side effect: the author's next edit conflicted with
  their own previous one and needed the AI (1–5 per run).
- **F2. Hub kill -9 reverted acked edits everywhere.** 5 edits were on all 3 disks 17 ms after saving, the hub was
  killed, and after restart they were on 0 of 3 disks. Hub persistence was debounced 500 ms and agents fetched
  the hub's older version.
- **F3. Half-written files were published.** A file saved in two chunks 120 ms apart reached both other disks
  truncated. On a loaded CPU, sessions read shared files as 16–30 bytes (184 such reads in one run) and edits in those
  files were lost: 35 tokens (seed 1, box loaded by other work) and 3 tokens (seed 13, `SIM_STRESS=3`). That is
  consistent with a truncated version spreading; I did not prove the exact path. The agent also rewrote files
  in place, so readers saw 0-byte files.
- **F4. Crossed conflicting saves without AI left one machine permanently different**, 5 of 5 files, and the
  same for a binary file. The winner's agent had already replaced its file with the loser's version, then
  recorded the winner's hash as synced.
- **F5. Agent kill -9 mid-write**: one file stayed different and one edit was lost (1 run; cause not analysed).
- **F6. A rule added to `.kopaignore` did not apply until restart**; new `private/` and `*.pem` files reached
  the hub and both other machines.
- **F7. A file that outgrew the 5 MB limit was silently replaced** by a teammate's older, smaller version.
- **F8. CRLF**: an AI merge turned a CRLF file into LF, and a CRLF re-save on one side made the whole file
  conflict. Assumes a model answers with LF only, which is what my mock does.
- **F9. An offline edit merged against no base** once the file had moved more than 30 versions: 35 of 36 edits
  lost when the AI was unavailable. Still failed on the 19:58 work-in-progress copy after hub restarts, because
  history entries loaded from disk had no timestamp.
- **F10. File replaced by a directory of the same name**: the new directory's content was never uploaded
  (1 of 2 runs).
- **F11. Conflicts**: the older session was stopped later for continuing its own task; a conflict not yet shown
  was dropped by the next prompt; switching to `off` did not withdraw a pending conflict.
- **F12. A message to a user whose agent was offline for a moment was dropped.**

## Where the simulation is unrealistic

- All machines, the hub and the simulator share 2 vCPUs. Latency and hook numbers are upper bounds; on a shared
  box they are noise.
- Sessions edit far faster than Claude does (about 2 edits per second per session), and the "collider" makes
  every person edit the same shared file in the same instant every 250–700 ms.
- The mock AI always merges perfectly (union of both sides) and answers in 250–600 ms. It says nothing about
  the quality of a real merge. Real latency is closer to the slow-AI variant.
- The proxy models latency, bandwidth, cuts and silent drops, but not TCP backpressure or packet loss.
- A passive extra agent named `probe` is connected to every hub to observe versions. It shows up as online.
- Hooks are plain HTTP posts with hand-made payloads, not Claude Code. Ordering and timing of real hooks may
  differ (matters for O6).

## Not tested

- The real Claude Code, the real API, and `cli` AI mode (`claude -p`). `claude` is on PATH on this box, so every
  hub was started with `KOPA_AI=api` + mock or `KOPA_AI=off`. The queue behaviour of `cli` mode is untested.
- Windows and macOS: case-insensitive folders, locked files, their file watchers, reserved names.
- A real Cloudflare tunnel, including the link change after a host restart.
- Truly separate machines, and clock differences between them.
- More than 4 people, more than 5 sessions each, more than 2,000 files, runs longer than 90 s (no soak test for
  hub memory; the hub now keeps up to 400 versions per file for 10 minutes).
- How long the OS takes to reset a silently dead socket (O1).
- Symlinks, file modes, empty directories, Unicode-normalised names, very long paths.
- MCP / Cowork bridge, the dashboard, `kopa update`, `doctor`, `key`, rate limits, token handling.
- Git operations inside the project folder other than one directory rename.
