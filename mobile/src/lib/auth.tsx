/* Sign-in: the same email link as the desktop app (desktop/auth.js).

   1. POST /auth/request {email, state}: the Worker emails a link.
   2. The link opens /auth/verify, a page that hands the token to the app
      as greenvision://auth?token=…&state=… . On a phone that is THIS app
      (src/app/auth.tsx catches it). Opened on a computer, the link goes to
      the desktop app instead, so the reader can also copy the link and
      paste it here (the state never leaves this phone, so the pasted link
      is tried against the states this phone asked with).
   3. POST /auth/exchange {token, state} returns a session.

   The state proves the callback belongs to a sign-in THIS copy started;
   without it any page could fire a greenvision:// link and sign the reader
   into someone else's account. */
import React, { createContext, useCallback, useContext, useEffect, useMemo, useState } from "react";
import { secureDel, secureGet, secureSet } from "./secure";
import { normKitCode } from "./kit";
import * as Crypto from "expo-crypto";
import { api, setUnauthorizedHandler } from "./api";
import { parseLink } from "./link";
export { parseLink };

export interface User { email: string; session: string; since: number; profile?: Record<string, any> }
interface Pending { state: string; email: string; issued: number }

const K_USER = "gv.user", K_PEND = "gv.pending";
const PENDING_MS = 30 * 60_000;   // links last 15 minutes; keep the state a little longer

async function readJson<T>(k: string, d: T): Promise<T> {
  try { const s = await secureGet(k); return s ? (JSON.parse(s) as T) : d; } catch { return d; }
}
const writeJson = (k: string, v: any) => secureSet(k, JSON.stringify(v));

function b64url(bytes: Uint8Array) {
  const abc = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
  let s = "";
  for (let i = 0; i < bytes.length; i += 3) {
    const n = (bytes[i] << 16) | ((bytes[i + 1] || 0) << 8) | (bytes[i + 2] || 0);
    s += abc[(n >> 18) & 63] + abc[(n >> 12) & 63] + (i + 1 < bytes.length ? abc[(n >> 6) & 63] : "") + (i + 2 < bytes.length ? abc[n & 63] : "");
  }
  return s;
}

interface AuthCtx {
  ready: boolean;
  user: User | null;
  demo: boolean;
  lastEmail: string;
  revoked: string | null;
  request: (email: string) => Promise<{ ok: boolean; msg: string }>;
  complete: (link: string) => Promise<{ ok: boolean; msg: string; needKit?: boolean }>;
  /** Signed in by email but no kit on the account yet: the app only lets
      an account in once a field kit is linked to it. */
  held: string | null;
  linkKit: (code: string) => Promise<{ ok: boolean; msg: string }>;
  dropHeld: () => void;
  signOut: () => Promise<void>;
  setDemo: (on: boolean) => void;
}
const Ctx = createContext<AuthCtx | null>(null);
export const useAuth = () => useContext(Ctx)!;

