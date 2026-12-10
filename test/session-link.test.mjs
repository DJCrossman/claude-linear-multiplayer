import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import {
  claimWatcher,
  findLinkBySessionId,
  findLiveWatcherPid,
  loadCursor,
  loadPostedCommentIds,
  recordPostedComment,
  removeLink,
  saveCursor,
  saveLink,
} from "../lib/session-link.mjs";

const LINK = {
  sessionId: "8a1aeb91-abe7-4d14-b11e-7716fc6555eb",
  status: "connected",
  issue: { id: "issue-uuid", identifier: "ENG-123", title: "Fix the gate", url: "https://linear.example/ENG-123" },
  rootCommentId: "root-comment-uuid",
  sessionTitle: "Fix the gate",
  gitBranch: "fix-gate",
  connectedAt: "2026-12-10T17:00:00.000Z",
};

describe("session link", () => {
  let dataDir;

  beforeEach(async () => {
    dataDir = await mkdtemp(join(tmpdir(), "multiplayer-link-"));
  });

  afterEach(async () => {
    await rm(dataDir, { recursive: true, force: true });
  });

  it("returns null for a session that was never connected", async () => {
    assert.equal(await findLinkBySessionId({ dataDir, sessionId: LINK.sessionId }), null);
  });

  it("round-trips a saved link and leaves no temporary file behind", async () => {
    await saveLink({ dataDir, link: LINK });
    assert.deepEqual(await findLinkBySessionId({ dataDir, sessionId: LINK.sessionId }), LINK);
    assert.deepEqual(await readdir(join(dataDir, "links", LINK.sessionId)), ["link.json"]);
  });

  it("refuses a session id that could escape the links directory", async () => {
    assert.equal(await findLinkBySessionId({ dataDir, sessionId: "../outside" }), null);
    await assert.rejects(saveLink({ dataDir, link: { ...LINK, sessionId: "../outside" } }), /valid session id/);
    await assert.rejects(saveLink({ dataDir, link: { ...LINK, sessionId: undefined } }), /valid session id/);
  });

  it("remembers every comment the session posted", async () => {
    await saveLink({ dataDir, link: LINK });
    assert.deepEqual(await loadPostedCommentIds({ dataDir, sessionId: LINK.sessionId }), new Set());
    await recordPostedComment({ dataDir, sessionId: LINK.sessionId, commentId: "comment-1" });
    await recordPostedComment({ dataDir, sessionId: LINK.sessionId, commentId: "comment-2" });
    assert.deepEqual(
      await loadPostedCommentIds({ dataDir, sessionId: LINK.sessionId }),
      new Set(["comment-1", "comment-2"]),
    );
  });

  it("has no cursor before the first reply and returns the saved one afterwards", async () => {
    await saveLink({ dataDir, link: LINK });
    assert.equal(await loadCursor({ dataDir, sessionId: LINK.sessionId }), null);
    await saveCursor({ dataDir, sessionId: LINK.sessionId, cursor: "2026-12-10T17:05:00.000Z" });
    assert.equal(await loadCursor({ dataDir, sessionId: LINK.sessionId }), "2026-12-10T17:05:00.000Z");
  });

  it("lets one live watcher hold a thread and hands it over when that watcher has died", async () => {
    await saveLink({ dataDir, link: LINK });
    const otherWatcher = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
    await once(otherWatcher, "spawn");

    assert.equal(await claimWatcher({ dataDir, sessionId: LINK.sessionId, pid: otherWatcher.pid }), true);
    assert.equal(await findLiveWatcherPid({ dataDir, sessionId: LINK.sessionId }), otherWatcher.pid);
    assert.equal(await claimWatcher({ dataDir, sessionId: LINK.sessionId, pid: otherWatcher.pid }), true);
    assert.equal(await claimWatcher({ dataDir, sessionId: LINK.sessionId, pid: process.pid }), false);

    const exited = once(otherWatcher, "exit");
    otherWatcher.kill();
    await exited;

    assert.equal(await findLiveWatcherPid({ dataDir, sessionId: LINK.sessionId }), null);
    assert.equal(await claimWatcher({ dataDir, sessionId: LINK.sessionId, pid: process.pid }), true);
    assert.equal(await findLiveWatcherPid({ dataDir, sessionId: LINK.sessionId }), process.pid);
  });

  it("forgets the link, its posted comments, its cursor and its watcher on removal", async () => {
    await saveLink({ dataDir, link: LINK });
    await recordPostedComment({ dataDir, sessionId: LINK.sessionId, commentId: "comment-1" });
    await saveCursor({ dataDir, sessionId: LINK.sessionId, cursor: "2026-12-10T17:05:00.000Z" });
    await claimWatcher({ dataDir, sessionId: LINK.sessionId, pid: process.pid });

    await removeLink({ dataDir, sessionId: LINK.sessionId });

    assert.equal(await findLinkBySessionId({ dataDir, sessionId: LINK.sessionId }), null);
    assert.deepEqual(await readdir(join(dataDir, "links")), []);
  });
});
