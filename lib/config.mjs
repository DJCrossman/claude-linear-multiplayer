import { readFile } from "node:fs/promises";
import { join } from "node:path";

/** Prefix of every line the watcher hands to Claude; the prompt hook uses it to recognise inbound Linear comments. */
export const INBOUND_MARKER = "[multiplayer]";

const DEFAULT_CONFIG = {
  clientId: "7a88607591c94f74b090d0f45e4664a3",
  callbackPort: 47812,
  scopes: ["read", "comments:create"],
  authorizeUrl: "https://linear.app/oauth/authorize",
  tokenUrl: "https://api.linear.app/oauth/token",
  apiUrl: "https://api.linear.app/graphql",
  keychainService: "claude-linear-multiplayer",
  pollIntervalSeconds: 20,
  includeBotsAndGuests: false,
  maxMirroredCharacters: 10000,
  maxBackfilledComments: 200,
};

/** Returns the plugin settings: the defaults, overridden by an optional `config.json` in the plugin data directory; refuses Linear addresses outside linear.app. */
export async function loadConfig({ dataDir }) {
  let config;
  try {
    config = { ...DEFAULT_CONFIG, ...JSON.parse(await readFile(join(dataDir, "config.json"), "utf8")) };
  } catch (error) {
    if (error.code !== "ENOENT") {
      throw error;
    }
    config = DEFAULT_CONFIG;
  }
  for (const setting of ["authorizeUrl", "tokenUrl", "apiUrl"]) {
    if (!isLinearAddress(config[setting])) {
      throw new Error(`The "${setting}" setting must be a linear.app HTTPS address.`);
    }
  }
  return config;
}

/** Whether a URL is Linear's own HTTPS host, or a loopback HTTP address such as a local stand-in for Linear. */
function isLinearAddress(value) {
  let url;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.protocol === "https:") {
    return url.hostname === "linear.app" || url.hostname === "api.linear.app";
  }
  return url.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
}
