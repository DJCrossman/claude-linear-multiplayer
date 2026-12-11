import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, beforeEach, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { loadConfig } from "../lib/config.mjs";
import { findLinkBySessionId, loadPostedCommentIds, saveLink } from "../lib/session-link.mjs";
import { deleteTokens, saveTokens } from "../lib/token-store.mjs";

const UPDATE_LINK_SCRIPT = fileURLToPath(new URL("../scripts/update-link.mjs", import.meta.url));

const LINK = {
  sessionId: "session-1",
  status: "connected",
  issue: { id: "issue-uuid-1", identifier: "ENG-1", title: "Fix the login page", url: "https://linear.test/acme/issue/ENG-1" },
  rootCommentId: "root-comment-1",
  sessionTitle: "Fixing the login redirect",
  gitBranch: "feature/login-fix",
  connectedAt: "2026-12-10T10:00:00.000Z",
};

describe("update-link", { skip: process.platform !== "darwin" && "the keychain store is macOS only" }, () => {
  const keychainService = `claude-linear-multiplayer-test-${randomBytes(6).toString("hex")}`;
  const appAccessToken = `dummy-app-token-${randomBytes(12).toString("hex")}`;
  const tempDirs = [];
  let fake;
  let keychainConfig;

  before(async () => {
    fake = await startFakeLinear({ accessToken: appAccessToken });
    keychainConfig = await loadConfig({ dataDir: await createDataDir({ fake, keychainService, tempDirs }) });
    await saveTokens({
      actor: "app",
      config: keychainConfig,
      tokens: { accessToken: appAccessToken, refreshToken: "dummy-app-refresh", expiresAt: Date.now() + 365 * 24 * 3_600_000 },
    });
  });

  beforeEach(() => fake.reset());

  after(async () => {
    await deleteTokens({ actor: "app", config: keychainConfig });
    await fake.close();
    await Promise.all(tempDirs.map((dir) => rm(dir, { recursive: true, force: true })));
  });

  test("pause marks the link paused and leaves a note in the thread", async () => {
    const dataDir = await createDataDir({ fake, keychainService, tempDirs });
    await saveLink({ dataDir, link: LINK });

    const result = await runUpdateLink({ dataDir, action: "pause" });

    assert.equal(result.code, 0, result.stderr);
    assert.deepEqual(await findLinkBySessionId({ dataDir, sessionId: "session-1" }), { ...LINK, status: "paused" });
    const [note] = fake.comments;
    assert.equal(fake.comments.length, 1);
    assert.equal(note.input.parentId, "root-comment-1");
    assert.equal(note.input.issueId, "issue-uuid-1");
    assert.equal(
      note.input.body,
      "Mirroring paused by the developer. Replies posted here while it is paused are delivered when it resumes.",
    );
    assert.ok((await loadPostedCommentIds({ dataDir, sessionId: "session-1" })).has(note.input.id));
    assert.equal(result.stdout.trim(), "Paused mirroring to ENG-1.");
    assertNoToken({ result, accessToken: appAccessToken });
  });

  test("resume marks the link connected, leaves a note and reports the watcher", async () => {
    const dataDir = await createDataDir({ fake, keychainService, tempDirs });
    await saveLink({ dataDir, link: { ...LINK, status: "paused" } });

    const result = await runUpdateLink({ dataDir, action: "resume" });

    assert.equal(result.code, 0, result.stderr);
    assert.deepEqual(await findLinkBySessionId({ dataDir, sessionId: "session-1" }), LINK);
    const [note] = fake.comments;
    assert.equal(fake.comments.length, 1);
    assert.equal(note.input.parentId, "root-comment-1");
    assert.equal(note.input.body, "Mirroring resumed.");
    assert.ok((await loadPostedCommentIds({ dataDir, sessionId: "session-1" })).has(note.input.id));
    assert.deepEqual(result.stdout.trim().split("\n"), ["Resumed mirroring to ENG-1.", "watcher: not attached"]);
    assertNoToken({ result, accessToken: appAccessToken });
  });

  test("disconnect leaves a note in the thread and then forgets the link", async () => {
    const dataDir = await createDataDir({ fake, keychainService, tempDirs });
    await saveLink({ dataDir, link: LINK });

    const result = await runUpdateLink({ dataDir, action: "disconnect" });

    assert.equal(result.code, 0, result.stderr);
    assert.equal(await findLinkBySessionId({ dataDir, sessionId: "session-1" }), null);
    const [note] = fake.comments;
    assert.equal(fake.comments.length, 1);
    assert.equal(note.input.parentId, "root-comment-1");
    assert.equal(note.input.body, "Claude Code session disconnected. Replies in this thread no longer reach it.");
    assert.match(note.input.id, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    assert.equal(result.stdout.trim(), "Disconnected from ENG-1.");
    assertNoToken({ result, accessToken: appAccessToken });
  });

  test("says so and sends nothing when the session is not connected", async () => {
    const dataDir = await createDataDir({ fake, keychainService, tempDirs });

    const result = await runUpdateLink({ dataDir, action: "pause" });

    assert.equal(result.code, 0, result.stderr);
    assert.equal(result.stdout.trim(), "This session is not connected to a Linear issue.");
    assert.equal(fake.requestCount, 0);
  });

  test("still pauses when the note cannot be posted, and says the note was not posted", async () => {
    const dataDir = await createDataDir({ fake, keychainService, tempDirs });
    await saveLink({ dataDir, link: LINK });
    fake.failCommentCreate = true;

    const result = await runUpdateLink({ dataDir, action: "pause" });

    assert.equal(result.code, 0, result.stderr);
    assert.equal((await findLinkBySessionId({ dataDir, sessionId: "session-1" })).status, "paused");
    const lines = result.stdout.trim().split("\n");
    assert.equal(lines[0], "Paused mirroring to ENG-1.");
    assert.match(lines[1], /could not be posted/);
    assert.equal(lines.length, 2);
    assert.doesNotMatch(result.stdout, /internal failure detail/);
    assertNoToken({ result, accessToken: appAccessToken });
  });

  test("still disconnects when the note cannot be posted", async () => {
    const dataDir = await createDataDir({ fake, keychainService, tempDirs });
    await saveLink({ dataDir, link: LINK });
    fake.failCommentCreate = true;

    const result = await runUpdateLink({ dataDir, action: "disconnect" });

    assert.equal(result.code, 0, result.stderr);
    assert.equal(await findLinkBySessionId({ dataDir, sessionId: "session-1" }), null);
    assert.match(result.stdout, /^Disconnected from ENG-1\.\n.*could not be posted/);
    assertNoToken({ result, accessToken: appAccessToken });
  });
});

/** Creates a plugin data directory whose config points at the fake Linear and the throwaway keychain service. */
async function createDataDir({ fake, keychainService, tempDirs }) {
  const dataDir = await mkdtemp(join(tmpdir(), "multiplayer-update-link-"));
  tempDirs.push(dataDir);
  await writeFile(
    join(dataDir, "config.json"),
    JSON.stringify({ apiUrl: `${fake.url}/graphql`, keychainService, watcherWaitSeconds: 0.3 }),
  );
  return dataDir;
}

/** Runs the update-link script as the skills would and resolves with its exit code and output. */
async function runUpdateLink({ dataDir, action }) {
  const { CLAUDE_PLUGIN_DATA, CLAUDE_CODE_SESSION_ID, ...env } = process.env;
  const child = spawn(
    process.execPath,
    [UPDATE_LINK_SCRIPT, "--action", action, "--data-dir", dataDir, "--session", "session-1"],
    { env, stdio: ["ignore", "pipe", "pipe"] },
  );
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk) => {
    stdout += chunk;
  });
  child.stderr.on("data", (chunk) => {
    stderr += chunk;
  });
  const [code] = await once(child, "close");
  return { code, stdout, stderr };
}

/** Fails when the access token shows up anywhere in what the script printed. */
function assertNoToken({ result, accessToken }) {
  assert.equal(result.stdout.includes(accessToken), false);
  assert.equal(result.stderr.includes(accessToken), false);
}

/** Starts a local stand-in for Linear's comment mutation that records each comment and can fail on demand. */
async function startFakeLinear({ accessToken }) {
  const server = createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) {
      body += chunk;
    }
    fake.requestCount += 1;
    const { query, variables } = JSON.parse(body);
    if (request.headers.authorization !== `Bearer ${accessToken}` || !query.includes("mutation CreateComment")) {
      response.writeHead(400).end();
      return;
    }
    if (fake.failCommentCreate) {
      response.writeHead(500, { "content-type": "text/plain" }).end("internal failure detail");
      return;
    }
    fake.comments.push({ input: variables.input });
    response.writeHead(200, { "content-type": "application/json" }).end(
      JSON.stringify({
        data: {
          commentCreate: {
            success: true,
            comment: { id: variables.input.id, url: `https://linear.test/comment/${variables.input.id}` },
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
      Object.assign(fake, { requestCount: 0, comments: [], failCommentCreate: false });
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
