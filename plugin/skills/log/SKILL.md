---
description: Shows nogit's change sets, i.e. which session changed which files with which prompt. Use it on your own, without waiting for a slash command, whenever the user asks what changed, who changed something or what a teammate did (e.g. "what changed?", "what did Anna do?", "kas mainījās?", "ko Erlens izdarīja?", "kurš salauza pogu?"), or before an undo to find the right number.
allowed-tools: Bash(node *)
---

Run with the Bash tool from the current project folder:

```
node "${CLAUDE_PLUGIN_ROOT}/dist/kopa.cjs" log --n 20
```

Show the output in one code block, unchanged. Add nothing unless the user asked a question about it.
