# nogit

A free Claude Code plugin for building one project together, live.

![The nogit live panel: sessions, change sets with undo, and the team lead's decisions](docs/panel.png)

Everyone runs Claude Code on the same project at the same time. Every edit lands on
everyone's machine in under a second. No branches, no pulls, no merge conflicts.

- **Instant file sync** between everyone's computers (over a local link, or a Cloudflare tunnel when you share across networks).
- **Automatic merges** when two people touch the same file, with a textual three-way merge.
- **Change sets with undo**: every prompt's edits are one set you can undo on its own.
- **A heads-up** when two sessions are about to do the same thing.
- **A build check** that warns the moment the app stops building.
- **`/nogit:ship`** captures the project in git when you are done.

It is a plugin for [Claude Code](https://claude.com/claude-code), and it is free.

## Install

In Claude Code:

```
/plugin marketplace add RudolfsSuklais/nogit
/plugin install nogit@nogit-tools
```

From the command line:

```
claude plugin marketplace add RudolfsSuklais/nogit
claude plugin install nogit@nogit-tools --scope local
```

New to all this? There is a step-by-step guide at https://nogit.wtf/start.

## How it works

One person runs `/nogit:start` and sends the link it prints. Everyone else makes an empty
folder and runs `/nogit:join <link>`. From then on the project stays in sync on every machine
while you work. You do not need to learn commands: tell Claude "what changed?" or "undo what
the other person just did" and it uses nogit for you. The full command set is `/nogit:start`,
`/nogit:join`, `/nogit:status`, `/nogit:log`, `/nogit:undo`, `/nogit:say`, `/nogit:ship`,
`/nogit:leave`, and `/nogit:doctor`.

## Build from source

Node 18 or newer, CommonJS, a handful of dependencies.

```
npm install      # install dependencies
npm test         # run the test suite
npm run build    # bundle the plugin into plugin/dist/kopa.cjs
```

`npm run build` is reproducible: it rebuilds the committed `plugin/dist/kopa.cjs` from the
source in `src/` and `bin/`. The plugin is defined in `plugin/` (its manifest, hooks, and
skills); the hub, the per-machine daemon, and the CLI live in `src/`.

## Contributing

Issues and pull requests are welcome at https://github.com/RudolfsSuklais/nogit.
Keep changes small, run `npm test` before you open a PR, and run `npm run build` so the
committed bundle matches your source.

## Privacy

nogit sends a few anonymous usage events (install, start, join, an "active today" ping, undo,
a failed build check, ship) so we can see whether it helps. It never sends your code, file
names, prompts, names, emails or tokens, and the server never stores your IP. Turn it off with
`/nogit:telemetry off`, `NOGIT_TELEMETRY=0` or `DO_NOT_TRACK=1`. Full details:
https://nogit.wtf/privacy.

## License

MIT. See [LICENSE](LICENSE). Copyright (c) 2026 Rudolfs Suklais.
