/* Over-the-air updates (EAS Update) are compulsory: on launch and whenever
   the app comes back to the front, a waiting update is downloaded and the
   app restarts into it at once. Account → "Check for updates" does the same.
   Only builds with an update server (EAS project) do any of this. */
import { useEffect } from "react";
import { AppState } from "react-native";
import * as Updates from "expo-updates";

let lastCheck = 0;
let applying = false;

/** Downloads and applies a waiting update. Returns a message if nothing was applied. */
export async function checkNow(): Promise<string> {
  if (!Updates.isEnabled) return "Updates are not set up in this build (local or development build).";
  if (applying) return "Updating…";
  try {
    lastCheck = Date.now();
    const r = await Updates.checkForUpdateAsync();
    if (!r.isAvailable) return "You have the latest version.";
    applying = true;
    const f = await Updates.fetchUpdateAsync();
    if (f.isNew || f.isRollBackToEmbedded) { await Updates.reloadAsync(); return "Restarting…"; }
    applying = false;
    return "You have the latest version.";
  } catch (e: any) {
    applying = false;
    return "Could not check for updates: " + String(e?.message || e).slice(0, 120);
  }
}

export function useUpdateCheck() {
  useEffect(() => {
    if (!Updates.isEnabled || __DEV__) return;
    checkNow().catch(() => {});
    const sub = AppState.addEventListener("change", st => {
      if (st === "active" && Date.now() - lastCheck > 2 * 60_000) checkNow().catch(() => {});
    });
    return () => sub.remove();
  }, []);
}
