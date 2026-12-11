---
description: Sign in to Linear again in the browser, or sign the Claude Multiplayer app in so Claude's comments show as the app.
argument-hint: [app]
disable-model-invocation: true
---

There are two sign-ins:

- The plain sign-in, as the developer. Their prompts are posted with it, and so is everything else until the app sign-in is done. Run it again to switch workspace or after the sign-in has expired.
- The app sign-in, which makes Claude's comments show as Claude Multiplayer instead of as the developer. Only a workspace admin can approve it, and the plain sign-in has to come first.

The argument given with this command is: `$0`

Run this command with a 5-minute timeout, because it opens the browser and waits for someone to pick a workspace and click Authorize. If that argument is the word `app`, add `--app` to the end of the command; leave it off for anything else.

```
node "${CLAUDE_PLUGIN_ROOT}/scripts/sign-in.mjs" --data-dir "${CLAUDE_PLUGIN_DATA}"
```

Relay its last output line to the developer in one sentence.
