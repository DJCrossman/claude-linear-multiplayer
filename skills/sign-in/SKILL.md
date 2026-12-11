---
description: Sign in to Linear again in the browser, or sign the Claude Multiplayer app in again.
argument-hint: [app]
disable-model-invocation: true
---

Both sign-ins are required, and connect runs whichever is missing:

- The plain sign-in, as the developer. Their prompts are posted with it. Run it again to switch workspace or after it has expired.
- The app sign-in. Claude's comments are posted with it, as Claude Multiplayer. A workspace admin approves it, and the plain sign-in has to come first.

The argument given with this command is: `$0`

Run this command with a 5-minute timeout, because it opens the browser and waits for someone to pick a workspace and click Authorize. If that argument is the word `app`, add `--app` to the end of the command; leave it off for anything else.

```
node "${CLAUDE_PLUGIN_ROOT}/scripts/sign-in.mjs" --data-dir "${CLAUDE_PLUGIN_DATA}"
```

Relay its last output line to the developer in one sentence.
