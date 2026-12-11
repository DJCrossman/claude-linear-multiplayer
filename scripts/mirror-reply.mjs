import { randomUUID } from "node:crypto";
import { loadConfig } from "../lib/config.mjs";
import { getAccessToken } from "../lib/linear-auth.mjs";
import { createComment } from "../lib/linear-client.mjs";
import { findTranscriptRowByPromptId, isTurnStartedByMonitorNotice } from "../lib/prompt-origin.mjs";
import { findLinkBySessionId, recordPostedComment } from "../lib/session-link.mjs";

try {
  await mirrorClaudeReply();
} catch (error) {
  let reason = error.message.split("\n")[0].slice(0, 200);
  if (error.cause?.code) {
    reason += ` (${error.cause.code})`;
  }
  console.error(`multiplayer: Claude's reply was not mirrored to Linear: ${reason}`);
}
process.exitCode = 0;

/**
 * Posts Claude's last reply into the Linear thread of a connected session as the Claude Multiplayer app, unless a Monitor
 * notice, such as the watcher running out, started the turn; does nothing for any other session, that turn or an empty reply.
 */
async function mirrorClaudeReply() {
  let stdin = "";
  process.stdin.setEncoding("utf8");
  for await (const chunk of process.stdin) {
    stdin += chunk;
  }
  let hookInput;
  try {
    hookInput = JSON.parse(stdin);
  } catch {
    throw new Error("the hook input on stdin is not valid JSON.");
  }
  const dataDir = process.env.CLAUDE_PLUGIN_DATA;
  if (!dataDir) {
    throw new Error("CLAUDE_PLUGIN_DATA is not set.");
  }
  const link = await findLinkBySessionId({ dataDir, sessionId: hookInput?.session_id });
  if (link?.status !== "connected") {
    return;
  }
  const reply = hookInput.last_assistant_message;
  if (typeof reply !== "string" || reply.trim() === "") {
    return;
  }
  const turnRow = await findTranscriptRowByPromptId({ transcriptPath: hookInput.transcript_path, promptId: hookInput.prompt_id });
  if (turnRow !== null && isTurnStartedByMonitorNotice({ row: turnRow })) {
    return;
  }
  const config = await loadConfig({ dataDir });
  const commentId = randomUUID();
  await recordPostedComment({ dataDir, sessionId: hookInput.session_id, commentId });
  await createComment({
    config,
    accessToken: await getAccessToken({ config, dataDir, actor: "app" }),
    comment: {
      id: commentId,
      issueId: link.issue.id,
      parentId: link.rootCommentId,
      body:
        reply.length > config.maxMirroredCharacters
          ? `${reply.slice(0, config.maxMirroredCharacters)}\n\n_(Truncated: ${reply.length - config.maxMirroredCharacters} more characters were not mirrored.)_`
          : reply,
    },
  });
}
