import { parseArgs } from "node:util";
import { loadConfig } from "../lib/config.mjs";
import { signIn } from "../lib/linear-auth.mjs";

try {
  const { values } = parseArgs({ options: { "data-dir": { type: "string" } } });
  const dataDir = values["data-dir"] ?? process.env.CLAUDE_PLUGIN_DATA;
  if (!dataDir) {
    throw new Error("Pass --data-dir <dir> or set CLAUDE_PLUGIN_DATA.");
  }
  await signIn({ config: await loadConfig({ dataDir }), dataDir });
  console.log("Signed in to Linear; the tokens are in the keychain.");
} catch (error) {
  console.error(`Sign-in failed: ${error.message}`);
  process.exitCode = 1;
}
