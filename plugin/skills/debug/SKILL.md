---
description: Shows nogit's decision trace (who asked what, how long the analysis took, who was asked and why not). Use when a conflict question did not appear, appeared for the wrong person, or two sessions overwrote each other.
allowed-tools: Bash(node *)
---

Run with the Bash tool from the current project folder:

```
node "${CLAUDE_PLUGIN_ROOT}/dist/kopa.cjs" trace --n 150
```

Show the output in one code block, unchanged. Then say in two or three plain sentences, in the user's language, what happened around the moment the user is asking about: who prompted first, how long the verdict took, and whether someone was asked, stopped or skipped (and the reason the trace gives). If the first lines show a version warning, say that first: it usually explains everything.
