---
description: Undoes one nogit change set (everything one session changed during one prompt). Use it on your own, without waiting for a slash command, whenever the user asks to undo, revert or bring back how it was (e.g. "undo that", "undo my last change", "undo what Anna just did", "atcel to", "atgriez kā bija", "atcel ko Erlens tikko izdarīja"). Prefer this over editing files back by hand, because it removes only that set's edits and keeps everyone else's.
argument-hint: "[change set number]"
allowed-tools: Bash(node *)
---

A change set is everything one session changed during one prompt. Numbers come from `/nogit:log`.

1. If the user gave a number, undo that set. If they gave none and clearly mean their own last change, run without a number (it takes their own newest set). If it is unclear which set they mean, run `node "${CLAUDE_PLUGIN_ROOT}/dist/kopa.cjs" log --n 10` first, show it, and ask which number.
2. Run with the Bash tool from the current project folder (leave the number out for "my last one"):

```
node "${CLAUDE_PLUGIN_ROOT}/dist/kopa.cjs" undo $ARGUMENTS
```

3. Show the output unchanged. Do not edit any file yourself to "finish" the undo: files that the output lists as "kept as is" (or "palika kā ir") were changed by someone else afterwards and are left alone on purpose. Say that in one sentence, in the user's language, if there are any.

The undo is done by the hub and reaches every machine by itself. Re-read a file before you edit it again.
