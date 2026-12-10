---
description: Resume mirroring this session into its Linear thread after a pause.
disable-model-invocation: true
---

Run this command:

```
node "${CLAUDE_PLUGIN_ROOT}/scripts/update-link.mjs" --action resume --data-dir "${CLAUDE_PLUGIN_DATA}" --session "${CLAUDE_SESSION_ID}"
```

If the last line of the output is `watcher: not attached`, start the watcher with the Monitor tool, running:

```
node "${CLAUDE_PLUGIN_ROOT}/scripts/watch-thread.mjs" --data-dir "${CLAUDE_PLUGIN_DATA}" --session "${CLAUDE_SESSION_ID}"
```

If there is no Monitor tool, tell the developer that replies from Linear will not arrive in this session.

Relay the output to the developer in one sentence.
