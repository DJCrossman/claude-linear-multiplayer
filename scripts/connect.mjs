import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { parseArgs, promisify } from "node:util";
import { signInAsApp } from "../lib/app-sign-in.mjs";
import { loadConfig } from "../lib/config.mjs";
import { getAccessToken, SignInRequiredError, signIn } from "../lib/linear-auth.mjs";
import { createComment, findIssueByIdentifier, loadViewer } from "../lib/linear-client.mjs";
import { findLinkBySessionId, isValidSessionId, recordPostedComment, saveLink } from "../lib/session-link.mjs";
import { findTranscriptBySessionId, loadMirrorableHistory } from "../lib/session-transcript.mjs";
import { isWatcherPollingThread } from "../lib/watcher-check.mjs";

try {
  const { values } = parseArgs({
    options: {
      "data-dir": { type: "string" },
      session: { type: "string" },
      issue: { type: "string" },
      title: { type: "string" },
      "no-history": { type: "boolean" },
    },
  });
  const dataDir = values["data-dir"] ?? process.env.CLAUDE_PLUGIN_DATA;
  const sessionId = values.session ?? process.env.CLAUDE_CODE_SESSION_ID;
  if (!dataDir) {
    throw new Error("Pass --data-dir <dir> or set CLAUDE_PLUGIN_DATA.");
  }
  if (!sessionId) {
    throw new Error("Pass --session <session id> or set CLAUDE_CODE_SESSION_ID.");
  }
  if (!isValidSessionId(sessionId)) {
    throw new Error('The session id is not a Claude Code session id: it may hold only letters, digits, "-" and "_".');
  }
  const issueMatch = /^(?:https:\/\/linear\.app\/[^/?#]+\/issue\/)?([A-Za-z][A-Za-z0-9]*-\d+)(?:[/?#].*)?$/.exec(values.issue ?? "");
  if (!issueMatch) {
    throw new Error(`"${values.issue ?? ""}" is not a Linear issue id such as ENG-123 or a link to one.`);
  }
  if (!values.title?.trim()) {
    throw new Error("Pass --title <what this session is working on>.");
  }
  await connectSession({
    dataDir,
    sessionId,
    identifier: issueMatch[1].toUpperCase(),
    sessionTitle: values.title.trim(),
    includeHistory: !values["no-history"],
  });
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}

/**
 * Links this session to a Linear issue by opening a thread on it, once both the developer and the Claude Multiplayer app
 * are signed in, optionally posts the session's earlier history there, then reports whether a watcher is polling that thread.
 */
async function connectSession({ dataDir, sessionId, identifier, sessionTitle, includeHistory }) {
  const config = await loadConfig({ dataDir });
  const waitSeconds = config.watcherWaitSeconds ?? 8;

  const existing = await findLinkBySessionId({ dataDir, sessionId });
  if (existing && existing.issue.identifier !== identifier) {
    throw new Error(
      `This session is already connected to ${existing.issue.identifier}. Run /linear-multiplayer:disconnect first.`,
    );
  }

  let accessToken;
  try {
    accessToken = await getAccessToken({ config, dataDir, actor: "user" });
  } catch (error) {
    if (!(error instanceof SignInRequiredError)) {
      throw error;
    }
    console.log("Opening the browser for a one-time Linear sign-in; click Authorize there to continue.");
    await signIn({ config, dataDir, actor: "user" });
    accessToken = await getAccessToken({ config, dataDir, actor: "user" });
  }

  let appAccessToken;
  try {
    appAccessToken = await getAccessToken({ config, dataDir, actor: "app" });
  } catch (error) {
    if (!(error instanceof SignInRequiredError)) {
      throw error;
    }
    try {
      await signInAsApp({ config, dataDir });
    } catch (signInError) {
      throw new Error(`The Claude Multiplayer app sign-in did not finish, so nothing was posted: ${signInError.message}`);
    }
    appAccessToken = await getAccessToken({ config, dataDir, actor: "app" });
  }

  if (existing) {
    if (existing.status !== "connected") {
      await saveLink({ dataDir, link: { ...existing, status: "connected" } });
    }
    console.log(`Already connected to ${existing.issue.identifier} ${JSON.stringify(existing.issue.title.slice(0, 120))}.`);
    console.log(`issue: ${existing.issue.url}`);
    console.log(
      `watcher: ${(await isWatcherPollingThread({ dataDir, sessionId, waitSeconds })) ? "attached" : "not attached"}`,
    );
    return;
  }

  const viewer = await loadViewer({ config, accessToken });
  const issue = await findIssueByIdentifier({ config, accessToken, identifier });
  if (!issue) {
    throw new Error(
      `Issue ${identifier} was not found in workspace ${JSON.stringify(viewer.workspaceName.slice(0, 120))} (signed in as ${JSON.stringify(viewer.name.slice(0, 120))}). If it belongs to another Linear workspace, run /linear-multiplayer:sign-in and pick that workspace.`,
    );
  }

  let history = null;
  if (includeHistory) {
    const transcriptPath = await findTranscriptBySessionId({ sessionId });
    if (transcriptPath) {
      history = await loadMirrorableHistory({ transcriptPath });
    }
  }

  const gitBranch = await findGitBranch({ cwd: process.cwd() });
  const rootComment = await createComment({
    config,
    accessToken: appAccessToken,
    comment: {
      id: randomUUID(),
      issueId: issue.id,
      body: [
        "**Claude Code session connected**",
        `Session: ${sessionTitle}`,
        ...(gitBranch ? [`Branch: \`${gitBranch}\``] : []),
        `Prompts and final replies from this session are mirrored into this thread. Reply in this thread to talk to the session: replies reach it within about ${config.pollIntervalSeconds} seconds while the session is open on the developer's machine. Edits, pushes and permission prompts still wait for the developer.`,
      ].join("\n\n"),
    },
  });

  await saveLink({
    dataDir,
    link: {
      sessionId,
      status: "connected",
      issue,
      rootCommentId: rootComment.id,
      sessionTitle,
      gitBranch,
      connectedAt: rootComment.createdAt,
    },
  });
  await recordPostedComment({ dataDir, sessionId, commentId: rootComment.id });

  console.log(
    `Connected to ${issue.identifier} ${JSON.stringify(issue.title.slice(0, 120))} in workspace ${JSON.stringify(viewer.workspaceName.slice(0, 120))} as ${JSON.stringify(viewer.name.slice(0, 120))}.`,
  );
  if (includeHistory) {
    await postEarlierHistory({
      config,
      accessToken,
      appAccessToken,
      dataDir,
      sessionId,
      issueId: issue.id,
      rootCommentId: rootComment.id,
      history,
    });
  }
  console.log(`thread: ${rootComment.url}`);
  console.log(
    `watcher: ${(await isWatcherPollingThread({ dataDir, sessionId, waitSeconds })) ? "attached" : "not attached"}`,
  );
}

/** Returns the git branch checked out in `cwd`, or null when `cwd` is not inside a git work tree. */
async function findGitBranch({ cwd }) {
  try {
    const { stdout } = await promisify(execFile)("git", ["rev-parse", "--abbrev-ref", "HEAD"], { cwd });
    return stdout.trim() || null;
  } catch {
    return null;
  }
}

/**
 * Posts the session's earlier typed prompts (as the developer) and final replies (as the app) into its thread one at a time,
 * oldest first and dated when they were written, and prints one line saying how many were added; a failed post stops the
 * backfill but not the connect.
 */
async function postEarlierHistory({ config, accessToken, appAccessToken, dataDir, sessionId, issueId, rootCommentId, history }) {
  if (history === null) {
    console.log("history: nothing earlier to add; no transcript was found for this session");
    return;
  }
  if (history.length === 0) {
    console.log("history: nothing earlier to add");
    return;
  }
  const kept = history.slice(-config.maxBackfilledComments);
  const leftOutCount = history.length - kept.length;
  const replies = kept.map((entry) => ({
    author: entry.author,
    writtenAt: Date.parse(entry.writtenAt),
    body:
      entry.text.length > config.maxMirroredCharacters
        ? `${entry.text.slice(0, config.maxMirroredCharacters)}\n\n_(Truncated: ${entry.text.length - config.maxMirroredCharacters} more characters were not mirrored.)_`
        : entry.text,
  }));
  if (leftOutCount > 0) {
    replies.unshift({
      author: "plugin",
      writtenAt: replies[0].writtenAt - 1,
      body: `_(${leftOutCount} earlier prompts and replies from this session were left out.)_`,
    });
  }

  let addedCount = 0;
  for (const reply of replies) {
    const commentId = randomUUID();
    try {
      await recordPostedComment({ dataDir, sessionId, commentId });
      await createComment({
        config,
        accessToken: reply.author === "developer" ? accessToken : appAccessToken,
        comment: {
          id: commentId,
          issueId,
          parentId: rootCommentId,
          body: reply.body,
          ...(reply.writtenAt < Date.now() ? { createdAt: new Date(reply.writtenAt).toISOString() } : {}),
        },
      });
    } catch (error) {
      let reason = error.message.split("\n")[0].slice(0, 200);
      if (error.cause?.code) {
        reason += ` (${error.cause.code})`;
      }
      console.log(`history: added ${addedCount} of ${replies.length} earlier comments, then stopped: ${reason}`);
      return;
    }
    addedCount += 1;
  }
  if (leftOutCount > 0) {
    console.log(`history: added ${kept.length} earlier comments, leaving out ${leftOutCount} older`);
    return;
  }
  console.log(`history: added ${addedCount} earlier comment${addedCount === 1 ? "" : "s"}`);
}
