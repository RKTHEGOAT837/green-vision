/* The Green Vision account API (the Cloudflare Worker in worker/src/index.js),
   the same one the desktop app uses. */
import Constants from "expo-constants";
import { Platform } from "react-native";

export const API_BASE: string = String(
  (Constants.expoConfig?.extra as any)?.apiBase || "https://green-vision-api.greenvision-rk.workers.dev"
).replace(/\/+$/, "");

export interface ApiResult<T = any> { status: number; j: T | null }

let onUnauthorized: (() => void) | null = null;
export const setUnauthorizedHandler = (f: (() => void) | null) => { onUnauthorized = f; };

export async function api<T = any>(path: string, opts: { method?: string; body?: any; session?: string | null; timeoutMs?: number } = {}): Promise<ApiResult<T>> {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), opts.timeoutMs ?? 20000);
  try {
    /* X-GV-Client only from the native apps: in a browser (the iPhone web
       app) a custom header needs the Worker's CORS preflight to name it,
       and the deployed Worker did not, so every call failed before it was
       made. The native apps are not subject to CORS. */
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (Platform.OS !== "web") headers["X-GV-Client"] = "mobile";
    if (opts.session) headers.Authorization = "Bearer " + opts.session;
    const r = await fetch(API_BASE + path, {
      method: opts.method || "GET", headers, signal: ctl.signal,
      body: opts.body ? JSON.stringify(opts.body) : undefined
    });
    let j: any = null;
    try { j = await r.json(); } catch {}
    // 401 means the session ended (sign in again); 403 is a different fact
    // (revoked, or the kit not activated) and must not sign the person out.
    if (r.status === 401 && opts.session && onUnauthorized) onUnauthorized();
    return { status: r.status, j };
  } catch {
    return { status: 0, j: null };
  } finally {
    clearTimeout(timer);
  }
}

/** The Hub on the same Wi-Fi: GET http://<lan_ip>/api/devices with its LAN
    token (field-kit/src/hub/main.cpp webDevices). Short timeout: off that
    network the address simply does not answer. */
export async function lanDevices(ip: string, token: string): Promise<any | null> {
  if (!/^(10\.\d{1,3}|192\.168|172\.(1[6-9]|2\d|3[01]))\.\d{1,3}\.\d{1,3}$/.test(ip) || !/^[0-9a-f]{32}$/.test(token)) return null;
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 2500);
  try {
    const r = await fetch("http://" + ip + "/api/devices", { headers: { "X-GV-Token": token }, signal: ctl.signal });
    if (!r.ok) return null;
    const j = await r.json();
    return j && Array.isArray(j.list) ? j : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}
