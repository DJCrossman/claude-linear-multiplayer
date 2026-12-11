import { once } from "node:events";
import { createReadStream } from "node:fs";
import { access, readdir } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { isDeveloperTypedText, isTurnStartedByDeveloperOrLinear } from "./prompt-origin.mjs";

/**
 * @typedef {object} MirrorableEntry
 * @property {"developer" | "claude"} author Who wrote it: a prompt the developer typed, or Claude's final reply of a turn.
 * @property {string} text
 * @property {string | undefined} writtenAt The transcript row's own `timestamp`; for a reply split across rows, the last row's.
 * @property {string} [messageId] For a reply, the assistant message its rows share.
 */

/** Returns the path of a session's transcript under the Claude Code config directory, or null when there is none. */
export async function findTranscriptBySessionId({ sessionId }) {
  const projectsDir = join(process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), ".claude"), "projects");
  let projects;
  try {
    projects = await readdir(projectsDir, { withFileTypes: true });
  } catch (error) {
    if (error.code === "ENOENT") {
      return null;
    }
    throw error;
  }
  for (const project of projects) {
    if (!project.isDirectory()) {
      continue;
    }
    try {
      await access(join(projectsDir, project.name, `${sessionId}.jsonl`));
      return join(projectsDir, project.name, `${sessionId}.jsonl`);
    } catch {}
  }
  return null;
}

/**
 * Returns what live mirroring would have posted from a transcript, in the order it was written: the prompts the developer
 * typed and Claude's final reply of each turn the developer or an inbound Linear reply started; null when there is no
 * transcript at that path.
 * @returns {Promise<MirrorableEntry[] | null>}
 */
export async function loadMirrorableHistory({ transcriptPath }) {
  const stream = createReadStream(transcriptPath, { encoding: "utf8" });
  try {
    await once(stream, "open");
  } catch (error) {
    if (error.code === "ENOENT") {
      return null;
    }
    throw error;
  }
  const history = [];
  const turn = { promptId: null, isOriginKnown: false, isMirrored: true };
  for await (const line of createInterface({ input: stream, crlfDelay: Infinity })) {
    let row;
    try {
      row = JSON.parse(line);
    } catch {
      continue;
    }
    if (row?.isSidechain === true) {
      continue;
    }
    if (row?.type === "user") {
      if (typeof row.promptId === "string" && row.promptId !== turn.promptId) {
        Object.assign(turn, { promptId: row.promptId, isOriginKnown: false, isMirrored: true });
      }
      if (!turn.isOriginKnown && typeof row.origin?.kind === "string") {
        Object.assign(turn, { isOriginKnown: true, isMirrored: isTurnStartedByDeveloperOrLinear({ row }) });
      }
      if (!turn.isMirrored) {
        continue;
      }
      const text = findTypedPromptText({ row });
      if (text !== null) {
        history.push({ author: "developer", text, writtenAt: row.timestamp });
      }
      continue;
    }
    if (
      !turn.isMirrored ||
      row?.type !== "assistant" ||
      !["end_turn", "max_tokens", "stop_sequence"].includes(row.message?.stop_reason) ||
      !Array.isArray(row.message?.content)
    ) {
      continue;
    }
    const text = row.message.content
      .filter((block) => block?.type === "text" && typeof block.text === "string")
      .map((block) => block.text)
      .join("\n\n");
    if (text.trim() === "") {
      continue;
    }
    const previous = history.at(-1);
    if (previous?.author === "claude" && typeof row.message.id === "string" && previous.messageId === row.message.id) {
      previous.text = `${previous.text}\n\n${text}`;
      previous.writtenAt = row.timestamp;
      continue;
    }
    history.push({ author: "claude", text, writtenAt: row.timestamp, messageId: row.message.id });
  }
  return history;
}

/**
 * Returns the text the developer typed in a transcript `user` row, without the system reminders the harness put in front
 * of it, or null when the row is a tool result, a harness message, a compact summary, a message from another session or
 * one of this plugin's commands.
 */
function findTypedPromptText({ row }) {
  if (row.isMeta === true || row.isCompactSummary === true || row.isVisibleInTranscriptOnly === true) {
    return null;
  }
  if (typeof row.origin?.kind === "string" && row.origin.kind !== "human") {
    return null;
  }
  const content = row.message?.content;
  if (typeof content !== "string" && !Array.isArray(content)) {
    return null;
  }
  if (Array.isArray(content) && content.some((block) => block?.type === "tool_result")) {
    return null;
  }
  const text = (
    typeof content === "string"
      ? content
      : content
          .filter((block) => block?.type === "text" && typeof block.text === "string")
          .map((block) => block.text)
          .join("\n\n")
  )
    .replace(/^(?:\s*<system-reminder>[\s\S]*?<\/system-reminder>)+/, "")
    .trim();
  if (!isDeveloperTypedText({ text })) {
    return null;
  }
  return text;
}
