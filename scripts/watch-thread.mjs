import { setTimeout as delay } from "node:timers/promises";
import { parseArgs } from "node:util";
import { INBOUND_MARKER, loadConfig } from "../lib/config.mjs";
import { findThreadRepliesSince } from "../lib/linear-client.mjs";
import { getAccessToken, SignInRequiredError } from "../lib/linear-auth.mjs";
import { buildOutsideInputNotice } from "../lib/outside-input.mjs";
import {
  claimWatcher,
  findLinkBySessionId,
  loadCursor,
  loadPostedCommentIds,
  saveCursor,
} from "../lib/session-link.mjs";

const { values } = parseArgs({ options: { "data-dir": { type: "string" }, session: { type: "string" } } });
const dataDir = values["data-dir"] || process.env.CLAUDE_PLUGIN_DATA;
const sessionId = values.session || process.env.CLAUDE_CODE_SESSION_ID;
process.stdout.on("error", () => process.exit(0));

if (!dataDir) {
  console.error("multiplayer watcher: no plugin data directory; pass --data-dir or set CLAUDE_PLUGIN_DATA.");
} else if (!sessionId) {
  console.error("multiplayer watcher: no session id; pass --session or set CLAUDE_CODE_SESSION_ID.");
} else {
  await watchThread({ dataDir, sessionId });
}

/** Polls the session's linked comment thread until this process is stopped or orphaned, printing each new reply as one line for Claude. */
async function watchThread({ dataDir, sessionId }) {
  const parentPid = process.ppid;
  const state = { isSignInNoticeShown: false };
  while (process.ppid === parentPid) {
    await delay((await pollLinkedThread({ dataDir, sessionId, state })) * 1000);
  }
}

/** Runs one poll of the linked thread when this session is connected and this process holds the watcher claim; returns the seconds to wait before the next. */
async function pollLinkedThread({ dataDir, sessionId, state }) {
  let link;
  try {
    link = await findLinkBySessionId({ dataDir, sessionId });
    if (link?.status !== "connected" || !(await claimWatcher({ dataDir, sessionId, pid: process.pid }))) {
      return 1;
    }
  } catch (error) {
    console.error(`multiplayer watcher: reading the session link failed: ${error.message.replace(/\s+/g, " ").slice(0, 300)}`);
    return 1;
  }
  let config;
  try {
    config = await loadConfig({ dataDir });
  } catch (error) {
    console.error(`multiplayer watcher: reading config.json failed: ${error.message.replace(/\s+/g, " ").slice(0, 300)}`);
    return 1;
  }
  try {
    await deliverNewReplies({ dataDir, sessionId, link, config });
    state.isSignInNoticeShown = false;
  } catch (error) {
    if (!(error instanceof SignInRequiredError)) {
      console.error(
        `multiplayer watcher: checking ${link.issue.identifier} for replies failed: ${error.message.replace(/\s+/g, " ").slice(0, 300)}`,
      );
      return config.pollIntervalSeconds;
    }
    if (!state.isSignInNoticeShown) {
      process.stdout.write(
        `${INBOUND_MARKER} Linear sign-in is needed again before replies on ${link.issue.identifier} can arrive. Ask the developer to run /linear-multiplayer:sign-in.\n`,
      );
    }
    state.isSignInNoticeShown = true;
  }
  return config.pollIntervalSeconds;
}

/** Fetches the thread's replies since the cursor and prints the ones Claude should see, then advances the cursor past the whole batch. */
async function deliverNewReplies({ dataDir, sessionId, link, config }) {
  const accessToken = await getAccessToken({ config, dataDir, actor: "user" });
  const replies = await findThreadRepliesSince({
    config,
    accessToken,
    rootCommentId: link.rootCommentId,
    since: (await loadCursor({ dataDir, sessionId })) ?? link.connectedAt,
  });
  const current = await findLinkBySessionId({ dataDir, sessionId });
  if (replies.length === 0 || current?.status !== "connected" || current.rootCommentId !== link.rootCommentId) {
    return;
  }
  const posted = await loadPostedCommentIds({ dataDir, sessionId });
  for (const reply of replies) {
    if (posted.has(reply.id) || (!reply.isFromWorkspaceMember && !config.includeBotsAndGuests)) {
      continue;
    }
    process.stdout.write(`${buildOutsideInputNotice({ link, reply })}\n`);
  }
  await saveCursor({ dataDir, sessionId, cursor: replies.at(-1).createdAt });
}
