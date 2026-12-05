---
description: Stops nogit on this computer (sync, hub and tunnel).
disable-model-invocation: true
allowed-tools: Bash(node *)
---

Run with the Bash tool:

```
node "${CLAUDE_PLUGIN_ROOT}/dist/kopa.cjs" stop
```

Show the output. Remind the user in one line, in the user's language, that `/nogit:start` (or opening a new Claude session in the project) starts it again.
