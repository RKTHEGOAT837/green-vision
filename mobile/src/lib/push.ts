/* Push alerts. The Worker checks every account's kit every 5 minutes and
   sends an Expo push when something crosses the Hub's own thresholds
   (dust > 60, WBGT > 31, soil < 20 %, battery < 3.4 V) or a Hub stops
   checking in (worker/src/push.js). This file asks for permission, gets
   the phone's Expo push token and gives it to the account. */
import { Platform } from "react-native";
import * as Notifications from "expo-notifications";
import * as Device from "expo-device";
import Constants from "expo-constants";
import { api } from "./api";

export const ALERT_CHANNEL = "alerts";

Notifications.setNotificationHandler({
  handleNotification: async () => ({ shouldShowBanner: true, shouldShowList: true, shouldPlaySound: true, shouldSetBadge: false })
});

export const projectId = (): string =>
  (Constants as any).easConfig?.projectId || (Constants.expoConfig?.extra as any)?.eas?.projectId || "";

export type PushState =
  | { ok: true; token: string }
  | { ok: false; reason: "denied" | "no-project" | "emulator" | "error" | "server" | "web"; msg: string };

export async function ensureChannel() {
  if (Platform.OS === "android") {
    await Notifications.setNotificationChannelAsync(ALERT_CHANNEL, {
      name: "Field kit alerts",
      description: "Dust, heat stress, dry soil, low battery and a Hub going offline",
      importance: Notifications.AndroidImportance.HIGH,
      lightColor: "#0e9f6e"
    });
  }
}

export async function registerPush(session: string, ask: boolean): Promise<PushState> {
  await ensureChannel();
  let perm = await Notifications.getPermissionsAsync();
  if (!perm.granted && ask) perm = await Notifications.requestPermissionsAsync();
  if (!perm.granted) return { ok: false, reason: "denied", msg: "Notifications are off for Green Vision. Turn them on in the phone's Settings to get kit alerts." };
  const pid = projectId();
  if (!pid) return { ok: false, reason: "no-project", msg: "This build has no push service set up yet (no EAS project). Alerts still show in the Alerts tab while the app is open." };
  if (!Device.isDevice && Platform.OS === "ios") return { ok: false, reason: "emulator", msg: "The iOS simulator cannot receive push notifications." };
  let token = "";
  try {
    token = (await Notifications.getExpoPushTokenAsync({ projectId: pid })).data;
  } catch (e: any) {
    return { ok: false, reason: "error", msg: "Could not get a push token: " + String(e?.message || e).slice(0, 160) };
  }
  const tz = Intl.DateTimeFormat().resolvedOptions().timeZone || "Asia/Kolkata";
  const r = await api("/field/push", { method: "POST", session, body: { token, platform: Platform.OS, tz } });
  if (r.status === 200 || r.status === 201) return { ok: true, token };
  return { ok: false, reason: "server", msg: r.status === 403 ? "Activate the field kit first." : "The server did not take the push token (HTTP " + r.status + ")." };
}

export async function unregisterPush(session: string, token: string) {
  await api("/field/push/remove", { method: "POST", session, body: { token } });
}

export async function testPush(session: string) {
  const r = await api("/field/push/test", { method: "POST", session });
  if (r.status === 200) return (r.j && r.j.sent) ? "A test alert is on its way to " + r.j.sent + " phone" + (r.j.sent > 1 ? "s" : "") + "." : "No phone is registered for alerts yet.";
  if (r.status === 429) return "Wait a few minutes before sending another test.";
  return "The test could not be sent (HTTP " + r.status + ").";
}

/** On sign-out: take this phone's token off the account. */
export async function unregisterThisPhone(session: string) {
  try {
    const pid = projectId();
    if (pid) await unregisterPush(session, (await Notifications.getExpoPushTokenAsync({ projectId: pid })).data);
  } catch {}
}
