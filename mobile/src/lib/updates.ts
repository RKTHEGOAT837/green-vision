/* Over-the-air updates (EAS Update). A build checks on launch and downloads
   in the background (checkAutomatically ON_LOAD); a downloaded update runs
   from the next launch. This also checks when the app comes back to the
   front, at most every 30 minutes, and offers a restart from Account.
   Only builds with an update server (EAS project) do any of this. */
import { useEffect } from "react";
import { AppState } from "react-native";
import * as Updates from "expo-updates";

let lastCheck = 0;
export async function checkNow(): Promise<string> {
  if (!Updates.isEnabled) return "Updates are not set up in this build (local or development build).";
  try {
    lastCheck = Date.now();
    const r = await Updates.checkForUpdateAsync();
    if (!r.isAvailable) return "You have the latest version.";
    await Updates.fetchUpdateAsync();
    return "An update has downloaded. Restart the app to use it.";
  } catch (e: any) {
    return "Could not check for updates: " + String(e?.message || e).slice(0, 120);
  }
}

export function useUpdateCheck() {
  useEffect(() => {
    if (!Updates.isEnabled || __DEV__) return;
    const sub = AppState.addEventListener("change", st => {
      if (st === "active" && Date.now() - lastCheck > 30 * 60_000) checkNow().catch(() => {});
    });
    return () => sub.remove();
  }, []);
}
