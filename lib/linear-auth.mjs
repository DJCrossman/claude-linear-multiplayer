import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdir, rename, rm, stat } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { deleteTokens, loadTokens, saveTokens } from "./token-store.mjs";

/** Thrown when a Linear sign-in (`actor` "user" or "app") is missing or no longer usable and has to be done again. */
export class SignInRequiredError extends Error {
  code = "SIGN_IN_REQUIRED";

  constructor({ actor }) {
    super(
      actor === "app"
        ? "The Claude Multiplayer app is not signed in to Linear. Run /linear-multiplayer:sign-in app to sign it in."
        : "Not signed in to Linear. Run /linear-multiplayer:sign-in to sign in.",
    );
    this.name = "SignInRequiredError";
  }
}

/** Thrown when Linear's token endpoint refuses a grant (HTTP 400 or 401, or `invalid_grant`). */
class GrantRejectedError extends Error {}

/**
 * Signs in to Linear in the browser (authorization code with PKCE, no client secret) and stores the tokens in the keychain:
 * as the developer (`actor` "user"), or as the Claude Multiplayer app (`actor` "app"), which a workspace admin approves.
 */
export async function signIn({ config, dataDir, actor, openUrl = openInBrowser }) {
  const verifier = randomBytes(32).toString("base64url");
  const state = randomBytes(16).toString("base64url");
  const redirectUri = `http://localhost:${config.callbackPort}/callback`;
  const authorizeUrl = new URL(config.authorizeUrl);
  authorizeUrl.search = new URLSearchParams({
    client_id: config.clientId,
    redirect_uri: redirectUri,
    response_type: "code",
    scope: config.scopes.join(","),
    state,
    code_challenge: createHash("sha256").update(verifier).digest("base64url"),
    code_challenge_method: "S256",
    prompt: "consent",
    ...(actor === "app" ? { actor: "app" } : {}),
  }).toString();

  const listener = await startCallbackListener({ port: config.callbackPort, state });
  try {
    await Promise.all([
      openUrl(authorizeUrl.toString()),
      (async () => {
        const { code, respond } = await listener.callback;
        try {
          const tokens = await exchangeForTokens({
            config,
            grant: {
              grant_type: "authorization_code",
              code,
              redirect_uri: redirectUri,
              client_id: config.clientId,
              code_verifier: verifier,
            },
          });
          await holdRefreshLock({ dataDir, actor, task: () => saveTokens({ config, actor, tokens }) });
        } catch (error) {
          await respond({ status: 500, message: "Sign-in failed. Return to the terminal for details." });
          throw error;
        }
        await respond({ status: 200, message: "Signed in. You can close this tab." });
      })(),
    ]);
  } finally {
    await listener.close();
  }
}

/** Returns a valid Linear access token of one sign-in (`"user"` or `"app"`), refreshing it (once across every process of this plugin) when it is about to expire. */
export async function getAccessToken({ config, dataDir, actor }) {
  const tokens = await loadTokens({ config, actor });
  if (!tokens) {
    throw new SignInRequiredError({ actor });
  }
  if (!isExpiringSoon(tokens)) {
    return tokens.accessToken;
  }
  return holdRefreshLock({
    dataDir,
    actor,
    task: async () => {
      const current = await loadTokens({ config, actor });
      if (!current) {
        throw new SignInRequiredError({ actor });
      }
      if (!isExpiringSoon(current)) {
        return current.accessToken;
      }
      let refreshed;
      try {
        refreshed = await exchangeForTokens({
          config,
          grant: { grant_type: "refresh_token", refresh_token: current.refreshToken, client_id: config.clientId },
        });
      } catch (error) {
        if (error instanceof GrantRejectedError) {
          await deleteTokens({ config, actor });
          throw new SignInRequiredError({ actor });
        }
        throw error;
      }
      await saveTokens({
        config,
        actor,
        tokens: { ...refreshed, refreshToken: refreshed.refreshToken ?? current.refreshToken },
      });
      return refreshed.accessToken;
    },
  });
}

