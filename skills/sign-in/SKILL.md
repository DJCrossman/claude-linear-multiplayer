---
description: Sign in to Linear again in the browser, for example to switch workspace or after the sign-in has expired.
disable-model-invocation: true
---

Run this command with a 5-minute timeout, because it opens the browser and waits for the developer to pick a workspace and click Authorize:

```
node "${CLAUDE_PLUGIN_ROOT}/scripts/sign-in.mjs" --data-dir "${CLAUDE_PLUGIN_DATA}"
```

Relay its last output line to the developer in one sentence.
