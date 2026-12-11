import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { after, before, beforeEach, describe, test } from "node:test";
import { INBOUND_MARKER } from "../lib/config.mjs";
import { loadPostedCommentIds, saveLink } from "../lib/session-link.mjs";
import { deleteTokens, loadTokens, saveTokens } from "../lib/token-store.mjs";

const PROMPT_HOOK = fileURLToPath(new URL("../scripts/mirror-prompt.mjs", import.meta.url));
const REPLY_HOOK = fileURLToPath(new URL("../scripts/mirror-reply.mjs", import.meta.url));

describe("outbound hooks", () => {
  const keychainConfig = {
    clientId: "test-client",
    keychainService: `claude-linear-multiplayer-test-${randomBytes(6).toString("hex")}`,
  };
  const dummyToken = `dummy-token-${randomBytes(12).toString("hex")}`;
  let fake;
  let dataDir;

  before(async () => {
    fake = await startFakeLinearGraphql();
    dataDir = await mkdtemp(join(tmpdir(), "claude-linear-multiplayer-hooks-"));
    await writeFile(
      join(dataDir, "config.json"),
      JSON.stringify({
        ...keychainConfig,
        apiUrl: `${fake.url}/graphql`,
        tokenUrl: `${fake.url}/token`,
        maxMirroredCharacters: 200,
      }),
    );
  });

  beforeEach(() => fake.reset());

  after(async () => {
    await fake.close();
    await rm(dataDir, { recursive: true, force: true });
  });

  describe("on a session that is not connected", () => {
    test("does nothing when the session has no link", async () => {
      const result = await runHook({
        script: PROMPT_HOOK,
        dataDir,
        stdin: await buildPromptInput({ dataDir, sessionId: randomUUID(), prompt: "Fix the flaky test" }),
      });

      assert.deepEqual(result, { code: 0, stdout: "", stderr: "" });
      assert.equal(fake.requests.length, 0);
    });

    test("does nothing when the link is paused", async () => {
      const link = await linkNewSession({ dataDir, status: "paused" });

      const promptResult = await runHook({
        script: PROMPT_HOOK,
        dataDir,
        stdin: await buildPromptInput({ dataDir, sessionId: link.sessionId, prompt: "Fix the flaky test" }),
      });
      const replyResult = await runHook({
        script: REPLY_HOOK,
        dataDir,
        stdin: await buildStopInput({ dataDir, sessionId: link.sessionId, reply: "Fixed it." }),
      });

      assert.deepEqual(promptResult, { code: 0, stdout: "", stderr: "" });
      assert.deepEqual(replyResult, { code: 0, stdout: "", stderr: "" });
      assert.equal(fake.requests.length, 0);
    });

    test("exits 0 with one line on stderr when stdin is not JSON", async () => {
      for (const script of [PROMPT_HOOK, REPLY_HOOK]) {
        const result = await runHook({ script, dataDir, stdin: "please mirror this secret prompt" });

        assert.equal(result.code, 0);
        assert.equal(result.stdout, "");
        assert.equal(result.stderr.trim().split("\n").length, 1);
        assert.match(result.stderr, /not valid JSON/);
        assert.doesNotMatch(result.stderr, /secret prompt/);
      }
      assert.equal(fake.requests.length, 0);
    });

    test("exits 0 with one line on stderr when CLAUDE_PLUGIN_DATA is missing", async () => {
      const result = await runHook({
        script: PROMPT_HOOK,
        dataDir: null,
        stdin: await buildPromptInput({ dataDir, sessionId: randomUUID(), prompt: "Fix the flaky test" }),
      });

      assert.equal(result.code, 0);
      assert.equal(result.stdout, "");
      assert.match(result.stderr, /^multiplayer: .*CLAUDE_PLUGIN_DATA is not set\.\n$/);
    });
  });

  describe("on a connected session", { skip: process.platform !== "darwin" && "the keychain store is macOS only" }, () => {
    before(async () => {
      await saveTokens({
        actor: "user",
        config: keychainConfig,
        tokens: { accessToken: dummyToken, refreshToken: "dummy-refresh", expiresAt: Date.now() + 365 * 86_400_000 },
      });
    });

    after(async () => {
      await deleteTokens({ actor: "user", config: keychainConfig });
    });

    test("mirrors a typed prompt as one reply in the session's thread", async () => {
      const link = await linkNewSession({ dataDir, status: "connected" });

      const result = await runHook({
        script: PROMPT_HOOK,
        dataDir,
        stdin: await buildPromptInput({ dataDir, sessionId: link.sessionId, prompt: "Why does <div> collapse here?\n\nLook at the CSS." }),
      });

      assertQuiet({ result, dummyToken });
      assert.equal(fake.requests.length, 1);
      const [request] = fake.requests;
      assert.match(request.query, /commentCreate/);
      assert.equal(request.authorization, `Bearer ${dummyToken}`);
      assert.equal(request.variables.input.issueId, link.issue.id);
      assert.equal(request.variables.input.parentId, link.rootCommentId);
      assert.equal(request.variables.input.body, "Why does <div> collapse here?\n\nLook at the CSS.");
      assert.ok((await loadPostedCommentIds({ dataDir, sessionId: link.sessionId })).has(request.variables.input.id));
    });

    test("mirrors Claude's reply under a Claude heading", async () => {
      const link = await linkNewSession({ dataDir, status: "connected" });

      const result = await runHook({
        script: REPLY_HOOK,
        dataDir,
        stdin: await buildStopInput({ dataDir, sessionId: link.sessionId, reply: "The flex container has no min-width." }),
      });

      assertQuiet({ result, dummyToken });
      assert.equal(fake.requests.length, 1);
      const [request] = fake.requests;
      assert.equal(request.variables.input.issueId, link.issue.id);
      assert.equal(request.variables.input.parentId, link.rootCommentId);
      assert.equal(request.variables.input.body, "**Claude:**\n\nThe flex container has no min-width.");
      assert.ok((await loadPostedCommentIds({ dataDir, sessionId: link.sessionId })).has(request.variables.input.id));
    });

    test("does not mirror the reply to a turn a watcher notice started", async () => {
      const link = await linkNewSession({ dataDir, status: "connected" });

      const stdin = await buildStopInput({
        dataDir,
        sessionId: link.sessionId,
        reply: "Restarted the watcher.",
        prompt:
          '<task-notification>\n<summary>Monitor event: "Linear ENG-123 thread replies"</summary>\n<event>[Monitor expired after 30m with no events delivered.]</event>\n</task-notification>',
        originKind: "task-notification",
      });
      assertQuiet({ result: await runHook({ script: REPLY_HOOK, dataDir, stdin }), dummyToken });
      assert.equal(fake.requests.length, 0);
    });

    test("mirrors the reply to a turn a sub-agent's report started", async () => {
      const link = await linkNewSession({ dataDir, status: "connected" });

      const result = await runHook({
        script: REPLY_HOOK,
        dataDir,
        stdin: await buildStopInput({
          dataDir,
          sessionId: link.sessionId,
          reply: "The six branches are ready for your review.",
          prompt: "Another Claude session sent a message: the build agent finished.",
          originKind: "peer",
        }),
      });

      assertQuiet({ result, dummyToken });
      assert.equal(fake.requests.length, 1);
      assert.equal(fake.requests[0].variables.input.body, "**Claude:**\n\nThe six branches are ready for your review.");
    });

    test("mirrors the reply to a turn an inbound Linear reply started", async () => {
      const link = await linkNewSession({ dataDir, status: "connected" });

      const result = await runHook({
        script: REPLY_HOOK,
        dataDir,
        stdin: await buildStopInput({
          dataDir,
          sessionId: link.sessionId,
          reply: "The build is green again.",
          prompt: `<task-notification>\n<event>${INBOUND_MARKER} Linear reply on ENG-123 from "Alex". Comment: "Is the build fixed?"</event>\n</task-notification>`,
          originKind: "task-notification",
        }),
      });

      assertQuiet({ result, dummyToken });
      assert.equal(fake.requests.length, 1);
      assert.equal(fake.requests[0].variables.input.body, "**Claude:**\n\nThe build is green again.");
    });

    test("does not mirror harness messages, inbound comments, other sessions' messages or plugin commands", async () => {
      const link = await linkNewSession({ dataDir, status: "connected" });

      for (const stdin of [
        await buildPromptInput({ dataDir, sessionId: link.sessionId, prompt: "<task-notification>\n<task-id>abc</task-id>" }),
        await buildPromptInput({ dataDir, sessionId: link.sessionId, prompt: `${INBOUND_MARKER} Alex replied: check the build` }),
        await buildPromptInput({ dataDir, sessionId: link.sessionId, prompt: "/linear-multiplayer:pause" }),
        await buildPromptInput({ dataDir, sessionId: link.sessionId, prompt: "Looks good to me", originKind: "peer" }),
      ]) {
        assertQuiet({ result: await runHook({ script: PROMPT_HOOK, dataDir, stdin }), dummyToken });
      }
      assert.equal(fake.requests.length, 0);
    });

    test("does not mirror a blank reply", async () => {
      const link = await linkNewSession({ dataDir, status: "connected" });

      for (const reply of [" \n ", undefined]) {
        assertQuiet({ result: await runHook({ script: REPLY_HOOK, dataDir, stdin: await buildStopInput({ dataDir, sessionId: link.sessionId, reply }) }), dummyToken });
      }
      assert.equal(fake.requests.length, 0);
    });

    test("truncates a prompt and a reply longer than maxMirroredCharacters", async () => {
      const link = await linkNewSession({ dataDir, status: "connected" });
      const long = `${"a".repeat(200)}${"b".repeat(50)}`;

      assertQuiet({
        result: await runHook({ script: PROMPT_HOOK, dataDir, stdin: await buildPromptInput({ dataDir, sessionId: link.sessionId, prompt: long }) }),
        dummyToken,
      });
      assertQuiet({ result: await runHook({ script: REPLY_HOOK, dataDir, stdin: await buildStopInput({ dataDir, sessionId: link.sessionId, reply: long }) }), dummyToken });

      const [promptBody, replyBody] = fake.requests.map((request) => request.variables.input.body);
      assert.ok(promptBody.startsWith(`${"a".repeat(200)}\n\n`));
      assert.doesNotMatch(promptBody, /b/);
      assert.match(promptBody, /Truncated: 50 more characters/);
      assert.ok(replyBody.startsWith(`**Claude:**\n\n${"a".repeat(200)}\n\n`));
      assert.match(replyBody, /Truncated: 50 more characters/);
    });

    test("exits 0 with one line on stderr when Linear answers HTTP 500", async () => {
      const link = await linkNewSession({ dataDir, status: "connected" });
      fake.failWithStatus = 500;

      for (const { script, stdin } of [
        { script: PROMPT_HOOK, stdin: await buildPromptInput({ dataDir, sessionId: link.sessionId, prompt: "Fix the flaky test" }) },
        { script: REPLY_HOOK, stdin: await buildStopInput({ dataDir, sessionId: link.sessionId, reply: "Fixed the flaky test" }) },
      ]) {
        const result = await runHook({ script, dataDir, stdin });

        assert.equal(result.code, 0);
        assert.equal(result.stdout, "");
        assert.equal(result.stderr.trim().split("\n").length, 1);
        assert.match(result.stderr, /HTTP 500/);
        assert.doesNotMatch(result.stderr, /flaky test/);
        assert.ok(!result.stderr.includes(dummyToken));
      }
      assert.equal(fake.requests.length, 2);
    });

    describe("with the Claude Multiplayer app signed in", () => {
      const appToken = `dummy-app-token-${randomBytes(12).toString("hex")}`;

      before(async () => {
        await saveTokens({
          actor: "app",
          config: keychainConfig,
          tokens: { accessToken: appToken, refreshToken: "dummy-app-refresh", expiresAt: Date.now() + 365 * 86_400_000 },
        });
      });

      after(async () => {
        await deleteTokens({ actor: "app", config: keychainConfig });
      });

      test("posts Claude's reply as the app without the label, and the typed prompt as the developer", async () => {
        const link = await linkNewSession({ dataDir, status: "connected" });

        assertQuiet({
          result: await runHook({
            script: PROMPT_HOOK,
            dataDir,
            stdin: await buildPromptInput({ dataDir, sessionId: link.sessionId, prompt: "Why does the flex row overflow?" }),
          }),
          dummyToken,
        });
        assertQuiet({
          result: await runHook({
            script: REPLY_HOOK,
            dataDir,
            stdin: await buildStopInput({ dataDir, sessionId: link.sessionId, reply: "The flex container has no min-width." }),
          }),
          dummyToken,
        });

        const [prompt, reply] = fake.requests;
        assert.equal(prompt.authorization, `Bearer ${dummyToken}`);
        assert.equal(prompt.variables.input.body, "Why does the flex row overflow?");
        assert.equal(reply.authorization, `Bearer ${appToken}`);
        assert.equal(reply.variables.input.body, "The flex container has no min-width.");
      });

      test("falls back to the developer's sign-in, with the label, when Linear rejects the app token", async () => {
        const link = await linkNewSession({ dataDir, status: "connected" });
        fake.rejectedAuthorization = `Bearer ${appToken}`;

        const result = await runHook({
          script: REPLY_HOOK,
          dataDir,
          stdin: await buildStopInput({ dataDir, sessionId: link.sessionId, reply: "The flex container has no min-width." }),
        });

        assertQuiet({ result, dummyToken });
        const [rejected, posted] = fake.requests;
        assert.equal(rejected.authorization, `Bearer ${appToken}`);
        assert.equal(posted.authorization, `Bearer ${dummyToken}`);
        assert.equal(posted.variables.input.id, rejected.variables.input.id);
        assert.equal(posted.variables.input.body, "**Claude:**\n\nThe flex container has no min-width.");
        assert.equal(await loadTokens({ actor: "app", config: keychainConfig }), null);
        assert.notEqual(await loadTokens({ actor: "user", config: keychainConfig }), null);
      });
    });
  });
});

