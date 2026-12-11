import { parseArgs } from "node:util";
import { loadConfig } from "../lib/config.mjs";
import { getAccessToken, SignInRequiredError, signIn } from "../lib/linear-auth.mjs";
import { loadWorkspace } from "../lib/linear-client.mjs";
import { deleteTokens } from "../lib/token-store.mjs";

try {
  const { values } = parseArgs({ options: { "data-dir": { type: "string" }, app: { type: "boolean" } } });
  const dataDir = values["data-dir"] ?? process.env.CLAUDE_PLUGIN_DATA;
  if (!dataDir) {
    throw new Error("Pass --data-dir <dir> or set CLAUDE_PLUGIN_DATA.");
  }
  const config = await loadConfig({ dataDir });
  if (values.app) {
    await signInAsApp({ config, dataDir });
  } else {
    await signIn({ config, dataDir, actor: "user" });
    console.log("Signed in to Linear; the tokens are in the keychain.");
  }
} catch (error) {
  console.error(`Sign-in failed: ${error.message}`);
  process.exitCode = 1;
}

/**
 * Signs the Claude Multiplayer app in, so Claude's comments show as the app, and keeps that sign-in only when it belongs to
 * the same workspace as the developer's own sign-in, which has to come first.
 */
async function signInAsApp({ config, dataDir }) {
  let userAccessToken;
  try {
    userAccessToken = await getAccessToken({ config, dataDir, actor: "user" });
  } catch (error) {
    if (error instanceof SignInRequiredError) {
      throw new Error("Run the plain sign-in (/linear-multiplayer:sign-in) first; the app sign-in comes after it.");
    }
    throw error;
  }
  console.log("Only a workspace admin can approve the app sign-in on Linear's consent screen.");
  await signIn({ config, dataDir, actor: "app" });
  try {
    const userWorkspace = await loadWorkspace({ config, accessToken: userAccessToken });
    const appWorkspace = await loadWorkspace({
      config,
      accessToken: await getAccessToken({ config, dataDir, actor: "app" }),
    });
    if (appWorkspace.id !== userWorkspace.id) {
      throw new Error(
        `the app was approved in workspace ${JSON.stringify(appWorkspace.name.slice(0, 120))}, but you are signed in to ${JSON.stringify(userWorkspace.name.slice(0, 120))}, so the app sign-in was not kept. Run it again and pick ${JSON.stringify(userWorkspace.name.slice(0, 120))}.`,
      );
    }
  } catch (error) {
    await deleteTokens({ config, actor: "app" });
    throw error;
  }
  console.log("Signed the Claude Multiplayer app in to Linear; Claude's comments now show as the app.");
}
