import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, rm, utimes } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, beforeEach, describe, test } from "node:test";
import { getAccessToken, SignInRequiredError, signIn } from "../lib/linear-auth.mjs";
import { deleteTokens, loadTokens, saveTokens } from "../lib/token-store.mjs";

describe("Linear sign-in", { skip: process.platform !== "darwin" && "the keychain store is macOS only" }, () => {
  const usedConfigs = [];
  let fake;
  let dataDir;

  before(async () => {
    fake = await startFakeLinear();
    dataDir = await mkdtemp(join(tmpdir(), "claude-linear-multiplayer-auth-"));
  });

  beforeEach(() => fake.reset());

  after(async () => {
    await Promise.all(
      usedConfigs.flatMap((config) => [deleteTokens({ actor: "user", config }), deleteTokens({ actor: "app", config })]),
    );
    await fake.close();
    await rm(dataDir, { recursive: true, force: true });
  });

  test("signs in with PKCE and no client secret, and stores the tokens in the keychain", async () => {
    const config = await buildConfig({ fake, usedConfigs });
    let page;

    await signIn({
      actor: "user",
      config,
      dataDir,
      openUrl: async (url) => {
        page = await (await fetch(url)).text();
      },
    });

    const [authorize] = fake.authorizeRequests;
    assert.equal(authorize.get("client_id"), config.clientId);
    assert.equal(authorize.get("redirect_uri"), `http://localhost:${config.callbackPort}/callback`);
    assert.equal(authorize.get("response_type"), "code");
    assert.equal(authorize.get("scope"), "read,comments:create");
    assert.equal(authorize.get("code_challenge_method"), "S256");
    assert.ok(authorize.get("state").length >= 16);
    assert.equal(authorize.has("client_secret"), false);
    assert.equal(authorize.has("actor"), false);

    const [exchange] = fake.tokenRequests;
    assert.equal(exchange.contentType, "application/x-www-form-urlencoded");
    assert.equal(exchange.form.get("grant_type"), "authorization_code");
    assert.equal(exchange.form.get("code"), "auth-code");
    assert.equal(exchange.form.get("redirect_uri"), authorize.get("redirect_uri"));
    assert.equal(exchange.form.get("client_id"), config.clientId);
    assert.equal(exchange.form.has("client_secret"), false);
    assert.equal(
      createHash("sha256").update(exchange.form.get("code_verifier")).digest("base64url"),
      authorize.get("code_challenge"),
    );

    assert.match(page, /Signed in\. You can close this tab\./);
    const stored = await loadTokens({ actor: "user", config });
    assert.equal(stored.accessToken, "access-1");
    assert.equal(stored.refreshToken, "refresh-1");
    assert.ok(Math.abs(stored.expiresAt - (Date.now() + 86_399_000)) < 60_000);
  });

  test("answers a callback with the wrong state with 400 and keeps waiting for the real redirect", async () => {
    const config = await buildConfig({ fake, usedConfigs });
    let forged;
    let page;

    await signIn({
      actor: "user",
      config,
      dataDir,
      openUrl: async (url) => {
        forged = await fetch(`http://localhost:${config.callbackPort}/callback?code=planted-code&state=forged`);
        page = await (await fetch(url)).text();
      },
    });

    assert.equal(forged.status, 400);
    assert.match(await forged.text(), /Sign-in failed\. Return to the terminal for details\./);
    assert.match(page, /Signed in\. You can close this tab\./);
    assert.equal(fake.tokenRequests.length, 1);
    assert.equal(fake.tokenRequests[0].form.get("code"), "auth-code");
    assert.equal((await loadTokens({ actor: "user", config })).accessToken, "access-1");
  });

  test("returns the stored access token while it is fresh", async () => {
    const config = await buildConfig({ fake, usedConfigs });
    await saveTokens({
      actor: "user",
      config,
      tokens: { accessToken: "fresh", refreshToken: "refresh-0", expiresAt: Date.now() + 3_600_000 },
    });

    assert.equal(await getAccessToken({ actor: "user", config, dataDir }), "fresh");
    assert.equal(fake.tokenRequests.length, 0);
  });

  test("refreshes an expiring token and stores the rotated pair", async () => {
    const config = await buildConfig({ fake, usedConfigs });
    await saveTokens({ actor: "user", config, tokens: { accessToken: "old", refreshToken: "refresh-0", expiresAt: Date.now() + 30_000 } });

    assert.equal(await getAccessToken({ actor: "user", config, dataDir }), "access-1");

    const [refresh] = fake.tokenRequests;
    assert.equal(refresh.form.get("grant_type"), "refresh_token");
    assert.equal(refresh.form.get("refresh_token"), "refresh-0");
    assert.equal(refresh.form.get("client_id"), config.clientId);
    assert.equal(refresh.form.has("client_secret"), false);
    const stored = await loadTokens({ actor: "user", config });
    assert.equal(stored.accessToken, "access-1");
    assert.equal(stored.refreshToken, "refresh-1");
  });

  test("runs one refresh when two callers race for an expired token", async () => {
    const config = await buildConfig({ fake, usedConfigs });
    await saveTokens({ actor: "user", config, tokens: { accessToken: "old", refreshToken: "refresh-0", expiresAt: Date.now() - 1 } });

    const tokens = await Promise.all([getAccessToken({ actor: "user", config, dataDir }), getAccessToken({ actor: "user", config, dataDir })]);

    assert.deepEqual(tokens, ["access-1", "access-1"]);
    assert.equal(fake.tokenRequests.filter(({ form }) => form.get("grant_type") === "refresh_token").length, 1);
  });

  test("takes over a refresh lock abandoned by a dead process", async () => {
    const config = await buildConfig({ fake, usedConfigs });
    await saveTokens({ actor: "user", config, tokens: { accessToken: "old", refreshToken: "refresh-0", expiresAt: Date.now() - 1 } });
    const lockDir = join(dataDir, "auth.lock");
    await mkdir(lockDir);
    const longAgo = new Date(Date.now() - 60_000);
    await utimes(lockDir, longAgo, longAgo);

    assert.equal(await getAccessToken({ actor: "user", config, dataDir }), "access-1");
  });

  test("clears the keychain and asks to sign in again when Linear rejects the refresh token", async () => {
    const config = await buildConfig({ fake, usedConfigs });
    await saveTokens({ actor: "user", config, tokens: { accessToken: "old", refreshToken: "revoked", expiresAt: Date.now() - 1 } });
    fake.rejectRefresh = true;

    await assert.rejects(getAccessToken({ actor: "user", config, dataDir }), (error) => {
      assert.ok(error instanceof SignInRequiredError);
      assert.equal(error.code, "SIGN_IN_REQUIRED");
      return true;
    });

    assert.equal(await loadTokens({ actor: "user", config }), null);
  });

  test("keeps the tokens when the token endpoint cannot be reached", async () => {
    const config = { ...(await buildConfig({ fake, usedConfigs })), tokenUrl: `http://127.0.0.1:${await findFreePort()}/token` };
    await saveTokens({ actor: "user", config, tokens: { accessToken: "old", refreshToken: "refresh-0", expiresAt: Date.now() - 1 } });

    await assert.rejects(getAccessToken({ actor: "user", config, dataDir }), (error) => !(error instanceof SignInRequiredError));

    assert.equal((await loadTokens({ actor: "user", config })).refreshToken, "refresh-0");
  });

  test("signs the app in with actor=app and keeps its tokens apart from the developer's", async () => {
    const config = await buildConfig({ fake, usedConfigs });

    await signIn({
      config,
      dataDir,
      actor: "app",
      openUrl: async (url) => {
        await fetch(url);
      },
    });

    assert.equal(fake.authorizeRequests[0].get("actor"), "app");
    assert.equal(fake.tokenRequests[0].form.has("client_secret"), false);
    assert.equal((await loadTokens({ actor: "app", config })).accessToken, "access-1");
    assert.equal(await loadTokens({ actor: "user", config }), null);
  });

  test("refreshes the app sign-in while the developer's refresh lock is held", { timeout: 10_000 }, async () => {
    const config = await buildConfig({ fake, usedConfigs });
    await saveTokens({ actor: "app", config, tokens: { accessToken: "old", refreshToken: "refresh-0", expiresAt: Date.now() - 1 } });
    await mkdir(join(dataDir, "auth.lock"));

    const accessToken = await getAccessToken({ actor: "app", config, dataDir });
    await rm(join(dataDir, "auth.lock"), { recursive: true, force: true });

    assert.equal(accessToken, "access-1");
    assert.equal((await loadTokens({ actor: "app", config })).refreshToken, "refresh-1");
  });

  test("asks to sign in when nothing is stored", async () => {
    const config = await buildConfig({ fake, usedConfigs });

    await assert.rejects(getAccessToken({ actor: "user", config, dataDir }), SignInRequiredError);
  });
});

