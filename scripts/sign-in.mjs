import { parseArgs } from "node:util";
import { signInAsApp } from "../lib/app-sign-in.mjs";
import { loadConfig } from "../lib/config.mjs";
import { signIn } from "../lib/linear-auth.mjs";

try {
  const { values } = parseArgs({ options: { "data-dir": { type: "string" }, app: { type: "boolean" } } });
  const dataDir = values["data-dir"] ?? process.env.CLAUDE_PLUGIN_DATA;
  if (!dataDir) {
    throw new Error("Pass --data-dir <dir> or set CLAUDE_PLUGIN_DATA.");
  }
  const config = await loadConfig({ dataDir });
  if (values.app) {
    await signInAsApp({ config, dataDir });
    console.log("Signed the Claude Multiplayer app in to Linear; Claude's comments now show as the app.");
  } else {
    await signIn({ config, dataDir, actor: "user" });
    console.log("Signed in to Linear; the tokens are in the keychain.");
  }
} catch (error) {
  console.error(`Sign-in failed: ${error.message}`);
  process.exitCode = 1;
}
