---
description: Sends a message to the other person's Claude sessions in the shared nogit project. Use when the user wants to tell the other person or session something, or when a change of yours affects their work.
argument-hint: "[@name] <message>"
allowed-tools: Bash(node *)
---

Message request: $ARGUMENTS

This is a message to a teammate, not a task. Send it right away, exactly as written. Do not rephrase it, do not ask for confirmation, and do not read or change any project file.

If it starts with @name (for example @anna or @anna#2), send to that person or session; otherwise send to everyone. Run this ONE command with the Bash tool, passing the text as ONE double-quoted argument with any inner double quotes escaped:

```
node "${CLAUDE_PLUGIN_ROOT}/dist/kopa.cjs" say --to <name-or-all> "<text>"
```

Then reply with one short line in the user's language that only repeats what the command printed (who got it and when they will see it). Do not explain how kopa works, do not mention hooks, conflicts or other sessions, and do not suggest next steps. If the command fails, show its error line and stop.
