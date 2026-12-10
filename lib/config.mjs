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

/** Returns the plugin settings: the defaults, overridden by an optional `config.json` in the plugin data directory. */
export async function loadConfig({ dataDir }) {
  try {
    return { ...DEFAULT_CONFIG, ...JSON.parse(await readFile(join(dataDir, "config.json"), "utf8")) };
  } catch (error) {
    if (error.code === "ENOENT") {
      return DEFAULT_CONFIG;
    }
    throw error;
  }
}