/** Listens once on the loopback interfaces for the OAuth redirect and resolves `callback` with the code when `state` matches; a request with any other `state` gets a 400 and is ignored. */
async function startCallbackListener({ port, state }) {
  let settle;
  const callback = new Promise((resolve, reject) => {
    settle = { resolve, reject };
  });
  let isSettled = false;
  const responses = [];
  const timeout = setTimeout(() => {
    isSettled = true;
    settle.reject(new Error("Timed out after 5 minutes waiting for the Linear sign-in in the browser."));
  }, 5 * 60 * 1000);

  const handleRequest = (request, response) => {
    const url = new URL(request.url, "http://localhost");
    if (url.pathname !== "/callback" || isSettled) {
      response.writeHead(404, { "content-type": "text/plain; charset=utf-8" }).end("Not found");
      return;
    }
    const respond = ({ status, message }) => {
      const responding = new Promise((resolve) => {
        response.writeHead(status, { "content-type": "text/html; charset=utf-8", connection: "close" });
        response.end(
          `<!doctype html><html><head><meta charset="utf-8"><title>Sign-in</title></head><body><p>${message}</p></body></html>`,
          resolve,
        );
      });
      responses.push(responding);
      return responding;
    };
    if (url.searchParams.get("state") !== state) {
      respond({ status: 400, message: "Sign-in failed. Return to the terminal for details." });
      return;
    }
    isSettled = true;
    clearTimeout(timeout);
    const error = url.searchParams.get("error");
    if (error) {
      respond({ status: 400, message: "Sign-in was not completed. Return to the terminal for details." });
      settle.reject(new Error(`Linear did not authorize the sign-in (${error.slice(0, 100)}).`));
      return;
    }
    const code = url.searchParams.get("code");
    if (!code) {
      respond({ status: 400, message: "Sign-in failed. Return to the terminal for details." });
      settle.reject(new Error("Linear redirected back without an authorization code."));
      return;
    }
    settle.resolve({ code, respond });
  };

  const servers = [];
  const close = async () => {
    clearTimeout(timeout);
    await Promise.all(responses);
    await Promise.all(
      servers.map(async (server) => {
        const closing = once(server, "close");
        server.close();
        server.closeAllConnections();
        await closing;
      }),
    );
  };
  for (const host of ["127.0.0.1", "::1"]) {
    const server = createServer(handleRequest);
    server.listen({ port, host, exclusive: true });
    try {
      await once(server, "listening");
      servers.push(server);
    } catch (error) {
      if (host === "::1" && (error.code === "EADDRNOTAVAIL" || error.code === "EAFNOSUPPORT")) {
        continue;
      }
      await close();
      if (error.code === "EADDRINUSE") {
        throw new Error(
          `Port ${port} on localhost is busy, so the sign-in callback cannot listen there. Stop whatever uses it, or set "callbackPort" in config.json to a port registered as a redirect URI.`,
        );
      }
      throw error;
    }
  }
  return { callback, close };
}

/** Posts a grant to Linear's token endpoint and returns `{ accessToken, refreshToken, expiresAt }`; never echoes the response body. */
async function exchangeForTokens({ config, grant }) {
  const response = await fetch(config.tokenUrl, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
    body: new URLSearchParams(grant),
    signal: AbortSignal.timeout(20_000),
  });
  let body;
  try {
    body = await response.json();
  } catch {
    body = {};
  }
  const errorCode = typeof body.error === "string" && /^[a-z_]{1,64}$/.test(body.error) ? body.error : "";
  if (response.status === 400 || response.status === 401 || errorCode === "invalid_grant") {
    throw new GrantRejectedError(`Linear rejected the ${grant.grant_type} grant (HTTP ${response.status} ${errorCode}).`);
  }
  if (!response.ok || typeof body.access_token !== "string") {
    throw new Error(`Linear's token endpoint answered HTTP ${response.status} ${errorCode} without usable tokens.`);
  }
  return {
    accessToken: body.access_token,
    refreshToken: body.refresh_token,
    expiresAt: Date.now() + body.expires_in * 1000,
  };
}

/** Runs `task` while holding the sign-in's lock (`<dataDir>/auth.lock`, or `auth-app.lock` for the app), so only one process of this plugin writes or rotates those tokens at a time. */
async function holdRefreshLock({ dataDir, actor, task }) {
  await mkdir(dataDir, { recursive: true });
  const lock = join(dataDir, actor === "app" ? "auth-app.lock" : "auth.lock");
  for (;;) {
    try {
      await mkdir(lock);
      break;
    } catch (error) {
      if (error.code !== "EEXIST") {
        throw error;
      }
    }
    if (await isLockStale(lock)) {
      try {
        const abandoned = `${lock}.stale-${randomBytes(6).toString("hex")}`;
        await rename(lock, abandoned);
        await rm(abandoned, { recursive: true, force: true });
      } catch (error) {
        if (error.code !== "ENOENT") {
          throw error;
        }
      }
      continue;
    }
    await delay(50);
  }
  try {
    return await task();
  } finally {
    await rm(lock, { recursive: true, force: true });
  }
}

/** Whether a refresh lock has been held for longer than any refresh takes, meaning its holder died. */
async function isLockStale(lock) {
  try {
    return Date.now() - (await stat(lock)).mtimeMs > 30_000;
  } catch (error) {
    if (error.code === "ENOENT") {
      return false;
    }
    throw error;
  }
}

/** Whether the access token expires within the next minute and should be refreshed before use. */
function isExpiringSoon(tokens) {
  return tokens.expiresAt - Date.now() < 60_000;
}

/** Prints the sign-in URL and opens it in the system browser; a browser that fails to open leaves the printed URL to use by hand. */
async function openInBrowser(url) {
  console.log(`Open this URL to sign in to Linear:\n${url}`);
  const browser = getBrowserCommand({ platform: process.platform, url });
  if (!browser) {
    return;
  }
  const child = spawn(browser.command, browser.args, {
    detached: true,
    stdio: "ignore",
    windowsVerbatimArguments: browser.isVerbatim,
  });
  child.on("error", () => console.log("Could not open a browser; open the URL above by hand."));
  child.unref();
}

/** Returns the command that opens a URL in the default browser on this platform, or null when there is none. */
function getBrowserCommand({ platform, url }) {
  if (platform === "darwin") {
    return { command: "open", args: [url], isVerbatim: false };
  }
  if (platform === "win32") {
    return { command: "cmd", args: ["/c", "start", '""', `"${url}"`], isVerbatim: true };
  }
  if (platform === "linux") {
    return { command: "xdg-open", args: [url], isVerbatim: false };
  }
  return null;
}
