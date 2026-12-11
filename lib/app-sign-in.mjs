import { getAccessToken, SignInRequiredError, signIn } from "./linear-auth.mjs";
import { loadWorkspace } from "./linear-client.mjs";
import { deleteTokens } from "./token-store.mjs";

/**
 * Signs the Claude Multiplayer app in, so Claude's comments post as the app, and keeps that sign-in only when it belongs to
 * the same workspace as the developer's own sign-in, which has to come first.
 */
export async function signInAsApp({ config, dataDir }) {
  let userAccessToken;
  try {
    userAccessToken = await getAccessToken({ config, dataDir, actor: "user" });
  } catch (error) {
    if (error instanceof SignInRequiredError) {
      throw new Error("Run the plain sign-in (/linear-multiplayer:sign-in) first; the app sign-in comes after it.");
    }
    throw error;
  }
  console.log("Opening the browser for the Claude Multiplayer app sign-in; a workspace admin has to click Authorize there.");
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
}
