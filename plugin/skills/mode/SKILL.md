---
description: Sets what happens when two sessions want the same thing (the team lead decides, ask a person, newest wins, or off) for the whole shared nogit project.
disable-model-invocation: true
argument-hint: "auto | ask | latest | off"
allowed-tools: Bash(node *)
---

Requested mode: $ARGUMENTS

Map the request to one of: `auto` (the AI team lead decides), `ask` (ask a person), `latest` (the newest instruction wins), `off` (do nothing). With no argument, run the command without a mode to show the current one.

```
node "${CLAUDE_PLUGIN_ROOT}/dist/kopa.cjs" conflicts <mode>
```

Show the output in one line.
