import { execFile } from "node:child_process";
import { promisify } from "node:util";

const SECURITY = "/usr/bin/security";

const KEYCHAIN_ITEM_NOT_FOUND = 44;

/** Reads the stored Linear tokens `{ accessToken, refreshToken, expiresAt }` of one sign-in (`"user"` or `"app"`) from the OS keychain, or null when none are stored. */
export async function loadTokens({ config, actor }) {
  assertKeychainSupported();
  let stored;
  try {
    const { stdout } = await promisify(execFile)(SECURITY, [
      "find-generic-password",
      "-s",
      config.keychainService,
      "-a",
      getKeychainAccount({ config, actor }),
      "-w",
    ]);
    stored = stdout.trim();
  } catch (error) {
    if (error.code === KEYCHAIN_ITEM_NOT_FOUND) {
      return null;
    }
    throw new Error(`Reading the Linear sign-in from the keychain failed (security exited with ${error.code}).`);
  }
  try {
    const { accessToken, refreshToken, expiresAt } = JSON.parse(Buffer.from(stored, "base64").toString("utf8"));
    return { accessToken, refreshToken, expiresAt };
  } catch {
    throw new Error(`The Linear sign-in stored in the keychain under "${config.keychainService}" is unreadable. Sign in again.`);
  }
}

/** Stores the Linear tokens of one sign-in in the OS keychain, replacing any stored before; the secret travels on stdin, never in argv. */
export async function saveTokens({ config, actor, tokens }) {
  assertKeychainSupported();
  const account = getKeychainAccount({ config, actor });
  if (/["\\\n]/.test(config.keychainService) || /["\\\n]/.test(account)) {
    throw new Error("The keychain service name and the client id must not contain quotes, backslashes or line breaks.");
  }
  const secret = Buffer.from(
    JSON.stringify({ accessToken: tokens.accessToken, refreshToken: tokens.refreshToken, expiresAt: tokens.expiresAt }),
  ).toString("base64");
  const adding = promisify(execFile)(SECURITY, ["-i"]);
  adding.child.stdin.end(`add-generic-password -U -s "${config.keychainService}" -a "${account}" -w "${secret}"\n`);
  try {
    await adding;
  } catch (error) {
    throw new Error(`Saving the Linear sign-in to the keychain failed (security exited with ${error.code}).`);
  }
}

/** Removes the stored Linear tokens of one sign-in from the OS keychain; does nothing when none are stored. */
export async function deleteTokens({ config, actor }) {
  assertKeychainSupported();
  try {
    await promisify(execFile)(SECURITY, [
      "delete-generic-password",
      "-s",
      config.keychainService,
      "-a",
      getKeychainAccount({ config, actor }),
    ]);
  } catch (error) {
    if (error.code === KEYCHAIN_ITEM_NOT_FOUND) {
      return;
    }
    throw new Error(`Removing the Linear sign-in from the keychain failed (security exited with ${error.code}).`);
  }
}

/** Returns the keychain account a sign-in's tokens are stored under: the developer's own sign-in, or the Claude Multiplayer app's next to it. */
function getKeychainAccount({ config, actor }) {
  if (actor === "app") {
    return `linear-app:${config.clientId}`;
  }
  if (actor === "user") {
    return `linear:${config.clientId}`;
  }
  throw new Error(`Unknown Linear sign-in "${actor}"; expected "user" or "app".`);
}

/** Throws on platforms whose credential store this plugin does not support yet, naming what that platform would need. */
function assertKeychainSupported() {
  if (process.platform === "darwin") {
    return;
  }
  const needs =
    {
      linux: "the libsecret Secret Service through `secret-tool`",
      win32: "the Windows Credential Manager",
    }[process.platform] ?? "an OS credential store";
  throw new Error(`Storing the Linear sign-in is only supported on macOS so far; on ${process.platform} it would need ${needs}.`);
}
