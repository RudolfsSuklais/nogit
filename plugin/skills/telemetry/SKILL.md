---
description: Turns the anonymous usage events nogit sends on or off, or shows the current setting. Sends only a random id, the event type, the version and a time; never code, files, prompts or names.
disable-model-invocation: true
argument-hint: "on | off"
allowed-tools: Bash(node *)
---

Requested setting: $ARGUMENTS

Map the request to `on` or `off`. With no argument, run the command without one to show the current setting.

```
node "${CLAUDE_PLUGIN_ROOT}/dist/kopa.cjs" telemetry <on|off>
```

Show the output exactly as printed, in one short block, in the user's language.
