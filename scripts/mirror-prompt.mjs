import { randomUUID } from "node:crypto";
import { loadConfig } from "../lib/config.mjs";
import { getAccessToken } from "../lib/linear-auth.mjs";
import { createComment } from "../lib/linear-client.mjs";
import { isDeveloperTypedPrompt } from "../lib/prompt-origin.mjs";
import { findLinkBySessionId, recordPostedComment } from "../lib/session-link.mjs";

try {
  await mirrorTypedPrompt();
} catch (error) {
  let reason = error.message.split("\n")[0].slice(0, 200);
  if (error.cause?.code) {
    reason += ` (${error.cause.code})`;
  }
  console.error(`multiplayer: the prompt was not mirrored to Linear: ${reason}`);
}
process.exitCode = 0;

/** Posts the prompt the developer just typed into the Linear thread of a connected session; does nothing for any other session or prompt. */
async function mirrorTypedPrompt() {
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
  if (!(await isDeveloperTypedPrompt({ hookInput }))) {
    return;
  }
  const config = await loadConfig({ dataDir });
  const accessToken = await getAccessToken({ config, dataDir, actor: "user" });
  const commentId = randomUUID();
  await recordPostedComment({ dataDir, sessionId: hookInput.session_id, commentId });
  await createComment({
    config,
    accessToken,
    comment: {
      id: commentId,
      issueId: link.issue.id,
      parentId: link.rootCommentId,
      body:
        hookInput.prompt.length > config.maxMirroredCharacters
          ? `${hookInput.prompt.slice(0, config.maxMirroredCharacters)}\n\n_(Truncated: ${hookInput.prompt.length - config.maxMirroredCharacters} more characters were not mirrored.)_`
          : hookInput.prompt,
    },
  });
}
