import { open } from "node:fs/promises";
import { StringDecoder } from "node:string_decoder";
import { setTimeout as delay } from "node:timers/promises";
import { INBOUND_MARKER } from "./config.mjs";

/**
 * Whether a `UserPromptSubmit` prompt was typed by the developer, as opposed to a scheduled prompt, a sub-agent report,
 * a message from another session or an inbound Linear comment; only typed prompts are mirrored to Linear.
 */
export async function isDeveloperTypedPrompt({ hookInput }) {
  if (!isDeveloperTypedText({ text: hookInput?.prompt })) {
    return false;
  }
  const row = await findTranscriptRowByPromptId({
    transcriptPath: hookInput.transcript_path,
    promptId: hookInput.prompt_id,
  });
  if (typeof row?.origin?.kind === "string" && row.origin.kind !== "human") {
    return false;
  }
  return true;
}

/**
 * Whether a prompt's text reads as one the developer typed: not empty, not carrying an inbound Linear comment, not one of
 * this plugin's commands and not a harness envelope such as a task notification or a scheduled prompt.
 */
export function isDeveloperTypedText({ text }) {
  if (typeof text !== "string" || text.trim() === "") {
    return false;
  }
  if (text.includes(INBOUND_MARKER)) {
    return false;
  }
  const opening = text.trimStart();
  if (opening.startsWith("/linear-multiplayer:")) {
    return false;
  }
  if (/^<[a-z]+(?:-[a-z]+)+[\s>]/.test(opening) || opening.startsWith("[SYSTEM NOTIFICATION")) {
    return false;
  }
  return true;
}

/**
 * Whether a turn was started only by a notice from a Monitor, such as the watcher running out, judged from the transcript
 * `user` row that opened it; those turns' final replies are not mirrored. A Monitor line carrying an inbound Linear reply is not such a notice.
 */
export function isTurnStartedByMonitorNotice({ row }) {
  let text = row.message?.content;
  if (Array.isArray(text)) {
    text = text
      .filter((block) => block?.type === "text" && typeof block.text === "string")
      .map((block) => block.text)
      .join("\n");
  }
  return (
    row.origin?.kind === "task-notification" &&
    typeof text === "string" &&
    text.includes("<summary>Monitor event:") &&
    !text.includes(INBOUND_MARKER)
  );
}

/**
 * Returns the transcript's `user` row for a prompt, preferring the one that carries the prompt's origin over the system
 * reminders written with it, waiting up to about 3 seconds for Claude Code to write it; null when it never appears or the
 * transcript cannot be read.
 */
export async function findTranscriptRowByPromptId({ transcriptPath, promptId }) {
  if (typeof transcriptPath !== "string" || typeof promptId !== "string" || promptId === "") {
    return null;
  }
  const deadline = Date.now() + 3000;
  const decoder = new StringDecoder("utf8");
  let offset = 0;
  let partialLine = "";
  let firstRow = null;
  for (;;) {
    let handle = null;
    try {
      handle = await open(transcriptPath, "r");
    } catch (error) {
      if (error.code !== "ENOENT") {
        return null;
      }
    }
    if (handle) {
      try {
        const { size } = await handle.stat();
        while (offset < size) {
          const { bytesRead, buffer } = await handle.read({
            buffer: Buffer.alloc(Math.min(size - offset, 1 << 20)),
            position: offset,
          });
          if (bytesRead === 0) {
            break;
          }
          offset += bytesRead;
          const lines = (partialLine + decoder.write(buffer.subarray(0, bytesRead))).split("\n");
          partialLine = lines.pop();
          for (const line of lines) {
            if (!line.includes(promptId)) {
              continue;
            }
            try {
              const row = JSON.parse(line);
              if (row?.type === "user" && row.promptId === promptId) {
                if (typeof row.origin?.kind === "string") {
                  return row;
                }
                firstRow ??= row;
              }
            } catch {}
          }
        }
      } catch {
        return null;
      } finally {
        await handle.close();
      }
    }
    if (firstRow !== null) {
      return firstRow;
    }
    if (Date.now() >= deadline) {
      return null;
    }
    await delay(100);
  }
}
