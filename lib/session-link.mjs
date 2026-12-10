import { appendFile, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

/**
 * @typedef {object} SessionLink
 * @property {string} sessionId Claude Code session id.
 * @property {"connected" | "paused"} status
 * @property {{ id: string, identifier: string, title: string, url: string }} issue
 * @property {string} rootCommentId The comment that opens this session's thread on the issue.
 * @property {string} sessionTitle
 * @property {string | null} gitBranch Null when the session was not started inside a git work tree.
 * @property {string} connectedAt Creation time of the root comment by Linear's clock; only replies created after it are handed to Claude.
 */

const SESSION_ID_PATTERN = /^[A-Za-z0-9_-]+$/;

/** Returns the link recorded for a session, or null when that session is not connected to an issue. */
export async function findLinkBySessionId({ dataDir, sessionId }) {
  if (!SESSION_ID_PATTERN.test(sessionId ?? "")) {
    return null;
  }
  try {
    return JSON.parse(await readFile(join(dataDir, "links", sessionId, "link.json"), "utf8"));
  } catch (error) {
    if (error.code === "ENOENT") {
      return null;
    }
    throw error;
  }
}

/** Writes a session's link atomically, so a hook or the watcher never reads half a file. */
export async function saveLink({ dataDir, link }) {
  if (!SESSION_ID_PATTERN.test(link.sessionId ?? "")) {
    throw new Error("Cannot link a session without a valid session id.");
  }
  await mkdir(join(dataDir, "links", link.sessionId), { recursive: true });
  await writeFile(join(dataDir, "links", link.sessionId, "link.json.tmp"), `${JSON.stringify(link, null, 2)}\n`);
  await rename(
    join(dataDir, "links", link.sessionId, "link.json.tmp"),
    join(dataDir, "links", link.sessionId, "link.json"),
  );
}

/** Forgets a session's link together with its posted-comment ids, cursor and watcher claim. */
export async function removeLink({ dataDir, sessionId }) {
  if (!SESSION_ID_PATTERN.test(sessionId ?? "")) {
    return;
  }
  await rm(join(dataDir, "links", sessionId), { recursive: true, force: true });
}

/** Remembers a comment this session posts, so the watcher never hands it back to Claude as a reply. */
export async function recordPostedComment({ dataDir, sessionId, commentId }) {
  await appendFile(join(dataDir, "links", sessionId, "posted.log"), `${commentId}\n`);
}

/** Returns the ids of every comment this session has posted to its thread. */
export async function loadPostedCommentIds({ dataDir, sessionId }) {
  try {
    return new Set((await readFile(join(dataDir, "links", sessionId, "posted.log"), "utf8")).split("\n").filter(Boolean));
  } catch (error) {
    if (error.code === "ENOENT") {
      return new Set();
    }
    throw error;
  }
}

/** Returns the creation time of the newest reply already handed to Claude, or null before the first one. */
export async function loadCursor({ dataDir, sessionId }) {
  try {
    return (await readFile(join(dataDir, "links", sessionId, "cursor"), "utf8")).trim() || null;
  } catch (error) {
    if (error.code === "ENOENT") {
      return null;
    }
    throw error;
  }
}

/** Advances the last-seen cursor to the creation time of the newest reply handed to Claude. */
export async function saveCursor({ dataDir, sessionId, cursor }) {
  await writeFile(join(dataDir, "links", sessionId, "cursor"), `${cursor}\n`);
}

/** Makes `pid` the one watcher of a session's thread; false when another live watcher already holds it. */
export async function claimWatcher({ dataDir, sessionId, pid }) {
  const holder = await findLiveWatcherPid({ dataDir, sessionId });
  if (holder === pid) {
    return true;
  }
  if (holder !== null) {
    return false;
  }
  await rm(join(dataDir, "links", sessionId, "watcher.pid"), { force: true });
  try {
    await writeFile(join(dataDir, "links", sessionId, "watcher.pid"), `${pid}\n`, { flag: "wx" });
    return true;
  } catch (error) {
    if (error.code === "EEXIST") {
      return false;
    }
    throw error;
  }
}

/** Returns the pid of the running watcher that has claimed a session's thread, or null when none is polling it. */
export async function findLiveWatcherPid({ dataDir, sessionId }) {
  let pid;
  try {
    pid = Number((await readFile(join(dataDir, "links", sessionId, "watcher.pid"), "utf8")).trim());
  } catch (error) {
    if (error.code === "ENOENT") {
      return null;
    }
    throw error;
  }
  if (!Number.isInteger(pid) || pid <= 0) {
    return null;
  }
  try {
    process.kill(pid, 0);
    return pid;
  } catch (error) {
    if (error.code === "EPERM") {
      return pid;
    }
    return null;
  }
}

/** Whether a session id is safe to use as a folder name under the plugin data directory. */
export function isValidSessionId(sessionId) {
  return SESSION_ID_PATTERN.test(sessionId ?? "");
}
