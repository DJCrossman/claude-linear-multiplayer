import { execFile } from "node:child_process";
import { promisify } from "node:util";

const SECURITY = "/usr/bin/security";

const KEYCHAIN_ITEM_NOT_FOUND = 44;

/** Reads the stored Linear tokens `{ accessToken, refreshToken, expiresAt }` from the OS keychain, or null when none are stored. */
export async function loadTokens({ config }) {
  assertKeychainSupported();
  let stored;
  try {
    const { stdout } = await promisify(execFile)(SECURITY, [
      "find-generic-password",
      "-s",
      config.keychainService,
      "-a",
      `linear:${config.clientId}`,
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

/** Stores the Linear tokens in the OS keychain, replacing any stored before; the secret travels on stdin, never in argv. */
export async function saveTokens({ config, tokens }) {
  assertKeychainSupported();
  const account = `linear:${config.clientId}`;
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

/** Removes the stored Linear tokens from the OS keychain; does nothing when none are stored. */
export async function deleteTokens({ config }) {
  assertKeychainSupported();
  try {
    await promisify(execFile)(SECURITY, [
      "delete-generic-password",
      "-s",
      config.keychainService,
      "-a",
      `linear:${config.clientId}`,
    ]);
  } catch (error) {
    if (error.code === KEYCHAIN_ITEM_NOT_FOUND) {
      return;
    }
    throw new Error(`Removing the Linear sign-in from the keychain failed (security exited with ${error.code}).`);
  }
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