/** Asserts a hook run exited 0 and printed nothing, so it neither blocked the session nor leaked the token. */
function assertQuiet({ result, dummyToken }) {
  assert.ok(!result.stdout.includes(dummyToken) && !result.stderr.includes(dummyToken));
  assert.deepEqual(result, { code: 0, stdout: "", stderr: "" });
}

/** Saves a link for a new session id to a made-up issue and returns it. */
async function linkNewSession({ dataDir, status }) {
  const link = {
    sessionId: randomUUID(),
    status,
    issue: { id: randomUUID(), identifier: "ENG-123", title: "Flaky test", url: "https://linear.example/ENG-123" },
    rootCommentId: randomUUID(),
    sessionTitle: "Fix the flaky test",
    gitBranch: "fix-flaky-test",
    connectedAt: new Date().toISOString(),
  };
  await saveLink({ dataDir, link });
  return link;
}

/** Builds `UserPromptSubmit` stdin as observed from Claude Code, with the prompt's transcript row already written. */
async function buildPromptInput({ dataDir, sessionId, prompt, originKind = "human" }) {
  const promptId = randomUUID();
  const transcriptPath = join(dataDir, `${sessionId}-${promptId}.jsonl`);
  await writeFile(
    transcriptPath,
    `${JSON.stringify({ type: "user", promptId, sessionId, message: { role: "user", content: prompt }, origin: { kind: originKind } })}\n`,
  );
  return JSON.stringify({
    session_id: sessionId,
    transcript_path: transcriptPath,
    cwd: dataDir,
    scratchpad_dir: dataDir,
    prompt_id: promptId,
    permission_mode: "default",
    hook_event_name: "UserPromptSubmit",
    prompt,
  });
}

