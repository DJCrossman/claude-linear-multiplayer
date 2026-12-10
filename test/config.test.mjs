import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { loadConfig } from "../lib/config.mjs";

describe("loadConfig", () => {
  const tempDirs = [];

  after(async () => {
    await Promise.all(tempDirs.map((dir) => rm(dir, { recursive: true, force: true })));
  });

  test("refuses an apiUrl on another host", async () => {
    const dataDir = await createDataDir({ settings: { apiUrl: "https://evil.example/graphql" }, tempDirs });

    await assert.rejects(loadConfig({ dataDir }), /"apiUrl" setting must be a linear\.app HTTPS address/);
  });

  test("refuses a host that only starts with api.linear.app", async () => {
    const dataDir = await createDataDir({ settings: { tokenUrl: "https://api.linear.app.evil.example/oauth/token" }, tempDirs });

    await assert.rejects(loadConfig({ dataDir }), /"tokenUrl" setting must be a linear\.app HTTPS address/);
  });

  test("refuses Linear's own host over plain http", async () => {
    const dataDir = await createDataDir({ settings: { apiUrl: "http://api.linear.app/graphql" }, tempDirs });

    await assert.rejects(loadConfig({ dataDir }), /"apiUrl" setting must be a linear\.app HTTPS address/);
  });

  test("accepts a loopback http address for a local stand-in for Linear", async () => {
    const settings = {
      authorizeUrl: "http://localhost:51234/authorize",
      tokenUrl: "http://127.0.0.1:51234/token",
      apiUrl: "http://[::1]:51234/graphql",
    };
    const dataDir = await createDataDir({ settings, tempDirs });

    const config = await loadConfig({ dataDir });

    assert.equal(config.apiUrl, settings.apiUrl);
    assert.equal(config.tokenUrl, settings.tokenUrl);
    assert.equal(config.authorizeUrl, settings.authorizeUrl);
  });
});

/** Creates a plugin data directory holding a `config.json` with the given settings. */
async function createDataDir({ settings, tempDirs }) {
  const dataDir = await mkdtemp(join(tmpdir(), "multiplayer-config-"));
  tempDirs.push(dataDir);
  await writeFile(join(dataDir, "config.json"), JSON.stringify(settings));
  return dataDir;
}
