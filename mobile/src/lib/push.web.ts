/* The iPhone web app has no push alerts yet: Web Push would need the Worker
   to send to Apple's web push service as well as Expo's, which means a
   Worker change and deploy. Alerts still show in the Alerts tab. */
import { api } from "./api";

export const ALERT_CHANNEL = "alerts";
export const projectId = (): string => "";
export type PushState =
  | { ok: true; token: string }
  | { ok: false; reason: "denied" | "no-project" | "emulator" | "error" | "server" | "web"; msg: string };

const MSG = "Push alerts aren't available in the iPhone web app yet. Current alerts show here whenever you open the app; the Android app can send them to your phone.";
export async function ensureChannel() {}
export async function registerPush(_session: string, _ask: boolean): Promise<PushState> { return { ok: false, reason: "web", msg: MSG }; }
export async function unregisterPush(session: string, token: string) { await api("/field/push/remove", { method: "POST", session, body: { token } }); }
export async function unregisterThisPhone(_session: string) {}
export async function testPush(session: string) {
  const r = await api("/field/push/test", { method: "POST", session });
  if (r.status === 200) return (r.j && r.j.sent) ? "A test alert is on its way to " + r.j.sent + " phone" + (r.j.sent > 1 ? "s" : "") + "." : "No phone is registered for alerts yet.";
  return "The test could not be sent (HTTP " + r.status + ").";
}
