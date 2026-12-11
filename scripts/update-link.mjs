import { randomUUID } from "node:crypto";
import { parseArgs } from "node:util";
import { loadConfig } from "../lib/config.mjs";
import { getAccessToken } from "../lib/linear-auth.mjs";
import { createComment } from "../lib/linear-client.mjs";
import { findLinkBySessionId, recordPostedComment, removeLink, saveLink } from "../lib/session-link.mjs";
import { isWatcherPollingThread } from "../lib/watcher-check.mjs";

try {
  const { values } = parseArgs({
    options: {
      action: { type: "string" },
      "data-dir": { type: "string" },
      session: { type: "string" },
    },
  });
  const dataDir = values["data-dir"] ?? process.env.CLAUDE_PLUGIN_DATA;
  const sessionId = values.session ?? process.env.CLAUDE_CODE_SESSION_ID;
  if (!["pause", "resume", "disconnect"].includes(values.action)) {
    throw new Error("Pass --action pause, resume or disconnect.");
  }
  if (!dataDir) {
    throw new Error("Pass --data-dir <dir> or set CLAUDE_PLUGIN_DATA.");
  }
  if (!sessionId) {
    throw new Error("Pass --session <session id> or set CLAUDE_CODE_SESSION_ID.");
  }
  await updateLink({ action: values.action, dataDir, sessionId });
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}

/** Pauses, resumes or ends the mirroring of this session into its Linear thread, leaving a note in the thread. */
async function updateLink({ action, dataDir, sessionId }) {
  const link = await findLinkBySessionId({ dataDir, sessionId });
  if (!link) {
    console.log("This session is not connected to a Linear issue.");
    return;
  }
  const config = await loadConfig({ dataDir });
  if (action === "pause") {
    await pauseMirroring({ config, dataDir, link });
    return;
  }
  if (action === "resume") {
    await resumeMirroring({ config, dataDir, link });
    return;
  }
  await disconnectSession({ config, dataDir, link });
}

/** Stops mirroring until the developer resumes; replies posted meanwhile wait for the resume. */
async function pauseMirroring({ config, dataDir, link }) {
  await saveLink({ dataDir, link: { ...link, status: "paused" } });
  console.log(`Paused mirroring to ${link.issue.identifier}.`);
  try {
    await postThreadNote({
      config,
      dataDir,
      link,
      body: "Mirroring paused by the developer. Replies posted here while it is paused are delivered when it resumes.",
    });
  } catch (error) {
    console.log(`The note in the Linear thread could not be posted (${error.message}).`);
  }
}

/** Mirrors the session again and reports whether a watcher is polling the thread. */
async function resumeMirroring({ config, dataDir, link }) {
  await saveLink({ dataDir, link: { ...link, status: "connected" } });
  console.log(`Resumed mirroring to ${link.issue.identifier}.`);
  try {
    await postThreadNote({ config, dataDir, link, body: "Mirroring resumed." });
  } catch (error) {
    console.log(`The note in the Linear thread could not be posted (${error.message}).`);
  }
  console.log(
    `watcher: ${(await isWatcherPollingThread({ dataDir, sessionId: link.sessionId, waitSeconds: config.watcherWaitSeconds ?? 8 })) ? "attached" : "not attached"}`,
  );
}

/** Says goodbye in the thread, then forgets the link so neither hooks nor the watcher act on it again. */
async function disconnectSession({ config, dataDir, link }) {
  let noteFailure = null;
  try {
    await postThreadNote({
      config,
      dataDir,
      link,
      body: "Claude Code session disconnected. Replies in this thread no longer reach it.",
    });
  } catch (error) {
    noteFailure = error;
  }
  await removeLink({ dataDir, sessionId: link.sessionId });
  console.log(`Disconnected from ${link.issue.identifier}.`);
  if (noteFailure) {
    console.log(`The note in the Linear thread could not be posted (${noteFailure.message}).`);
  }
}

/** Replies in the session's thread as the Claude Multiplayer app, recording the comment id first so the watcher ignores it. */
async function postThreadNote({ config, dataDir, link, body }) {
  const id = randomUUID();
  await recordPostedComment({ dataDir, sessionId: link.sessionId, commentId: id });
  await createComment({
    config,
    accessToken: await getAccessToken({ config, dataDir, actor: "app" }),
    comment: { id, issueId: link.issue.id, parentId: link.rootCommentId, body },
  });
}
