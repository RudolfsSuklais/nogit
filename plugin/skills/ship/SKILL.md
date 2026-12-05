---
description: Finishes a nogit project — runs the build check one last time, then captures the current state in git (init if needed) with one commit, so the work can leave nogit and go to GitHub or a deploy. Use it on your own, without waiting for a slash command, whenever the user says they are done and want to ship, finish, finalize, or save the project to git (e.g. "ship it", "we're done, ship", "nogit ship", "nosūti", "pabeidz", "iefiksē git"). It refuses to ship a broken app unless the user says to force it, and never commits the .kopa config or .env secrets.
argument-hint: "[-m \"message\"] [--force]"
allowed-tools: Bash(node *)
---

`ship` is the exit from nogit. It checks the app still builds, then makes one git commit of the whole project.

1. Run it with the Bash tool from the current project folder. Pass `-m "..."` through if the user gave a commit message:

```
node "${CLAUDE_PLUGIN_ROOT}/dist/kopa.cjs" ship $ARGUMENTS
```

2. Show the output unchanged, in the user's language.

3. If it reports the app is broken, do NOT add `--force` yourself. Tell the user what broke and ask whether to fix it first (offer `/nogit:undo`) or ship anyway. Only re-run with `--force` if the user explicitly says to ship the broken state.

4. The commit captures the project as it is on this machine. If the output shows next steps for pushing to GitHub, pass them on; do not run `git push` or add a remote yourself unless the user asks.
