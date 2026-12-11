import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { after, describe, test } from "node:test";
import { deleteTokens, loadTokens, saveTokens } from "../lib/token-store.mjs";

const config = {
  clientId: "test-client",
  keychainService: `claude-linear-multiplayer-test-${randomBytes(6).toString("hex")}`,
};

describe("token store", { skip: process.platform !== "darwin" && "the keychain store is macOS only" }, () => {
  after(async () => {
    await deleteTokens({ actor: "user", config });
    await deleteTokens({ actor: "app", config });
  });

  test("returns null when nothing is stored", async () => {
    assert.equal(await loadTokens({ actor: "user", config }), null);
  });

  test("round-trips tokens through the login keychain and replaces them on save", async () => {
    await saveTokens({ actor: "user", config, tokens: { accessToken: "access-1", refreshToken: "refresh-1", expiresAt: 1 } });
    await saveTokens({
      actor: "user",
      config,
      tokens: { accessToken: `access-"2' $x`, refreshToken: "r".repeat(2000), expiresAt: 1_900_000_000_000 },
    });

    assert.deepEqual(await loadTokens({ actor: "user", config }), {
      accessToken: `access-"2' $x`,
      refreshToken: "r".repeat(2000),
      expiresAt: 1_900_000_000_000,
    });
  });

  test("deletes the stored tokens, and deleting again is not an error", async () => {
    await saveTokens({ actor: "user", config, tokens: { accessToken: "a", refreshToken: "r", expiresAt: 1 } });

    await deleteTokens({ actor: "user", config });
    await deleteTokens({ actor: "user", config });

    assert.equal(await loadTokens({ actor: "user", config }), null);
  });

  test("keeps the app sign-in under its own keychain account, next to the developer's", async () => {
    await saveTokens({ actor: "user", config, tokens: { accessToken: "user-access", refreshToken: "user-refresh", expiresAt: 1 } });
    await saveTokens({ actor: "app", config, tokens: { accessToken: "app-access", refreshToken: "app-refresh", expiresAt: 2 } });

    await deleteTokens({ actor: "app", config });

    assert.equal(await loadTokens({ actor: "app", config }), null);
    assert.deepEqual(await loadTokens({ actor: "user", config }), {
      accessToken: "user-access",
      refreshToken: "user-refresh",
      expiresAt: 1,
    });
  });
});
