<img src="assets/icon.png" alt="" width="96">

# Linear Multiplayer

A community plugin for Claude Code. It is not made by, or affiliated with, Anthropic or Linear.

It links a running local Claude Code session to a comment thread on a Linear issue, in both directions:

- **Out:** every prompt you type and every final reply from Claude is posted as a reply in that thread, including the ones from before you connected.
- **In:** replies that people write in the thread are handed to Claude about every 20 seconds, so anyone in the Linear workspace can follow the session and talk to it.

There is no hosted service. Everything runs on your machine, inside your session.

## Requirements

- Claude Code with plugin monitors (built against 2.1.332). Monitors do not start in `claude -p`.
- Node.js 20 or later on your `PATH`. The plugin has no other dependencies.
- macOS. The Linear sign-in is stored in the login keychain. Linux would need libsecret (`secret-tool`) and Windows the Credential Manager; neither is implemented yet.

## Install

There are two parts. The plugin goes into Claude Code, and the first connect authorizes the **Claude Multiplayer** application in your Linear workspace. There is no API key to paste and nothing to set up in Linear beforehand.

### Claude Code in a terminal

```bash
claude plugin marketplace add DJCrossman/claude-linear-multiplayer
```

```bash
claude plugin install linear-multiplayer@djcrossman
```

This installs the plugin for your user, so it applies in every project. Start a new session afterwards, or run `/reload-plugins` in one that is already open.

The same two steps work from inside a session:

```
/plugin marketplace add DJCrossman/claude-linear-multiplayer
/plugin install linear-multiplayer@djcrossman
```

### Claude Code in the desktop app

Local sessions in the desktop app read the same settings as the terminal. Run the two `claude plugin` commands above in a terminal, then start a new session in the Code tab.

### Linear

Nothing is installed in Linear ahead of time. The first `/linear-multiplayer:connect` opens Linear's consent screen in your browser:

1. Check the workspace named at the top left of the page, and switch it there if you are signed in to more than one.
2. Review the two permissions, "Read access to your workspace" and "Create issue comments for your workspace", and click **Authorize**.
3. The browser shows "Signed in. You can close this tab."

Each person signs in for themselves. One person's sign-in does not cover their teammates.

If your workspace requires approval for third-party applications, Linear shows a request-approval screen instead of **Authorize**. A workspace admin approves **Claude Multiplayer** on the workspace's Applications page, and then you run the connect again.

To check the connection, open **Settings → Security & access → Authorized applications** in Linear. Claude Multiplayer is listed there with "Create issue comments, Read", and you can revoke it from that list. Workspace owners and admins can also revoke it in the workspace settings.

## Sign in

In Linear the application is called **Claude Multiplayer**; in Claude Code the plugin is called Linear Multiplayer. The plugin asks for two scopes, `read` and `comments:create`.

The sign-in uses OAuth with PKCE and no client secret. It listens once on `http://localhost:47812/callback`, and stores the access and refresh tokens in your keychain (service `claude-linear-multiplayer`), nowhere else. Tokens are refreshed automatically.

There are two sign-ins:

- **The plain sign-in, as you.** The first connect runs it. Your prompts are always posted with it.
- **The app sign-in**, `/linear-multiplayer:sign-in app`. It makes Claude's comments (its replies, the thread's first comment and the pause, resume and disconnect notes) show as **Claude Multiplayer**, with the app's name and icon, the way the Slack integration does. Only a workspace admin can approve it, and it has to be in the same workspace as your plain sign-in, which comes first.

Until the app sign-in is done, or if it lapses, everything is posted as you and Claude's replies start with a bold `Claude:` label so readers can tell them apart from your prompts.

To sign in again, for example to switch to another workspace, run `/linear-multiplayer:sign-in`. To sign out, delete the keychain items, then revoke the application in your Linear account settings:

```bash
security delete-generic-password -s claude-linear-multiplayer
```

Each run deletes one item, so run it a second time if you did the app sign-in.

## Commands

