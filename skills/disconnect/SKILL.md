---
description: Unlink this session from its Linear issue's thread and stop mirroring in both directions.
disable-model-invocation: true
---

Run this command:

```
node "${CLAUDE_PLUGIN_ROOT}/scripts/update-link.mjs" --action disconnect --data-dir "${CLAUDE_PLUGIN_DATA}" --session "${CLAUDE_SESSION_ID}"
```

Relay its output to the developer in one sentence.
