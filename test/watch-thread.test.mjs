import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { EventEmitter, once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { after, afterEach, before, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { INBOUND_MARKER } from "../lib/config.mjs";
import {
  findLiveWatcherPid,
  loadCursor,
  recordPostedComment,
  removeLink,
  saveLink,
} from "../lib/session-link.mjs";
import { deleteTokens, saveTokens } from "../lib/token-store.mjs";

const WATCHER_SCRIPT = fileURLToPath(new URL("../scripts/watch-thread.mjs", import.meta.url));

const CLIENT_ID = "test-client";

const changes = new EventEmitter();
changes.setMaxListeners(100);

describe("watch-thread without a session id", () => {
  const watchers = [];

  after(() => stopWatchers(watchers));

  test("exits 0 with nothing on stdout when there is no session id", async () => {
    const watcher = startWatcher({ watchers, dataDir: tmpdir() });

    await waitFor({ isDone: () => watcher.exitCode !== undefined, description: "the watcher exiting" });

    assert.equal(watcher.exitCode, 0);
    assert.deepEqual(watcher.lines, []);
    assert.match(watcher.stderr, /no session id/);
  });

  test("exits 0 with nothing on stdout when there is no data directory", async () => {
    const watcher = startWatcher({ watchers, sessionId: "session-x" });

    await waitFor({ isDone: () => watcher.exitCode !== undefined, description: "the watcher exiting" });

    assert.equal(watcher.exitCode, 0);
    assert.deepEqual(watcher.lines, []);
    assert.match(watcher.stderr, /no plugin data directory/);
  });
});

describe("watch-thread", { skip: process.platform !== "darwin" && "the keychain store is macOS only" }, () => {
  const keychainService = `claude-linear-multiplayer-test-${randomBytes(6).toString("hex")}`;
  const emptyKeychainService = `claude-linear-multiplayer-test-empty-${randomBytes(6).toString("hex")}`;
  const accessToken = `dummy-token-${randomBytes(12).toString("hex")}`;
  const watchers = [];
  const tempDirs = [];
  let fake;
  let clock;

  before(async () => {
    await saveTokens({
      actor: "user",
      config: { keychainService, clientId: CLIENT_ID },
      tokens: { accessToken, refreshToken: "dummy-refresh", expiresAt: Date.now() + 365 * 24 * 3_600_000 },
    });
    fake = await startFakeLinear();
    clock = await startSession({ fake, tempDirs, keychainService });
    clock.watcher = startWatcher({ watchers: [], dataDir: clock.dataDir, sessionId: clock.sessionId });
    await waitFor({ isDone: () => fake.countRequests(clock.rootCommentId) > 0, description: "the clock watcher polling" });
  });

  afterEach(() => stopWatchers(watchers));

  after(async () => {
    await stopWatchers([clock.watcher]);
    const output = [...watchers, clock.watcher].map((watcher) => `${watcher.lines.join("\n")}\n${watcher.stderr}`).join("\n");
    await deleteTokens({ actor: "user", config: { keychainService, clientId: CLIENT_ID } });
    await deleteTokens({ actor: "user", config: { keychainService: emptyKeychainService, clientId: CLIENT_ID } });
    await fake.close();
    await Promise.all(tempDirs.map((dir) => rm(dir, { recursive: true, force: true })));
    assert.ok(!output.includes(accessToken), "the access token appeared in a watcher's output");
  });

  test("waits for a link, claims the thread and delivers each new member reply once", async () => {
    const session = await startSession({ fake, tempDirs, keychainService, isLinked: false });
    const watcher = startWatcher({ watchers, dataDir: session.dataDir, sessionId: session.sessionId, isSessionInEnv: true });
    const ownComment = fake.addReply({ rootCommentId: session.rootCommentId, secondsAfterStart: 1, body: "Posted by this session" });
    const firstReply = fake.addReply({ rootCommentId: session.rootCommentId, secondsAfterStart: 2, body: "First question" });

    await waitForClockTicks({ fake, clock, ticks: 3 });
    assert.equal(fake.countRequests(session.rootCommentId), 0);
    assert.equal(watcher.exitCode, undefined);

    await saveLink({ dataDir: session.dataDir, link: { ...session.link, status: "paused" } });
    await recordPostedComment({ dataDir: session.dataDir, sessionId: session.sessionId, commentId: ownComment.id });
    await saveLink({ dataDir: session.dataDir, link: session.link });
    await waitFor({ isDone: () => watcher.lines.length >= 1, description: "the first reply reaching stdout" });

    assert.equal(await findLiveWatcherPid({ dataDir: session.dataDir, sessionId: session.sessionId }), watcher.child.pid);
    assert.equal(watcher.lines.length, 1);
    assert.ok(watcher.lines[0].startsWith(INBOUND_MARKER));
    assert.ok(watcher.lines[0].includes(JSON.stringify(firstReply.body)));
    const [firstRequest] = fake.findRequests(session.rootCommentId);
    assert.equal(firstRequest.since, session.link.connectedAt);
    assert.equal(firstRequest.authorization, `Bearer ${accessToken}`);
    await waitFor({
      isDone: () => fake.countRequests(session.rootCommentId) >= 3,
      description: "two polls after the first reply",
    });
    assert.equal(await loadCursor({ dataDir: session.dataDir, sessionId: session.sessionId }), firstReply.createdAt);
    assert.equal(fake.findRequests(session.rootCommentId)[2].since, firstReply.createdAt);

    const secondReply = fake.addReply({ rootCommentId: session.rootCommentId, secondsAfterStart: 3, body: "Second question" });
    await waitFor({ isDone: () => watcher.lines.length >= 2, description: "the second reply reaching stdout" });
    const requestsAfterSecond = fake.countRequests(session.rootCommentId);
    await waitFor({
      isDone: () => fake.countRequests(session.rootCommentId) >= requestsAfterSecond + 3,
      description: "three more polls after the second reply",
    });

    assert.equal(watcher.lines.length, 2);
    assert.ok(watcher.lines[1].includes(JSON.stringify(secondReply.body)));
    assert.ok(watcher.lines.every((line) => !line.includes(ownComment.body)));
    assert.equal(fake.findRequests(session.rootCommentId).at(-1).since, secondReply.createdAt);
  });

  test("skips bot, integration, guest and external replies by default", async () => {
    const session = await startSession({ fake, tempDirs, keychainService });
    for (const [index, author] of ["bot", "app", "guest", "external"].entries()) {
      fake.addReply({ rootCommentId: session.rootCommentId, secondsAfterStart: index + 1, author, body: `From ${author}` });
    }
    const memberReply = fake.addReply({ rootCommentId: session.rootCommentId, secondsAfterStart: 5, body: "From a member" });
    const watcher = startWatcher({ watchers, dataDir: session.dataDir, sessionId: session.sessionId });

    await waitFor({ isDone: () => watcher.lines.length >= 1, description: "the member reply reaching stdout" });
    await waitFor({
      isDone: () => fake.countRequests(session.rootCommentId) >= 3,
      description: "two polls after the member reply",
    });

    assert.equal(watcher.lines.length, 1);
    assert.ok(watcher.lines[0].includes(JSON.stringify(memberReply.body)));
  });

  test("delivers bot, integration, guest and external replies, labelled, when includeBotsAndGuests is on", async () => {
    const session = await startSession({ fake, tempDirs, keychainService, configOverrides: { includeBotsAndGuests: true } });
    for (const [index, author] of ["bot", "app", "guest", "external"].entries()) {
      fake.addReply({ rootCommentId: session.rootCommentId, secondsAfterStart: index + 1, author, body: `From ${author}` });
    }
    const watcher = startWatcher({ watchers, dataDir: session.dataDir, sessionId: session.sessionId });

    await waitFor({ isDone: () => watcher.lines.length >= 4, description: "four non-member replies reaching stdout" });

    assert.deepEqual(
      watcher.lines.map((line) => JSON.parse(line.slice(line.lastIndexOf(': "') + 2))),
      ["From bot", "From app", "From guest", "From external"],
    );
    assert.ok(watcher.lines.every((line) => line.includes("a bot, integration or guest account")));
  });

  test("makes no requests while paused or disconnected, stays alive, and catches up after resuming", async () => {
    const session = await startSession({ fake, tempDirs, keychainService });
    fake.addReply({ rootCommentId: session.rootCommentId, secondsAfterStart: 1, body: "Before the pause" });
    const watcher = startWatcher({ watchers, dataDir: session.dataDir, sessionId: session.sessionId });
    await waitFor({ isDone: () => watcher.lines.length >= 1, description: "the reply before the pause reaching stdout" });

    const pausedReply = await changeLinkDuringNextRequest({
      fake,
      session,
      body: "Written while paused",
      secondsAfterStart: 2,
      change: () => saveLink({ dataDir: session.dataDir, link: { ...session.link, status: "paused" } }),
    });
    const requestsWhilePaused = fake.countRequests(session.rootCommentId);
    await waitForClockTicks({ fake, clock, ticks: 15 });

    assert.equal(fake.countRequests(session.rootCommentId), requestsWhilePaused);
    assert.equal(watcher.lines.length, 1);

    await saveLink({ dataDir: session.dataDir, link: session.link });
    await waitFor({ isDone: () => watcher.lines.length >= 2, description: "the reply written while paused reaching stdout" });
    assert.ok(watcher.lines[1].includes(JSON.stringify(pausedReply.body)));

    await changeLinkDuringNextRequest({
      fake,
      session,
      body: "Written after the disconnect",
      secondsAfterStart: 3,
      change: () => removeLink({ dataDir: session.dataDir, sessionId: session.sessionId }),
    });
    const requestsAfterDisconnect = fake.countRequests(session.rootCommentId);
    await waitForClockTicks({ fake, clock, ticks: 15 });

    assert.equal(fake.countRequests(session.rootCommentId), requestsAfterDisconnect);
    assert.equal(watcher.lines.length, 2);
    assert.equal(watcher.exitCode, undefined);
  });

  test("survives an HTTP 500 and delivers the reply once Linear answers again", async () => {
    const session = await startSession({ fake, tempDirs, keychainService });
    const reply = fake.addReply({ rootCommentId: session.rootCommentId, secondsAfterStart: 1, body: "After the outage" });
    fake.failures.set(session.rootCommentId, 2);
    const watcher = startWatcher({ watchers, dataDir: session.dataDir, sessionId: session.sessionId });

    await waitFor({ isDone: () => watcher.lines.length >= 1, description: "the reply reaching stdout after the outage" });

    assert.equal(fake.countRequests(session.rootCommentId) >= 3, true);
    assert.equal(watcher.lines.length, 1);
    assert.ok(watcher.lines[0].includes(JSON.stringify(reply.body)));
    assert.match(watcher.stderr, /HTTP 500/);
    assert.ok(!watcher.stderr.includes("fake-outage-body"));
    assert.equal(watcher.stderr.trim().split("\n").length, 2);
    assert.equal(watcher.exitCode, undefined);
  });

  test("asks for sign-in once while no token is stored, and again only after a poll has succeeded", async () => {
    const session = await startSession({ fake, tempDirs, keychainService: emptyKeychainService });
    const reply = fake.addReply({ rootCommentId: session.rootCommentId, secondsAfterStart: 1, body: "Anyone there?" });
    const watcher = startWatcher({ watchers, dataDir: session.dataDir, sessionId: session.sessionId });

    await waitFor({ isDone: () => watcher.lines.length >= 1, description: "the sign-in notice reaching stdout" });
    await waitForClockTicks({ fake, clock, ticks: 10 });

    assert.equal(watcher.lines.length, 1);
    assert.ok(watcher.lines[0].startsWith(INBOUND_MARKER));
    assert.match(watcher.lines[0], /sign-in is needed again before replies on ENG-\d+ can arrive/);
    assert.ok(watcher.lines[0].includes("/linear-multiplayer:sign-in"));
    assert.equal(fake.countRequests(session.rootCommentId), 0);

    const config = { keychainService: emptyKeychainService, clientId: CLIENT_ID };
    await saveTokens({
      actor: "user",
      config,
      tokens: { accessToken, refreshToken: "dummy-refresh", expiresAt: Date.now() + 365 * 24 * 3_600_000 },
    });
    await waitFor({ isDone: () => watcher.lines.length >= 2, description: "the reply reaching stdout after sign-in" });
    assert.ok(watcher.lines[1].includes(JSON.stringify(reply.body)));

    await deleteTokens({ actor: "user", config });
    await waitFor({ isDone: () => watcher.lines.length >= 3, description: "a second sign-in notice reaching stdout" });
    await waitForClockTicks({ fake, clock, ticks: 10 });

    assert.equal(watcher.lines.length, 3);
    assert.match(watcher.lines[2], /sign-in is needed again/);
  });

  test("a second watcher for the same session stays silent until the first one dies", async () => {
    const session = await startSession({ fake, tempDirs, keychainService });
    const first = startWatcher({ watchers, dataDir: session.dataDir, sessionId: session.sessionId });
    await waitFor({ isDone: () => fake.countRequests(session.rootCommentId) > 0, description: "the first watcher polling" });
    const second = startWatcher({ watchers, dataDir: session.dataDir, sessionId: session.sessionId });

    const firstReply = fake.addReply({ rootCommentId: session.rootCommentId, secondsAfterStart: 1, body: "For the first watcher" });
    await waitFor({ isDone: () => first.lines.length >= 1, description: "the first watcher delivering the reply" });
    await waitForClockTicks({ fake, clock, ticks: 15 });

    assert.ok(first.lines[0].includes(JSON.stringify(firstReply.body)));
    assert.deepEqual(second.lines, []);
    assert.equal(await findLiveWatcherPid({ dataDir: session.dataDir, sessionId: session.sessionId }), first.child.pid);

    first.child.kill();
    await waitFor({ isDone: () => first.exitCode !== undefined, description: "the first watcher exiting" });
    const secondReply = fake.addReply({ rootCommentId: session.rootCommentId, secondsAfterStart: 2, body: "For the second watcher" });
    await waitFor({ isDone: () => second.lines.length >= 1, description: "the second watcher taking over" });

    assert.equal(second.lines.length, 1);
    assert.ok(second.lines[0].includes(JSON.stringify(secondReply.body)));
    assert.equal(await findLiveWatcherPid({ dataDir: session.dataDir, sessionId: session.sessionId }), second.child.pid);
  });
});

/** Creates a data directory pointed at the fake Linear with a session link (saved unless `isLinked` is false) and a fresh root comment. */
async function startSession({ fake, tempDirs, keychainService, isLinked = true, configOverrides = {} }) {
  const dataDir = await mkdtemp(join(tmpdir(), "claude-linear-multiplayer-watch-"));
  tempDirs.push(dataDir);
  await writeFile(
    join(dataDir, "config.json"),
    JSON.stringify({ apiUrl: fake.url, keychainService, clientId: CLIENT_ID, pollIntervalSeconds: 0.1, ...configOverrides }),
  );
  const sessionId = `session-${randomBytes(6).toString("hex")}`;
  const link = {
    sessionId,
    status: "connected",
    issue: { id: randomUUID(), identifier: `ENG-${Math.floor(Math.random() * 9000) + 1000}`, title: "Test", url: "https://linear.example/i" },
    rootCommentId: randomUUID(),
    sessionTitle: "Test session",
    gitBranch: "test",
    connectedAt: fake.startedAt,
  };
  if (isLinked) {
    await saveLink({ dataDir, link });
  }
  return { dataDir, sessionId, link, rootCommentId: link.rootCommentId };
}

/** Starts the watcher script as a child process with no session id in its environment unless `isSessionInEnv` puts it there. */
function startWatcher({ watchers, dataDir, sessionId, isSessionInEnv = false }) {
  const env = { ...process.env };
  delete env.CLAUDE_CODE_SESSION_ID;
  delete env.CLAUDE_PLUGIN_DATA;
  const args = [WATCHER_SCRIPT];
  if (dataDir) {
    args.push("--data-dir", dataDir);
  }
  if (sessionId && isSessionInEnv) {
    env.CLAUDE_CODE_SESSION_ID = sessionId;
  }
  if (sessionId && !isSessionInEnv) {
    args.push("--session", sessionId);
  }
  const child = spawn(process.execPath, args, { env, stdio: ["ignore", "pipe", "pipe"] });
  const watcher = { child, lines: [], stderr: "", exitCode: undefined };
  createInterface({ input: child.stdout }).on("line", (line) => {
    watcher.lines.push(line);
    changes.emit("change");
  });
  child.stderr.setEncoding("utf8").on("data", (chunk) => {
    watcher.stderr += chunk;
    changes.emit("change");
  });
  child.on("exit", (code) => {
    watcher.exitCode = code;
    changes.emit("change");
  });
  watchers.push(watcher);
  return watcher;
}

/** Kills every watcher still running and waits for each to exit. */
async function stopWatchers(watchers) {
  await Promise.all(
    watchers.map(async (watcher) => {
      if (watcher.exitCode !== undefined) {
        return;
      }
      const exiting = once(watcher.child, "exit");
      watcher.child.kill();
      await exiting;
    }),
  );
  watchers.length = 0;
}

/** Changes the session link while the watcher's next request is in flight, answering it with a new reply the watcher must drop. */
async function changeLinkDuringNextRequest({ fake, session, body, secondsAfterStart, change }) {
  let reply;
  const changed = new Promise((resolve) => {
    fake.beforeAnswer.set(session.rootCommentId, async () => {
      fake.beforeAnswer.delete(session.rootCommentId);
      await change();
      reply = fake.addReply({ rootCommentId: session.rootCommentId, secondsAfterStart, body });
      resolve();
    });
  });
  await changed;
  return reply;
}

/** Waits until the always-connected clock watcher has polled `ticks` more times, as a measure of watcher loop progress. */
async function waitForClockTicks({ fake, clock, ticks }) {
  const target = fake.countRequests(clock.rootCommentId) + ticks;
  await waitFor({
    isDone: () => fake.countRequests(clock.rootCommentId) >= target,
    description: `${ticks} polls by the clock watcher`,
  });
}

/** Resolves once `isDone` holds, re-checking on every watcher output, exit and fake-server request. */
function waitFor({ isDone, description, timeoutMs = 15_000 }) {
  return new Promise((resolve, reject) => {
    const check = () => {
      if (isDone()) {
        stop();
        resolve();
      }
    };
    const timer = setTimeout(() => {
      stop();
      reject(new Error(`Timed out after ${timeoutMs} ms waiting for ${description}.`));
    }, timeoutMs);
    const stop = () => {
      clearTimeout(timer);
      changes.off("change", check);
    };
    changes.on("change", check);
    check();
  });
}

/** Starts a local stand-in for Linear's GraphQL thread-replies query that records every request per root comment. */
async function startFakeLinear() {
  const startedMs = Date.parse("2026-12-10T12:00:00.000Z");
  const replies = new Map();
  const requests = new Map();
  const server = createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) {
      body += chunk;
    }
    const { variables } = JSON.parse(body);
    const rootCommentId = variables.rootCommentId;
    requests.set(rootCommentId, [
      ...(requests.get(rootCommentId) ?? []),
      { since: variables.filter.createdAt.gt, authorization: request.headers.authorization },
    ]);
    changes.emit("change");
    if ((fake.failures.get(rootCommentId) ?? 0) > 0) {
      fake.failures.set(rootCommentId, fake.failures.get(rootCommentId) - 1);
      response.writeHead(500, { "content-type": "text/plain" }).end("fake-outage-body");
      return;
    }
    await fake.beforeAnswer.get(rootCommentId)?.();
    const nodes = (replies.get(rootCommentId) ?? [])
      .filter((reply) => Date.parse(reply.createdAt) > Date.parse(variables.filter.createdAt.gt))
      .map((reply) => ({
        id: reply.id,
        body: reply.body,
        createdAt: reply.createdAt,
        url: `https://linear.example/comment/${reply.id}`,
        user: {
          member: { name: "Ada Lovelace", guest: false, app: false },
          guest: { name: "Guest Gail", guest: true, app: false },
          app: { name: "Integration App", guest: false, app: true },
        }[reply.author] ?? null,
        botActor: reply.author === "bot" ? { name: "Bot Bob" } : null,
        externalUser: reply.author === "external" ? { name: "External Eve" } : null,
      }));
    response.writeHead(200, { "content-type": "application/json" }).end(
      JSON.stringify({
        data: { comment: { children: { nodes, pageInfo: { hasNextPage: false, endCursor: null } } } },
      }),
    );
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const fake = {
    url: `http://127.0.0.1:${server.address().port}/graphql`,
    startedAt: new Date(startedMs).toISOString(),
    failures: new Map(),
    beforeAnswer: new Map(),
    addReply({ rootCommentId, secondsAfterStart, body, author = "member" }) {
      const reply = { id: randomUUID(), body, author, createdAt: new Date(startedMs + secondsAfterStart * 1000).toISOString() };
      replies.set(rootCommentId, [...(replies.get(rootCommentId) ?? []), reply]);
      return reply;
    },
    findRequests(rootCommentId) {
      return requests.get(rootCommentId) ?? [];
    },
    countRequests(rootCommentId) {
      return fake.findRequests(rootCommentId).length;
    },
    async close() {
      server.closeAllConnections();
      server.close();
      await once(server, "close");
    },
  };
  return fake;
}