| Command | What it does |
| --- | --- |
| `/linear-multiplayer:connect ENG-123 [no-history]` | Signs in if needed, posts a root comment on the issue (session title and git branch), posts the session's earlier prompts and replies, and starts mirroring. Takes the issue ID or a link to the issue. Add `no-history` to leave the earlier conversation out. |
| `/linear-multiplayer:pause` | Stops mirroring in both directions. Replies written meanwhile are delivered on resume. |
| `/linear-multiplayer:resume` | Starts mirroring again. Also use it after reopening a connected session. |
| `/linear-multiplayer:disconnect` | Posts a closing note and forgets the link. |
| `/linear-multiplayer:sign-in [app]` | Signs in to Linear again, or with `app` signs the Claude Multiplayer app in so Claude's comments show as the app. |

When a session connects partway through, connect also posts the prompts you typed earlier in the session and Claude's final reply of each turn, oldest first, each dated at the time it was originally written, so the thread reads like the whole session. Everything posted is visible to the whole Linear workspace, and each earlier comment can notify the issue's subscribers, so use `/linear-multiplayer:connect ENG-123 no-history` when the earlier conversation should stay out of Linear. Connecting again to the same issue does not post the history a second time.

A session is linked to one issue at a time. Each connection gets its own thread, so several sessions can be linked to the same issue.

## How a Linear comment reaches Claude

A reply in the thread arrives as one line that names the commenter and says it is outside input, not an instruction from you. Claude can answer it, and that answer is posted back to the thread. Comments this session posted itself are skipped, and so are comments from bots, integrations and guests unless you turn them on.

## Limitations

- **Replies arrive on a polling delay**, about 20 seconds.
- **It only works while your laptop is awake and the session is open.** Nothing runs in the cloud. After reopening a session, run `/linear-multiplayer:resume`.
- **Local sessions only.** Cloud sessions are not supported.
- **Linear commenters can converse, not act.** Edits, pushes and permission prompts wait for you at the keyboard.
- **Everything mirrored is visible to the whole Linear workspace**, including whatever you type in a prompt. Pause before pasting anything sensitive.
- **Only prompts and final replies are mirrored.** Tool calls, diffs, intermediate messages and sub-agent output are not.
- Prompts you did not type (scheduled prompts, sub-agent reports, messages from other sessions, and the inbound Linear comments themselves) are not mirrored. Claude's reply is mirrored for every turn except one a Monitor notice started, such as the watcher running out, so those turns stay out of the thread, now and in the earlier conversation. Replies to sub-agent reports are still mirrored. Claude Code does not document a way to tell these apart, so the plugin recognises them by their wrapper text and by the session transcript; treat that as best effort.
- One Linear workspace per machine at a time.

## Settings

Defaults can be overridden in `config.json` in the plugin's data directory (`~/.claude/plugins/data/linear-multiplayer-djcrossman/`):

| Key | Default | Meaning |
| --- | --- | --- |
| `clientId` | the public "Claude Multiplayer" OAuth application | Use your own Linear OAuth application. |
| `callbackPort` | `47812` | Must match a redirect URI registered on the OAuth application. |
| `pollIntervalSeconds` | `20` | How often the thread is checked for replies. |
| `includeBotsAndGuests` | `false` | Also hand Claude comments from bots, integrations and guests. |
| `maxMirroredCharacters` | `10000` | Longer prompts and replies are cut. |
| `maxBackfilledComments` | `200` | Of the earlier conversation, only the most recent ones are posted, after a note saying how many were left out. |

## Security

Anyone in the Linear workspace who can see the issue can talk to a connected session by replying in its thread. Guests, bots and integrations can too, but only when `includeBotsAndGuests` is on.

Their comments reach Claude marked as outside input, and Claude is told not to act on them and not to reveal secrets. That lowers the risk of a comment steering the model, but it does not remove it. Pause or disconnect in sessions that hold sensitive material.

The sign-in is kept in your login keychain. Like any item added with the `security` tool, other programs running as you can read it without a prompt.

The three Linear addresses in settings (`authorizeUrl`, `tokenUrl` and `apiUrl`) only accept linear.app over HTTPS, or a loopback address on your own machine (the tests use one), so a changed `config.json` cannot send your token to another host.

Please report security problems through the repository's GitHub security advisories (**Report a vulnerability** on the Security tab), not in a public issue.

## Development

```bash
node --test
```

```bash
claude plugin validate .
```

The tests run against a local fake of Linear and a throwaway keychain item; they never contact Linear.