export function AuthProvider({ children }: { children: React.ReactNode }) {
  const [ready, setReady] = useState(false);
  const [user, setUser] = useState<User | null>(null);
  const [demo, setDemo] = useState(false);
  const [lastEmail, setLastEmail] = useState("");
  const [revoked, setRevoked] = useState<string | null>(null);
  const [held, setHeld] = useState<User | null>(null);

  useEffect(() => {
    (async () => {
      setUser(await readJson<User | null>(K_USER, null));
      const p = await readJson<Pending[]>(K_PEND, []);
      if (p.length) setLastEmail(p[p.length - 1].email);
      setReady(true);
    })();
  }, []);

  const signOut = useCallback(async () => {
    await secureDel(K_USER);
    await writeJson(K_PEND, []);
    setUser(null);
  }, []);

  useEffect(() => {
    setUnauthorizedHandler(() => { signOut(); });
    return () => setUnauthorizedHandler(null);
  }, [signOut]);

  const request = useCallback(async (email0: string) => {
    const email = String(email0 || "").trim().toLowerCase();
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]{2,}$/.test(email)) return { ok: false, msg: "That email address doesn't look right." };
    const state = b64url(Crypto.getRandomBytes(24));
    const now = Date.now();
    const pend = (await readJson<Pending[]>(K_PEND, [])).filter(p => now - p.issued < PENDING_MS).slice(-4);
    await writeJson(K_PEND, [...pend, { state, email, issued: now }]);
    setLastEmail(email);
    const r = await api("/auth/request", { method: "POST", body: { email, state, profile: {}, client: "mobile-app" } });
    if (r.status === 200) return { ok: true, msg: "Check your email for a sign-in link from Green Vision. It lasts 15 minutes." };
    if (r.status === 403) { setRevoked((r.j && (r.j.message || r.j.error)) || "This account's access has been withdrawn."); return { ok: false, msg: (r.j && (r.j.message || r.j.error)) || "This account's access has been withdrawn." }; }
    if (r.status === 429) return { ok: false, msg: "Too many sign-in emails. Wait a minute and try again." };
    if (r.status === 0) return { ok: false, msg: "Could not reach Green Vision. Check your internet connection." };
    return { ok: false, msg: (r.j && r.j.error) || "Sign-in failed (HTTP " + r.status + ")." };
  }, []);

  const complete = useCallback(async (link: string) => {
    const { token, state } = parseLink(link);
    if (!token) return { ok: false, msg: "That isn't a Green Vision sign-in link. Copy the whole link from the email." };
    const now = Date.now();
    const pend = (await readJson<Pending[]>(K_PEND, [])).filter(p => now - p.issued < PENDING_MS);
    // The callback names its state; a pasted email link does not, so try
    // this phone's open requests, newest first. A wrong state is refused by
    // the server before it spends the token.
    const tries = state ? pend.filter(p => p.state === state) : pend.slice().reverse();
    if (!tries.length) return { ok: false, msg: state
      ? "That link was not asked for on this phone, so it was ignored. Ask for a new link here."
      : "Ask for a sign-in link on this phone first, then paste the link from that email." };
    for (const p of tries) {
      const r = await api("/auth/exchange", { method: "POST", body: { token, state: p.state } });
      if (r.status === 200 && r.j && r.j.session) {
        const u: User = { email: r.j.email, session: r.j.session, since: Date.now(), profile: r.j.profile || {} };
        await writeJson(K_PEND, []);
        // Only accounts with a field kit get in (the app is for kit owners).
        const st = await api("/field/status", { session: u.session });
        if (st.status !== 200 || !st.j) {
          return { ok: false, msg: st.status === 0 ? "Could not reach Green Vision to check your kit. Try again with internet." : "Could not check your kit (HTTP " + st.status + "). Ask for a new link and try again." };
        }
        if (!st.j.activated) {
          setHeld(u);
          return { ok: false, needKit: true, msg: "No Green Vision field kit is linked to " + u.email + " yet. Enter the kit code from the card in the kit's box to link it, or sign in with the account your kit is linked to." };
        }
        await admit(u);
        return { ok: true, msg: "Signed in as " + u.email };
      }
      if (r.status === 403) return { ok: false, msg: (r.j && (r.j.message || r.j.error)) || "This account's access has been withdrawn." };
      if (r.status === 0) return { ok: false, msg: "Could not reach Green Vision. Check your internet connection." };
      const e = (r.j && r.j.error) || "";
      if (e === "expired") return { ok: false, msg: "That link has expired (they last 15 minutes). Ask for a new one." };
      if (e === "already used") return { ok: false, msg: "That link has already been used. Ask for a new one." };
      // state mismatch: try the next open request
    }
    return { ok: false, msg: "That link was asked for from another device or app. Ask for a new link on this phone." };
  }, []);

  async function admit(u: User) {
    await writeJson(K_USER, u);
    setHeld(null);
    setRevoked(null);
    setDemo(false);
    setUser(u);
  }

  const linkKit = useCallback(async (code: string) => {
    if (!held) return { ok: false, msg: "Sign in again first." };
    const n = normKitCode(code);
    if (!n) return { ok: false, msg: "A kit code is GV- followed by 16 letters and numbers, as printed on the card in the kit's box." };
    const r = await api("/field/activate", { method: "POST", body: { code: n }, session: held.session });
    if (r.status === 200 && r.j && r.j.activated) { await admit(held); return { ok: true, msg: "Kit linked. Welcome!" }; }
    if (r.status === 404) return { ok: false, msg: "That code is not valid. Check it against the card: the letters I, L and O and the digits 0 and 1 are never used." };
    if (r.status === 409) return { ok: false, msg: "That code already belongs to another Green Vision account. Sign in with that account instead." };
    if (r.status === 0) return { ok: false, msg: "Could not reach Green Vision. Linking the kit needs the internet." };
    return { ok: false, msg: (r.j && r.j.error) || "Linking failed (HTTP " + r.status + "). Try again in a minute." };
  }, [held]);
  const dropHeld = useCallback(() => setHeld(null), []);

  const value = useMemo(() => ({ ready, user, demo, lastEmail, revoked, request, complete, signOut, setDemo, held: held ? held.email : null, linkKit, dropHeld }),
    [ready, user, demo, lastEmail, revoked, request, complete, signOut, held, linkKit, dropHeld]);
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}
