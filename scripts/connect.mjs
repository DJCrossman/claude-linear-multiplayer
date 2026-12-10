import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { parseArgs, promisify } from "node:util";
import { loadConfig } from "../lib/config.mjs";
import { getAccessToken, SignInRequiredError, signIn } from "../lib/linear-auth.mjs";
import { createComment, findIssueByIdentifier, loadViewer } from "../lib/linear-client.mjs";
import { findLinkBySessionId, recordPostedComment, saveLink } from "../lib/session-link.mjs";
import { isWatcherPollingThread } from "../lib/watcher-check.mjs";

try {
  const { values } = parseArgs({
    options: {
      "data-dir": { type: "string" },
      session: { type: "string" },
      issue: { type: "string" },
      title: { type: "string" },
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
  if (!/^[A-Za-z][A-Za-z0-9]*-\d+$/.test(values.issue ?? "")) {
    throw new Error(`"${values.issue ?? ""}" is not a Linear issue id such as ENG-123.`);
  }
  if (!values.title?.trim()) {
    throw new Error("Pass --title <what this session is working on>.");
  }
  await connectSession({
    dataDir,
    sessionId,
    identifier: values.issue.toUpperCase(),
    sessionTitle: values.title.trim(),
  });
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}

/** Links this session to a Linear issue by opening a thread on it, then reports whether a watcher is polling that thread. */
async function connectSession({ dataDir, sessionId, identifier, sessionTitle }) {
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
    accessToken = await getAccessToken({ config, dataDir });
  } catch (error) {
    if (!(error instanceof SignInRequiredError)) {
      throw error;
    }
    console.log("Opening the browser for a one-time Linear sign-in; click Authorize there to continue.");
    await signIn({ config, dataDir });
    accessToken = await getAccessToken({ config, dataDir });
  }

  if (existing) {
    if (existing.status !== "connected") {
      await saveLink({ dataDir, link: { ...existing, status: "connected" } });
    }
    console.log(`Already connected to ${existing.issue.identifier} "${existing.issue.title}".`);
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
      `Issue ${identifier} was not found in workspace ${viewer.workspaceName} (signed in as ${viewer.name}). If it belongs to another Linear workspace, run /linear-multiplayer:sign-in and pick that workspace.`,
    );
  }

  const gitBranch = await findGitBranch({ cwd: process.cwd() });
  const rootComment = await createComment({
    config,
    accessToken,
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

  console.log(`Connected to ${issue.identifier} "${issue.title}" in workspace ${viewer.workspaceName} as ${viewer.name}.`);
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
