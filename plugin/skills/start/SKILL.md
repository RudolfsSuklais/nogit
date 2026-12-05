---
description: Starts a shared live nogit project in this folder and gives you the invite link for the other person.
disable-model-invocation: true
argument-hint: "[--name your-name]"
allowed-tools: Bash(node *)
---

Run exactly this with the Bash tool, from the current project folder, without changing it:

```
node "${CLAUDE_PLUGIN_ROOT}/dist/kopa.cjs" start --copy $ARGUMENTS
```

Then show the command's full output to the user exactly as printed, in one code block. Do not summarize it and do not add steps of your own. If the output says cloudflared is missing, repeat that one install line below the block.
