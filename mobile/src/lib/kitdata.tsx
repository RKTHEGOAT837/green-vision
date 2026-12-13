/* The kit's data for the signed-in account: activation, Hubs and readings
   from the Worker's field routes (the ones the desktop's pullCloud uses),
   plus whatever each Hub says about itself on the same Wi-Fi.

   - /field/status       activated?
   - /field/activate     redeem the code from the kit's box
   - /field/latest?days  Hubs and readings (7 days first, then 1 day every
                         minute while the app is open, merged)
   - http://<lan_ip>/api/devices  the Hub's own view (signal, queue, modules)
   - /field/relay        passes that view on to the account (once a minute
                         per Hub), so the desktop and other phones see the
                         Hub's status even when its Wi-Fi has no internet
   - /field/state        settings shared with the desktop and other phones:
                         module names, Sapling Tag map positions, modules and
                         Hubs removed. Newest change wins, per setting.

   Readings are cached on the phone so the last known state shows offline,
   labelled with when it was fetched. */
import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { AppState } from "react-native";
import AsyncStorage from "@react-native-async-storage/async-storage";
import { api, lanDevices } from "./api";
import { useAuth } from "./auth";
import { demoKit } from "./demo";
import { type Hub, type LanInfo, type Reading, type Shared, type SharedKey, applyCut, hubCut, mergeReadings, mergeShared, normKitCode, pendingShared } from "./kit";

export interface KitStatus { known: boolean; activated: boolean; kit: string | null; since: number | null }

interface KitCtx {
  status: KitStatus;
  hubs: Hub[];
  readings: Reading[];
  lan: Record<string, { at: number; info: LanInfo }>;
  fetchedAt: number;          // last successful fetch from the account
  error: string;
  loading: boolean;
  demo: boolean;
  refresh: () => Promise<void>;
  activate: (code: string) => Promise<{ ok: boolean; msg: string }>;
  names: Record<string, string>;                         // shared with the desktop
  pos: Record<string, { lat: number; lon: number }>;     // shared with the desktop
  setShared: (k: SharedKey, v: any) => void;
}
const Ctx = createContext<KitCtx | null>(null);
export const useKit = () => useContext(Ctx)!;

const cacheKey = (email: string) => "gv.kit:" + email;
const stateKey = (email: string) => "gv.state:" + email;
const POLL_MS = 60_000, LAN_MS = 30_000, RELAY_MS = 60_000;

