# nogit

Several Claude Code sessions, yours or your teammates', working on the same project folder at the same time. No branches, no pulls, no merge conflicts.

![The nogit live panel: sessions, change sets with undo, and the team lead's decisions](docs/panel.png)

**What happens when two sessions want the same thing?** Say you ask one session to make the buy button black, and a second later your teammate's session is asked to make it violet. Without nogit you get a half-black, half-violet button and two confused agents. With nogit the team lead agent decides before anyone writes: it checks your project goals in `NOGIT.md` ("buttons use the brand violet"), keeps the violet, stops the other session before it touches the file, and tells both why.

- **Live sync.** Every save reaches the other folders in under a second. Edits in different parts of one file merge by themselves; a real clash on the same line is merged by AI.
- **Team lead agent.** Decides overlapping instructions by your goals, lets compatible changes both go ahead, otherwise the newest instruction wins. It only asks a person about destructive changes. You can switch to "always ask" or "newest wins".
- **Change sets and undo.** Everything one session changed during one prompt is one unit with its author and prompt. "Undo what my teammate just did" takes out exactly those edits and keeps everyone else's.
- **Git, if you want it.** Each change set can become one commit on a side branch (`kopa/live`), authored by the person and titled with the prompt. Your working tree, index and branch are never touched.
- **Live panel** in the browser: who is doing what, the change set timeline with an undo button, the lead's decisions.
- **Works alone too.** One person with three or four parallel sessions gets the same lead, undo and panel. No second computer needed.
- **Updates itself.** No update commands after the first install.

It is days old. Expect rough edges, and please tell us what breaks.

## Install (2 minutes)

You need [Claude Code](https://docs.claude.com/en/docs/claude-code) and Node 18+. Everyone uses their own Claude account.

In your project folder, in a terminal:

```
claude plugin marketplace add RudolfsSuklais/nogit
claude plugin install nogit@nogit-tools --scope local
```

Open `claude` in that folder and type:

```
/nogit:start
```

That's it for one person: open more `claude` sessions in the same folder and they work together.

**With a teammate on another computer:** `/nogit:start` prints a link. Send it to them; they install the plugin the same way in an empty folder and type `/nogit:join <link>`. For the link to work outside your network, install `cloudflared` first (Mac: `brew install cloudflared`, Windows: `winget install --id Cloudflare.cloudflared`). The host's computer must stay on; a hosted version is coming.

## Everyday use

You don't need commands. Talk to Claude as usual; "what changed?" or "undo what Janis just did" work in plain words. The commands are there if you want them:

| Command | What it does |
|---|---|
| `/nogit:start` | share this folder and get a link |
| `/nogit:join <link>` | join someone's project |
| `/nogit:status` | who is online and what each session is doing |
| `/nogit:log` | change sets: who changed what, with which prompt |
| `/nogit:undo [number]` | take one change set back out (no number: your last one) |
| `/nogit:say @name text` | message the other person's sessions |
| `/nogit:mode auto\|ask\|latest\|off` | how overlaps are handled (default `auto`: the team lead decides) |
| `/nogit:debug` | the lead's decision log, when something looks wrong |

## Project goals

Put a `NOGIT.md` in the project root. Plain sentences are enough:

```
- Buttons use the brand violet (#635BFF).
- Anna owns checkout, Janis owns the product pages.
- Mobile first: every change must work at 390 px.
```

The lead reads it when two instructions clash.

## Limits, honestly

- Claude Code only for now. Codex and Cursor are planned.
- The hub runs on the host's computer, so that computer must be on.
- Big repositories: live sync is tested on small and medium projects. Keep `node_modules`, build output and secrets out (they are ignored by default, add more in `.kopaignore`). `.env` files never sync.

## Privacy

nogit sends a few anonymous usage events (install, start, join, an "active today" ping, undo, a failed build check, ship) so we can see whether it helps. Each event is a random install id, a one-way hash of the project id, the event type, the version and a timestamp. It never sends your code, file names or contents, prompts, names, emails, links or tokens, and the server never stores your IP. Turn it off with `/nogit:telemetry off`, `NOGIT_TELEMETRY=0` or `DO_NOT_TRACK=1`. Full details: https://nogit.wtf/privacy. Your code only travels between your own computers (through a Cloudflare tunnel when you share a link). The AI coordinator runs on the host's own Claude account.

## Changelog

### 0.6.0
- Renamed to **nogit**: commands are now `/nogit:start`, `/nogit:join`, `/nogit:ship`, and so on. Install as `nogit@nogit-tools`. The `nogit` CLI keeps `kopa` as an alias.
- New `/nogit:ship`: runs the build check, then captures the project in git (init if needed) with one commit, so the work can leave nogit for GitHub or a deploy. It never commits `.kopa` config or `.env` secrets.
- Anonymous, opt-out usage events (see Privacy above) with a first-run notice.
- A build-check safety net and shared "team decision" notes between sessions.

## Feedback

Open an issue on GitHub. We read every one.
