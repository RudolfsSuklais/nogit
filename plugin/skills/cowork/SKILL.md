---
description: Connects Cowork in the Claude desktop app to the shared nogit project on this computer.
disable-model-invocation: true
allowed-tools: Bash(node *)
---

Run with the Bash tool from the current project folder:

```
node "${CLAUDE_PLUGIN_ROOT}/dist/kopa.cjs" mcp-install
```

Show the output exactly as printed, in one code block.