export function KitProvider({ children }: { children: React.ReactNode }) {
  const { user, demo } = useAuth();
  const email = user?.email || "";
  const [status, setStatus] = useState<KitStatus>({ known: false, activated: false, kit: null, since: null });
  const [hubs, setHubs] = useState<Hub[]>([]);
  const [readings, setReadings] = useState<Reading[]>([]);
  const [lan, setLan] = useState<Record<string, { at: number; info: LanInfo }>>({});
  const [fetchedAt, setFetchedAt] = useState(0);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  const first = useRef(true);
  // Where this phone is in the account's stored readings (see pull).
  const cur = useRef<{ email: string; id: number; legacy: boolean } | null>(null);
  const busy = useRef(false);
  const [shared, setSharedState] = useState<Shared>({});
  const sharedRef = useRef<Shared>({});
  const relayAt = useRef<Record<string, number>>({});
  const pushT = useRef<ReturnType<typeof setTimeout> | null>(null);
  const putShared = useCallback((st: Shared) => {
    sharedRef.current = st; setSharedState(st);
    if (email) AsyncStorage.setItem(stateKey(email), JSON.stringify(st)).catch(() => {});
  }, [email]);

  // A different account (or none): forget everything, then load its cache.
  useEffect(() => {
    first.current = true;
    setStatus({ known: false, activated: false, kit: null, since: null });
    setHubs([]); setReadings([]); setLan({}); setFetchedAt(0); setError("");
    sharedRef.current = {}; setSharedState({}); relayAt.current = {};
    if (!email) return;
    // Shared settings; tag positions placed before sync existed are shared as the oldest version.
    Promise.all([AsyncStorage.getItem(stateKey(email)), AsyncStorage.getItem("gv.pos:" + email)]).then(([st, oldPos]) => {
      let v: Shared = {};
      try { v = st ? JSON.parse(st) : {}; } catch {}
      if (!v.pos && oldPos) { try { const p = JSON.parse(oldPos); if (p && Object.keys(p).length) v.pos = { v: p, at: 1, synced: 0 }; } catch {} }
      sharedRef.current = v; setSharedState(v);
    }).catch(() => {});
    AsyncStorage.getItem(cacheKey(email)).then(s => {
      if (!s) return;
      try {
        const c = JSON.parse(s);
        if (c.status) setStatus({ ...c.status, known: true });
        if (Array.isArray(c.hubs)) setHubs(c.hubs);
        if (Array.isArray(c.readings)) setReadings(c.readings);
        if (c.fetchedAt) setFetchedAt(c.fetchedAt);
      } catch {}
    });
  }, [email]);

  /* Push this phone's unsent setting changes, then take the account's newer ones. */
  const syncShared = useCallback(async () => {
    if (!user || demo) return;
    const pend = pendingShared(sharedRef.current);
    const r = Object.keys(pend).length
      ? await api("/field/state", { method: "PUT", body: { by: "phone", changes: pend }, session: user.session })
      : await api("/field/state", { session: user.session });
    if (r.status !== 200 || !r.j || !r.j.state) return;
    const m = mergeShared(sharedRef.current, r.j.state);
    putShared(m.next);
  }, [user, demo, putShared]);

  const pull = useCallback(async () => {
    if (!user || demo || busy.current) return;
    busy.current = true; setLoading(true);
    try {
      const st = await api("/field/status", { session: user.session });
      if (st.status !== 200 || !st.j) {
        setError(st.status === 0 ? "Offline: showing what was fetched before." : st.status === 403 ? ((st.j && (st.j.message || st.j.error)) || "Access refused.") : "Could not read the kit status (HTTP " + st.status + ").");
        return;
      }
      const s: KitStatus = { known: true, activated: !!st.j.activated, kit: st.j.kit || null, since: st.j.since || null };
      setStatus(s);
      if (!s.activated) { setError(""); return; }
      /* Paged by the row the account stored last (`after`): the first pull
         walks the week, later ones fetch only what is new. The old request
         (newest 3,000 of 7 days, then of 1 day) dropped most of a full kit's
         week - 4,608 readings a day; stress test 2026-12-12: 3,000 of
         32,256. Up to 12 pages a pull; a Worker without paging sends no
         `next`, and then the old request is used for the rest of the run. */
      if (!cur.current || cur.current.email !== user.email) cur.current = { email: user.email, id: 0, legacy: false };
      const c = cur.current;
      let r: Awaited<ReturnType<typeof api>> | null = null;
      const got: Reading[] = [];
      for (let page = 0; page < 12; page++) {
        const days = first.current ? 7 : 1;
        const p = await api(c.legacy ? "/field/latest?days=" + days : "/field/latest?days=7&after=" + c.id,
                            { session: user.session, timeoutMs: 30000 });
        if (p.status !== 200 || !p.j || !Array.isArray(p.j.readings)) {
          if (page === 0) {
            setError(p.status === 0 ? "Offline: showing what was fetched before." : "Could not fetch readings (HTTP " + p.status + ").");
            return;
          }
          break;          // keep the pages already fetched; the rest come next time
        }
        if (page === 0) r = p;
        got.push(...(p.j.readings as Reading[]));
        if (c.legacy) break;
        if (typeof p.j.next !== "number") { c.legacy = true; break; }
        c.id = p.j.next;
        if (!p.j.more) break;
      }
      if (!r) return;
      first.current = false;
      await syncShared();
      const now = Date.now();
      const hs: Hub[] = (r.j.hubs || []).filter((h: Hub) => h.hub && h.hub !== "hub-000000");
      let merged: Reading[] = [];
      setReadings(old => (merged = mergeReadings(old, got, now)));
      setHubs(hs);
      setFetchedAt(now);
      setError("");
      // Cache without the LAN tokens: they are only needed live.
      setTimeout(() => {
        AsyncStorage.setItem(cacheKey(user.email), JSON.stringify({
          status: s, fetchedAt: now, readings: merged.slice(-6000),
          hubs: hs.map(h => ({ ...h, lan_token: null }))
        })).catch(() => {});
      }, 0);
    } finally {
      busy.current = false; setLoading(false);
    }
  }, [user, demo, syncShared]);

  const setShared = useCallback((k: SharedKey, v: any) => {
    const now = Date.now();
    putShared({ ...sharedRef.current, [k]: { v, at: now, synced: 0, by: "phone" } });
    if (pushT.current) clearTimeout(pushT.current);
    pushT.current = setTimeout(() => { syncShared(); }, 1500);
  }, [putShared, syncShared]);

  const pollLan = useCallback(async () => {
    if (demo) return;
    for (const h of hubs) {
      if (!h.lan_ip || !h.lan_token) continue;
      const info = await lanDevices(h.lan_ip, h.lan_token);
      if (!info || info.hub !== h.hub) continue;
      setLan(old => ({ ...old, [h.hub]: { at: Date.now(), info } }));
      /* Pass the Hub's own view on to the account, so the desktop and other
         phones on other networks see it too. Needs the internet (mobile
         data, or the Hub's Wi-Fi having it); when there is none it fails
         quietly and is tried again next time. */
      if (user && Date.now() - (relayAt.current[h.hub] || 0) >= RELAY_MS) {
        const { ip, ...rest } = info as LanInfo & { lan_token?: string };
        delete (rest as any).lan_token;
        const r = await api("/field/relay", { method: "POST", body: { hub: h.hub, via: "phone-wifi", info: rest }, session: user.session });
        if (r.status === 201) relayAt.current[h.hub] = Date.now();
      }
    }
  }, [hubs, demo, user]);

  // Every minute while the app is in front; at once when it comes back.
  useEffect(() => {
    if (!user || demo) return;
    pull();
    let t = setInterval(pull, POLL_MS);
    const sub = AppState.addEventListener("change", st => {
      clearInterval(t);
      if (st === "active") { pull(); t = setInterval(pull, POLL_MS); }
    });
    return () => { clearInterval(t); sub.remove(); };
  }, [user, demo, pull]);

  useEffect(() => {
    if (!hubs.some(h => h.lan_ip && h.lan_token) || demo) return;
    pollLan();
    const t = setInterval(pollLan, LAN_MS);
    return () => clearInterval(t);
  }, [hubs, demo, pollLan]);

  const activate = useCallback(async (code: string) => {
    if (!user) return { ok: false, msg: "Sign in first: the kit is linked to the account that activates it." };
    const n = normKitCode(code);
    if (!n) return { ok: false, msg: "A kit code is GV- followed by 16 letters and numbers, as printed on the card in the kit's box." };
    const r = await api("/field/activate", { method: "POST", body: { code: n }, session: user.session });
    if (r.status === 200 && r.j && r.j.activated) {
      setStatus({ known: true, activated: true, kit: r.j.kit || null, since: Date.now() });
      first.current = true;
      setTimeout(pull, 0);
      return { ok: true, msg: "Field kit activated" + (r.j.kit ? " (" + r.j.kit + ")" : "") + ". It is linked to " + user.email + "." };
    }
    if (r.status === 404) return { ok: false, msg: "That code is not valid. Check it against the card: the letters I, L and O and the digits 0 and 1 are never used." };
    if (r.status === 409) return { ok: false, msg: "That code has already activated a kit on another Green Vision account. A code works for one account only." };
    if (r.status === 400) return { ok: false, msg: (r.j && r.j.error) || "The server did not accept that code." };
    if (r.status === 0) return { ok: false, msg: "Could not reach Green Vision. Activation needs the internet." };
    return { ok: false, msg: "Activation failed (HTTP " + r.status + "). Try again in a minute." };
  }, [user, pull]);

  // Demo: a fixed, clearly SIMULATED kit; nothing is fetched or sent.
  const demoData = useMemo(() => (demo ? demoKit() : null), [demo]);
  const [demoPos, setDemoPos] = useState<Record<string, { lat: number; lon: number }>>({});   // demo positions stay on the phone, unsent

  // Modules and Hubs removed in another app (or on this phone) stay off the screens.
  const cut = shared.cut && shared.cut.v;
  const shownReadings = useMemo(() => applyCut(readings, cut), [readings, cut]);
  const shownHubs = useMemo(() => hubs.filter(h => !hubCut(h, cut)), [hubs, cut]);
  const names = (shared.names && shared.names.v) || {};
  const pos = (shared.pos && shared.pos.v) || {};

  const value: KitCtx = demoData
    ? { status: { known: true, activated: true, kit: "demo", since: null }, hubs: demoData.hubs, readings: demoData.readings,
        lan: {}, fetchedAt: Date.now(), error: "", loading: false, demo: true, refresh: async () => {}, activate,
        names: {}, pos: demoPos, setShared: (k, v) => { if (k === "pos") setDemoPos(v || {}); } }
    : { status, hubs: shownHubs, readings: shownReadings, lan, fetchedAt, error, loading, demo: false, refresh: pull, activate,
        names, pos, setShared };
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}
