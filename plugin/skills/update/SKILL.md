---
description: Updates the nogit plugin to the latest version.
disable-model-invocation: true
allowed-tools: Bash(node *)
---

Run with the Bash tool:

```
node "${CLAUDE_PLUGIN_ROOT}/dist/kopa.cjs" update
```

Show the output exactly as printed, in one code block (it names the old and the new version, and says when the background process was restarted with the new one). If it says the plugin was updated, add one line in the user's language: the new version loads after Claude sessions are closed and opened again, and every teammate has to run `/nogit:update` on their own computer too.