/** Builds a config pointed at the fake Linear, with a throwaway keychain service and a free callback port. */
async function buildConfig({ fake, usedConfigs }) {
  const config = {
    clientId: "test-client",
    callbackPort: await findFreePort(),
    scopes: ["read", "comments:create"],
    authorizeUrl: `${fake.url}/authorize`,
    tokenUrl: `${fake.url}/token`,
    keychainService: `claude-linear-multiplayer-test-${randomBytes(6).toString("hex")}`,
  };
  usedConfigs.push(config);
  return config;
}

/** Starts a local stand-in for Linear's authorize and token endpoints that records every request it gets. */
async function startFakeLinear() {
  const server = createServer(async (request, response) => {
    const url = new URL(request.url, "http://127.0.0.1");
    if (url.pathname === "/authorize") {
      fake.authorizeRequests.push(url.searchParams);
      const redirect = new URL(url.searchParams.get("redirect_uri"));
      redirect.searchParams.set("code", "auth-code");
      redirect.searchParams.set("state", url.searchParams.get("state"));
      response.writeHead(302, { location: redirect.toString() }).end();
      return;
    }
    let body = "";
    for await (const chunk of request) {
      body += chunk;
    }
    const form = new URLSearchParams(body);
    fake.tokenRequests.push({ contentType: request.headers["content-type"], form });
    if (fake.rejectRefresh && form.get("grant_type") === "refresh_token") {
      response.writeHead(400, { "content-type": "application/json" }).end(JSON.stringify({ error: "invalid_grant" }));
      return;
    }
    fake.issued += 1;
    response.writeHead(200, { "content-type": "application/json" }).end(
      JSON.stringify({
        access_token: `access-${fake.issued}`,
        refresh_token: `refresh-${fake.issued}`,
        token_type: "Bearer",
        expires_in: 86_399,
        scope: "read comments:create",
      }),
    );
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const fake = {
    url: `http://127.0.0.1:${server.address().port}`,
    reset() {
      Object.assign(fake, { authorizeRequests: [], tokenRequests: [], issued: 0, rejectRefresh: false });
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

/** Finds a loopback port that nothing listens on right now. */
async function findFreePort() {
  const server = createServer().listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address();
  server.close();
  await once(server, "close");
  return port;
}
