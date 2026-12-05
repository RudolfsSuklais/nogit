---
description: Checks whether nogit works (background process, hub connection, public link, AI) and says what to fix. Use when sync, the invite link or conflict warnings do not seem to work.
allowed-tools: Bash(node *)
---

Run with the Bash tool from the current project folder:

```
node "${CLAUDE_PLUGIN_ROOT}/dist/kopa.cjs" doctor
```

Show the output in one code block. If it lists problems, tell the user the single most important next step in one sentence, in the user's language.