/**
 * Builds `Stop` stdin as observed from Claude Code, with the transcript rows of the prompt that started the turn already
 * written: a system reminder, then the row that carries the prompt's origin.
 */
async function buildStopInput({ dataDir, sessionId, reply, prompt = "Fix the flaky test", originKind = "human" }) {
  const promptId = randomUUID();
  const transcriptPath = join(dataDir, `${sessionId}-${promptId}.jsonl`);
  await writeFile(
    transcriptPath,
    [
      { type: "user", promptId, sessionId, isMeta: true, message: { role: "user", content: "<system-reminder>Today is Thursday.</system-reminder>" } },
      { type: "user", promptId, sessionId, message: { role: "user", content: prompt }, origin: { kind: originKind } },
    ]
      .map((row) => `${JSON.stringify(row)}\n`)
      .join(""),
  );
  return JSON.stringify({
    session_id: sessionId,
    transcript_path: transcriptPath,
    cwd: tmpdir(),
    scratchpad_dir: tmpdir(),
    prompt_id: promptId,
    permission_mode: "default",
    hook_event_name: "Stop",
    stop_hook_active: false,
    last_assistant_message: reply,
    background_tasks: [],
    session_crons: [],
    effort: "medium",
  });
}

/** Runs a hook script as Claude Code would, feeding it stdin, and resolves with its exit code and output once it exits. */
async function runHook({ script, dataDir, stdin }) {
  const env = { ...process.env, CLAUDE_PLUGIN_ROOT: fileURLToPath(new URL("..", import.meta.url)) };
  delete env.CLAUDE_PLUGIN_DATA;
  if (dataDir) {
    env.CLAUDE_PLUGIN_DATA = dataDir;
  }
  const child = spawn(process.execPath, [script], { env, stdio: ["pipe", "pipe", "pipe"] });
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8").on("data", (chunk) => {
    stdout += chunk;
  });
  child.stderr.setEncoding("utf8").on("data", (chunk) => {
    stderr += chunk;
  });
  child.stdin.end(stdin);
  const [code] = await once(child, "close");
  return { code, stdout, stderr };
}

