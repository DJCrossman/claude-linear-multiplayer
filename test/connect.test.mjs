import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm, watch, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, beforeEach, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { loadConfig } from "../lib/config.mjs";
import {
  claimWatcher,
  findLinkBySessionId,
  loadPostedCommentIds,
  saveLink,
} from "../lib/session-link.mjs";
import { deleteTokens, saveTokens } from "../lib/token-store.mjs";

const CONNECT_SCRIPT = fileURLToPath(new URL("../scripts/connect.mjs", import.meta.url));

const ISSUES = [
  { id: "issue-uuid-1", identifier: "ENG-1", title: "Fix the login page", url: "https://linear.test/acme/issue/ENG-1" },
  { id: "issue-uuid-2", identifier: "ENG-2", title: "Speed up the export", url: "https://linear.test/acme/issue/ENG-2" },
];

describe("connect", { skip: process.platform !== "darwin" && "the keychain store is macOS only" }, () => {
  const keychainService = `claude-linear-multiplayer-test-${randomBytes(6).toString("hex")}`;
  const accessToken = `dummy-token-${randomBytes(12).toString("hex")}`;
  const tempDirs = [];
  let fake;
  let keychainConfig;
  let gitDir;
  let plainDir;

  before(async () => {
    fake = await startFakeLinear({ accessToken });
    gitDir = await mkdtemp(join(tmpdir(), "multiplayer-connect-git-"));
    tempDirs.push(gitDir);
    for (const args of [
      ["init", "-q", "-b", "feature/login-fix"],
      ["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-q", "--allow-empty", "-m", "init"],
    ]) {
      await promisify(execFile)("git", args, { cwd: gitDir });
    }
    plainDir = await mkdtemp(join(tmpdir(), "multiplayer-connect-plain-"));
    tempDirs.push(plainDir);
    const dataDir = await createDataDir({ fake, keychainService, tempDirs });
    keychainConfig = await loadConfig({ dataDir });
    await saveTokens({
      config: keychainConfig,
      tokens: { accessToken, refreshToken: "dummy-refresh", expiresAt: Date.now() + 365 * 24 * 3_600_000 },
    });
  });

  beforeEach(() => fake.reset());

  after(async () => {
    await deleteTokens({ config: keychainConfig });
    await fake.close();
    await Promise.all(tempDirs.map((dir) => rm(dir, { recursive: true, force: true })));
  });

  test("opens a thread on the issue, saves the link and reports no watcher", async () => {
    const dataDir = await createDataDir({ fake, keychainService, tempDirs });

    const result = await runConnect({ dataDir, sessionId: "session-1", issue: "eng-1", cwd: gitDir });

    assert.equal(result.code, 0, result.stderr);
    assert.equal(fake.requestsNamed("IssueByTeamAndNumber").length, 1);
    const [create] = fake.requestsNamed("CreateComment");
    assert.equal(fake.requestsNamed("CreateComment").length, 1);
    const { input } = create.variables;
    assert.equal(input.issueId, "issue-uuid-1");
    assert.equal("parentId" in input, false);
    assert.match(input.id, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    assert.match(input.body, /^\*\*Claude Code session connected\*\*/);
    assert.match(input.body, /Session: Fixing the login redirect/);
    assert.match(input.body, /Branch: `feature\/login-fix`/);
    assert.match(input.body, /within about 20 seconds/);
    assert.equal(create.authorization, `Bearer ${accessToken}`);

    const link = await findLinkBySessionId({ dataDir, sessionId: "session-1" });
    assert.deepEqual(link, {
      sessionId: "session-1",
      status: "connected",
      issue: ISSUES[0],
      rootCommentId: input.id,
      sessionTitle: "Fixing the login redirect",
      gitBranch: "feature/login-fix",
      connectedAt: "2026-12-10T17:00:00.000Z",
    });
    assert.ok((await loadPostedCommentIds({ dataDir, sessionId: "session-1" })).has(input.id));

    const lines = result.stdout.trim().split("\n");
    assert.equal(lines[0], 'Connected to ENG-1 "Fix the login page" in workspace Acme as Dana Smith.');
    assert.equal(lines[1], `thread: https://linear.test/acme/issue/ENG-1#comment-${input.id}`);
    assert.equal(lines.at(-1), "watcher: not attached");
    assertNoToken({ result, accessToken });
  });

  test("leaves the branch out of the thread's first comment outside a git work tree", async () => {
    const dataDir = await createDataDir({ fake, keychainService, tempDirs });

    const result = await runConnect({ dataDir, sessionId: "session-1", issue: "ENG-1", cwd: plainDir });

    assert.equal(result.code, 0, result.stderr);
    const [create] = fake.requestsNamed("CreateComment");
    assert.doesNotMatch(create.variables.input.body, /Branch:/);
    assert.equal((await findLinkBySessionId({ dataDir, sessionId: "session-1" })).gitBranch, null);
    assertNoToken({ result, accessToken });
  });

  test("reports an attached watcher once one claims the new link", async () => {
    const dataDir = await createDataDir({ fake, keychainService, tempDirs, watcherWaitSeconds: 8 });
    const stopWatching = new AbortController();
    const playingWatcher = (async () => {
      try {
        for await (const _ of watch(dataDir, { recursive: true, signal: stopWatching.signal })) {
          if (await findLinkBySessionId({ dataDir, sessionId: "session-1" })) {
            await claimWatcher({ dataDir, sessionId: "session-1", pid: process.pid });
            return;
          }
        }
      } catch (error) {
        if (error.name !== "AbortError") {
          throw error;
        }
      }
    })();

    const result = await runConnect({ dataDir, sessionId: "session-1", issue: "ENG-1", cwd: plainDir });
    stopWatching.abort();
    await playingWatcher;

    assert.equal(result.code, 0, result.stderr);
    assert.equal(result.stdout.trim().split("\n").at(-1), "watcher: attached");
  });

  test("fails without saving a link or posting when the issue is not in the workspace", async () => {
    const dataDir = await createDataDir({ fake, keychainService, tempDirs });

    const result = await runConnect({ dataDir, sessionId: "session-1", issue: "ENG-999", cwd: plainDir });

    assert.equal(result.code, 1);
    assert.match(result.stderr, /ENG-999/);
    assert.match(result.stderr, /workspace Acme/);
    assert.match(result.stderr, /Dana Smith/);
    assert.equal(await findLinkBySessionId({ dataDir, sessionId: "session-1" }), null);
    assert.equal(fake.requestsNamed("CreateComment").length, 0);
    assertNoToken({ result, accessToken });
  });

  test("rejects a malformed issue id before sending any request", async () => {
    const dataDir = await createDataDir({ fake, keychainService, tempDirs });

    const result = await runConnect({ dataDir, sessionId: "session-1", issue: "login page", cwd: plainDir });

    assert.equal(result.code, 1);
    assert.match(result.stderr, /not a Linear issue id/);
    assert.equal(result.stderr.trim().split("\n").length, 1);
    assert.equal(fake.requests.length, 0);
  });

  test("keeps the one thread when the session connects to the same issue again, resuming a paused link", async () => {
    const dataDir = await createDataDir({ fake, keychainService, tempDirs });
    await runConnect({ dataDir, sessionId: "session-1", issue: "ENG-1", cwd: plainDir });
    const link = await findLinkBySessionId({ dataDir, sessionId: "session-1" });
    await saveLink({ dataDir, link: { ...link, status: "paused" } });

    const result = await runConnect({ dataDir, sessionId: "session-1", issue: "ENG-1", cwd: plainDir });

    assert.equal(result.code, 0, result.stderr);
    assert.equal(fake.requestsNamed("CreateComment").length, 1);
    assert.deepEqual(await findLinkBySessionId({ dataDir, sessionId: "session-1" }), link);
    assert.match(result.stdout, /Already connected to ENG-1/);
    assert.equal(result.stdout.trim().split("\n").at(-1), "watcher: not attached");
  });

  test("refuses to connect to a second issue until the session disconnects", async () => {
    const dataDir = await createDataDir({ fake, keychainService, tempDirs });
    await runConnect({ dataDir, sessionId: "session-1", issue: "ENG-1", cwd: plainDir });

    const result = await runConnect({ dataDir, sessionId: "session-1", issue: "ENG-2", cwd: plainDir });

    assert.equal(result.code, 1);
    assert.match(result.stderr, /already connected to ENG-1/);
    assert.match(result.stderr, /\/linear-multiplayer:disconnect/);
    assert.equal(fake.requestsNamed("CreateComment").length, 1);
    assert.equal((await findLinkBySessionId({ dataDir, sessionId: "session-1" })).issue.identifier, "ENG-1");
  });
});

/** Creates a plugin data directory whose config points at the fake Linear and the throwaway keychain service. */
async function createDataDir({ fake, keychainService, tempDirs, watcherWaitSeconds = 0.3 }) {
  const dataDir = await mkdtemp(join(tmpdir(), "multiplayer-connect-data-"));
  tempDirs.push(dataDir);
  await writeFile(
    join(dataDir, "config.json"),
    JSON.stringify({ apiUrl: `${fake.url}/graphql`, keychainService, watcherWaitSeconds }),
  );
  return dataDir;
}

/** Runs the connect script as the skill would and resolves with its exit code and output. */
async function runConnect({ dataDir, sessionId, issue, cwd }) {
  const { CLAUDE_PLUGIN_DATA, CLAUDE_CODE_SESSION_ID, ...env } = process.env;
  const child = spawn(
    process.execPath,
    [CONNECT_SCRIPT, "--data-dir", dataDir, "--session", sessionId, "--issue", issue, "--title", "Fixing the login redirect"],
    { cwd, env, stdio: ["ignore", "pipe", "pipe"] },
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

/** Starts a local stand-in for Linear's GraphQL API that records every request it gets. */
async function startFakeLinear({ accessToken }) {
  const server = createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) {
      body += chunk;
    }
    const { query, variables } = JSON.parse(body);
    const name = /(?:query|mutation)\s+(\w+)/.exec(query)[1];
    fake.requests.push({ name, variables, authorization: request.headers.authorization, receivedAt: new Date().toISOString() });
    if (request.headers.authorization !== `Bearer ${accessToken}`) {
      response.writeHead(401).end();
      return;
    }
    if (name === "Viewer") {
      response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ data: { viewer: { name: "Dana Smith", organization: { name: "Acme", urlKey: "acme" } } } }));
      return;
    }
    if (name === "IssueByTeamAndNumber") {
      const identifier = `${variables.filter.team.key.eq}-${variables.filter.number.eq}`;
      response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ data: { issues: { nodes: ISSUES.filter((issue) => issue.identifier === identifier) } } }));
      return;
    }
    if (name === "CreateComment") {
      const issue = ISSUES.find(({ id }) => id === variables.input.issueId);
      response.writeHead(200, { "content-type": "application/json" }).end(
        JSON.stringify({
          data: {
            commentCreate: {
              success: true,
              comment: {
                id: variables.input.id,
                url: `${issue.url}#comment-${variables.input.id}`,
                createdAt: "2026-12-10T17:00:00.000Z",
              },
            },
          },
        }),
      );
      return;
    }
    response.writeHead(400).end();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const fake = {
    url: `http://127.0.0.1:${server.address().port}`,
    requests: [],
    requestsNamed: (name) => fake.requests.filter((request) => request.name === name),
    reset() {
      fake.requests = [];
    },
    async close() {
      server.closeAllConnections();
      server.close();
      await once(server, "close");
    },
  };
  return fake;
}
