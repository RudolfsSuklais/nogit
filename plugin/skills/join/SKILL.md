---
description: Joins this folder to a shared nogit project with an invite link someone gave you.
disable-model-invocation: true
argument-hint: "<link>"
allowed-tools: Bash(node *)
---

The user's invite link is: $ARGUMENTS

If no link was given, ask for it and stop.

Run this with the Bash tool from the current folder, with the link as ONE double-quoted argument:

```
node "${CLAUDE_PLUGIN_ROOT}/dist/kopa.cjs" join "<link>"
```

Show the output exactly as printed, in one code block. Then add nothing else unless something failed; answer in the user's language. After a successful join the project files are already in this folder and stay in sync by themselves, so do not copy or download anything.