/** Starts a local stand-in for Linear's GraphQL endpoint that records every request and accepts every `commentCreate`. */
async function startFakeLinearGraphql() {
  const server = createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) {
      body += chunk;
    }
    const { query, variables } = JSON.parse(body);
    fake.requests.push({ path: request.url, authorization: request.headers.authorization, query, variables });
    if (request.headers.authorization === fake.rejectedAuthorization) {
      response.writeHead(401, { "content-type": "application/json" }).end(JSON.stringify({ errors: [{ message: "Authentication required" }] }));
      return;
    }
    if (fake.failWithStatus) {
      response.writeHead(fake.failWithStatus, { "content-type": "application/json" }).end(JSON.stringify({ errors: [{ message: "boom" }] }));
      return;
    }
    response.writeHead(200, { "content-type": "application/json" }).end(
      JSON.stringify({
        data: {
          commentCreate: {
            success: true,
            comment: { id: variables.input.id, url: `https://linear.example/comment/${variables.input.id}` },
          },
        },
      }),
    );
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const fake = {
    url: `http://127.0.0.1:${server.address().port}`,
    reset() {
      Object.assign(fake, { requests: [], failWithStatus: null, rejectedAuthorization: null });
    },
    async close() {
      server.closeAllConnections();
      server.close();
      await once(server, "close");
    },
  };
  fake.reset();
  return fake;
}
