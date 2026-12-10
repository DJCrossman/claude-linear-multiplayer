import { setTimeout as delay } from "node:timers/promises";
import { findLiveWatcherPid } from "./session-link.mjs";

/** Whether a watcher is polling this session's thread, giving one that is still starting up `waitSeconds` to claim it. */
export async function isWatcherPollingThread({ dataDir, sessionId, waitSeconds }) {
  const deadline = Date.now() + waitSeconds * 1000;
  for (;;) {
    if ((await findLiveWatcherPid({ dataDir, sessionId })) !== null) {
      return true;
    }
    if (Date.now() >= deadline) {
      return false;
    }
    await delay(250);
  }
}
