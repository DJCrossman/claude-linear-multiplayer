import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { appendFile, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { INBOUND_MARKER } from "../lib/config.mjs";
import { isDeveloperTypedPrompt, isDeveloperTypedText } from "../lib/prompt-origin.mjs";

describe("isDeveloperTypedPrompt", () => {
  let dir;

  before(async () => {
    dir = await mkdtemp(join(tmpdir(), "claude-linear-multiplayer-origin-"));
  });

  after(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  test("accepts a typed prompt when the transcript does not exist", async () => {
    const hookInput = { prompt: "Fix the flaky test", prompt_id: randomUUID(), transcript_path: join(dir, "missing.jsonl") };

    assert.equal(await isDeveloperTypedPrompt({ hookInput }), true);
  });

  test("accepts a prompt whose transcript row has origin.kind human", async () => {
    const hookInput = await buildHookInputWithRow({ dir, prompt: "Fix the flaky test", origin: { kind: "human" } });

    assert.equal(await isDeveloperTypedPrompt({ hookInput }), true);
  });

  test("accepts a prompt whose transcript row has no origin", async () => {
    const hookInput = await buildHookInputWithRow({ dir, prompt: "Fix the flaky test" });

    assert.equal(await isDeveloperTypedPrompt({ hookInput }), true);
  });

  test("rejects a prompt whose transcript row came from a peer session", async () => {
    const hookInput = await buildHookInputWithRow({ dir, prompt: "Fix the flaky test", origin: { kind: "peer" } });

    assert.equal(await isDeveloperTypedPrompt({ hookInput }), false);
  });

  test("rejects a prompt whose transcript row is a task notification", async () => {
    const hookInput = await buildHookInputWithRow({ dir, prompt: "Fix the flaky test", origin: { kind: "task-notification" } });

    assert.equal(await isDeveloperTypedPrompt({ hookInput }), false);
  });

  test("rejects a peer prompt whose origin row follows a system reminder written for the same prompt", async () => {
    const transcriptPath = join(dir, `${randomUUID()}.jsonl`);
    const promptId = randomUUID();
    await writeFile(
      transcriptPath,
      `${JSON.stringify({ type: "user", promptId, isMeta: true, message: { role: "user", content: "<system-reminder>Today is Thursday.</system-reminder>" } })}\n${JSON.stringify({ type: "user", promptId, isMeta: true, origin: { kind: "peer" } })}\n`,
    );

    assert.equal(
      await isDeveloperTypedPrompt({
        hookInput: { prompt: "Another Claude session sent a message: done", prompt_id: promptId, transcript_path: transcriptPath },
      }),
      false,
    );
  });

  test("honours a transcript row written after the check has started", async () => {
    const transcriptPath = join(dir, `${randomUUID()}.jsonl`);
    const promptId = randomUUID();
    await writeFile(transcriptPath, `${JSON.stringify({ type: "assistant", promptId: "earlier" })}\n`);

    const checking = isDeveloperTypedPrompt({ hookInput: { prompt: "Fix the flaky test", prompt_id: promptId, transcript_path: transcriptPath } });
    await appendFile(transcriptPath, `${JSON.stringify({ type: "user", promptId, origin: { kind: "peer" } })}\n`);

    assert.equal(await checking, false);
  });

  test("skips a transcript line for the prompt that is not JSON and still finds the row", async () => {
    const transcriptPath = join(dir, `${randomUUID()}.jsonl`);
    const promptId = randomUUID();
    await writeFile(
      transcriptPath,
      `{"type":"user","promptId":"${promptId}"\n${JSON.stringify({ type: "user", promptId, origin: { kind: "peer" } })}\n`,
    );

    assert.equal(
      await isDeveloperTypedPrompt({ hookInput: { prompt: "Fix the flaky test", prompt_id: promptId, transcript_path: transcriptPath } }),
      false,
    );
  });

  test("rejects an empty or whitespace prompt", async () => {
    assert.equal(await isDeveloperTypedPrompt({ hookInput: { prompt: "" } }), false);
    assert.equal(await isDeveloperTypedPrompt({ hookInput: { prompt: "  \n\t" } }), false);
  });

  test("rejects a prompt that carries an inbound Linear comment", async () => {
    assert.equal(
      await isDeveloperTypedPrompt({ hookInput: { prompt: `Reply to this:\n${INBOUND_MARKER} Alex: can you check the build?` } }),
      false,
    );
  });

  test("rejects this plugin's own commands", async () => {
    assert.equal(await isDeveloperTypedPrompt({ hookInput: { prompt: "/linear-multiplayer:connect ENG-123" } }), false);
  });

  for (const prompt of [
    "<task-notification>\n<task-id>abc</task-id>",
    "  <system-reminder>Background agent finished</system-reminder>",
    '<agent-message from="reviewer">done</agent-message>',
    "<side-sessions-event>",
    "<ci-monitor-event>build passed",
    '<cross-session-message from="other">hello</cross-session-message>',
    "<local-command-stdout>ok</local-command-stdout>",
    "[SYSTEM NOTIFICATION] scheduled prompt",
  ]) {
    test(`rejects a harness envelope: ${prompt.trim().split("\n")[0]}`, async () => {
      assert.equal(await isDeveloperTypedPrompt({ hookInput: { prompt } }), false);
    });
  }

  for (const prompt of ["Why does <div> collapse here?", "<b>bold</b> is rendering as text", "<button> needs a label"]) {
    test(`accepts ordinary text with markup: ${prompt}`, async () => {
      assert.equal(await isDeveloperTypedPrompt({ hookInput: { prompt } }), true);
    });
  }
});

describe("isDeveloperTypedText", () => {
  test("accepts multi-line text the developer typed", () => {
    assert.equal(isDeveloperTypedText({ text: "Rename the Export button\nand keep its tooltip" }), true);
  });

  test("rejects this plugin's own commands, inbound comments and harness envelopes", () => {
    assert.equal(isDeveloperTypedText({ text: "/linear-multiplayer:connect ENG-123 history" }), false);
    assert.equal(isDeveloperTypedText({ text: `${INBOUND_MARKER} Alex: can you check the build?` }), false);
    assert.equal(isDeveloperTypedText({ text: "<command-name>/model</command-name>" }), false);
    assert.equal(isDeveloperTypedText({ text: "[SYSTEM NOTIFICATION] scheduled prompt" }), false);
  });
});

/** Builds hook input whose transcript already holds the prompt's `user` row, after an unrelated assistant row. */
async function buildHookInputWithRow({ dir, prompt, origin }) {
  const transcriptPath = join(dir, `${randomUUID()}.jsonl`);
  const promptId = randomUUID();
  await writeFile(
    transcriptPath,
    `${JSON.stringify({ type: "assistant", promptId: "earlier" })}\n${JSON.stringify({
      type: "user",
      promptId,
      message: { role: "user", content: prompt },
      ...(origin ? { origin } : {}),
    })}\n`,
  );
  return { prompt, prompt_id: promptId, transcript_path: transcriptPath };
}
