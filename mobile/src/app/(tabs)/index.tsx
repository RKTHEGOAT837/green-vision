/* Kit status: the desktop's statusHtml (index.html, GV.field), on a phone.
   Each Hub is a card of its own, emphasised; each module under it has a
   connected / not-connected light. */
import React, { useState } from "react";
import { Pressable, RefreshControl, ScrollView, Text, View } from "react-native";
import { router } from "expo-router";
import { useAuth } from "@/lib/auth";
import { useKit } from "@/lib/kitdata";
import { Hub, KIND_NAME, LanInfo, ModuleState, VIA_WORD, ago, heardFresh, hubOnline, hubSeenMs, moduleConnected, moduleName, modulesOf, signalWord, when } from "@/lib/kit";
import { Badge, Button, C, Card, Dot, Field, H, P, SimBanner, s } from "@/components/ui";

export default function KitScreen() {
  const kit = useKit();
  const { user } = useAuth();
  const now = Date.now();
  if (!kit.status.activated) return <Activate known={kit.status.known} email={user?.email || ""} error={kit.error} />;

  const mods = modulesOf(kit.readings, kit.hubs);
  const hubNames = new Set(kit.hubs.map(h => h.hub));
  const loose = mods.filter(m => !m.hub || !hubNames.has(m.hub));

  return (
    <View style={s.screen}>
      {kit.demo ? <SimBanner /> : null}
      <ScrollView contentContainerStyle={s.pad} refreshControl={<RefreshControl refreshing={kit.loading} onRefresh={kit.refresh} />}>
        <Fetched />
        <Button title="Scan a tree's NFC sticker" kind="ghost" onPress={() => router.push("/scan")} />
        <View style={{ height: 10 }} />
        {!kit.hubs.length ? (
          <Card emphasis>
            <View style={s.row}><Dot on={false} big /><Text style={{ fontWeight: "800", fontSize: 16, color: C.ink }}>Hub</Text><Badge text="Not connected" tone="off" /></View>
            <P fine style={{ marginTop: 6 }}>No Hub is registered to this account yet. In the Green Vision desktop app, plug the Hub in by USB, give it Wi-Fi and press "Register this Hub to my account". Its readings then appear here.</P>
          </Card>
        ) : null}
        {kit.hubs.slice().sort((a, b) => a.hub.localeCompare(b.hub)).map(h => (
          <HubCard key={h.id} h={h} mods={mods.filter(m => m.hub === h.hub)} now={now} />
        ))}
        {loose.length ? (
          <Card>
            <H>{kit.hubs.length ? "Other modules" : "Modules"}</H>
            <P fine>Which Hub these report to is not known (older Hub firmware).</P>
            {loose.map(m => <ModuleRow key={m.dev} m={m} now={now} via="its last reading, from your account" />)}
          </Card>
        ) : null}
        <P fine>Green light: connected (the Hub heard the module within twice its wake interval plus a minute: Field Node every 5 min, Sapling Tag every 15 min, Penetrometer for 10 min after a push). Hub: connected while it keeps checking in with your account (every 5 min or sooner), or while this phone can reach it on the same Wi-Fi.</P>
      </ScrollView>
    </View>
  );
}

export function Fetched() {
  const kit = useKit();
  if (kit.demo) return null;
  return (
    <View style={{ marginBottom: 10 }}>
      {kit.error ? <P fine style={{ color: C.red }}>{kit.error}</P> : null}
      <P fine>{kit.fetchedAt ? "From your account, fetched " + ago(kit.fetchedAt) + " (" + when(kit.fetchedAt) + "). Pull down to refresh." : "Fetching from your account…"}</P>
    </View>
  );
}

function HubCard({ h, mods, now }: { h: Hub; mods: ModuleState[]; now: number }) {
  const kit = useKit();
  const ld = kit.lan[h.hub] && now - kit.lan[h.hub].at < 90_000 ? kit.lan[h.hub] : null;
  const acct = hubOnline(h, now);
  // The Hub's status as another app heard it directly (desktop by USB, or an app on its Wi-Fi), through the account.
  const hd = !ld ? heardFresh(h, now) : null;
  const on = acct || !!ld || !!hd;
  const seen = hubSeenMs(h);
  const info: Partial<LanInfo> | undefined = ld ? ld.info : hd ? hd.info : undefined;
  const infoAt = ld ? ld.at : hd ? hd.at : 0;
  const rssi = info && info.rssi != null ? info.rssi : h.rssi ?? null;
  const queued = info && info.queued != null ? info.queued : h.queued ?? null;
  const fw = (info && info.fw) || h.fw || null;
  // The Hub's own module list on the same Wi-Fi; otherwise from readings.
  const listed = new Set<string>();
  const rows: React.ReactNode[] = [];
  const listVia = ld ? "the Hub's list, over Wi-Fi" : hd ? "the Hub's list, from " + VIA_WORD[hd.via] + " " + ago(hd.at, now) : "";
  if (info && Array.isArray(info.list)) for (const x of info.list) {
    listed.add(x.dev);
    const m = mods.find(mm => mm.dev === x.dev);
    const age = (Number(x.age_s) || 0) + (now - infoAt) / 1000;
    rows.push(<ModuleRow key={x.dev} m={m} dev={x.dev} kind={x.kind} age={age} vbat={x.vbat_mv} now={now} via={listVia} />);
  }
  for (const m of mods) if (!listed.has(m.dev)) rows.push(<ModuleRow key={m.dev} m={m} now={now} via={m.sim ? "SIMULATED demo module" : m.last.via ? "its last reading, relayed by " + VIA_WORD[m.last.via] : "its last reading, from your account"} />);

  return (
    <Card emphasis={on} style={!on ? { borderColor: C.off, borderWidth: 2 } : undefined}>
      <View style={[s.row, { flexWrap: "wrap" }]}>
        <Dot on={on} big />
        <Text style={{ fontWeight: "800", fontSize: 18, color: C.ink }}>Hub {h.hub}</Text>
        {on ? <Badge text={ld ? "Online · same Wi-Fi" : acct ? "Online · via your account" : "Online · seen by " + (hd!.via === "phone-wifi" ? "a phone" : "the desktop app")} tone="ok" /> : <Badge text="Not connected" tone="off" />}
        {kit.demo ? <Badge text="SIMULATED" tone="sim" /> : null}
      </View>
      <View style={{ marginTop: 8, gap: 3 }}>
        <Line k="Last seen" v={seen ? ago(seen, now) + " · " + when(seen, now) : "never checked in"} />
        <Line k="Firmware" v={fw || "not reported"} />
        <Line k="Wi-Fi signal" v={rssi != null ? signalWord(rssi) + " (" + rssi + " dBm)" : "shown when this phone is on the Hub's Wi-Fi"} />
        <Line k="Queued readings" v={queued != null ? (queued ? queued + " waiting to upload" : "none, all uploaded") : "shown when this phone is on the Hub's Wi-Fi"} />
        {info && info.devices != null ? <Line k="Modules" v={info.devices + " of " + (info.max_dev || 48)} /> : null}
        {hd ? <Line k="Status from" v={VIA_WORD[hd.via] + ", " + ago(hd.at, now)} /> : null}
      </View>
      {!on ? <P fine style={{ marginTop: 6 }}>The Hub has not checked in with your account for {seen ? ago(seen, now).replace(" ago", "") : "a while"}. Check its power and Wi-Fi.</P> : null}
      <View style={{ marginTop: 10, borderTopWidth: 1, borderTopColor: C.line, paddingTop: 6 }}>
        {rows.length ? rows : <P fine>{on ? "No modules have reported to this Hub yet. Switch a module on near it; it pairs by itself." : "No module readings from this Hub in the last week."}</P>}
      </View>
    </Card>
  );
}

function Line({ k, v }: { k: string; v: string }) {
  return <Text style={{ fontSize: 13.5, color: C.ink }}><Text style={{ color: C.soft }}>{k}: </Text>{v}</Text>;
}

function ModuleRow({ m, dev, kind, age, vbat, now, via }: { m?: ModuleState; dev?: string; kind?: any; age?: number; vbat?: number; now: number; via: string }) {
  const kit = useKit();
  const d = m ? m.dev : dev!;
  const k = m ? m.kind : kind;
  const a = age != null ? age : m ? (now - m.last.ts) / 1000 : null;
  const v = vbat != null ? vbat : m ? m.last.vbat_mv : 0;
  const on = moduleConnected(k, a);
  const ageTxt = a == null ? "never heard" : a < 90 ? "heard just now" : "heard " + ago(now - a * 1000, now);
  return (
    <Pressable disabled={!m} onPress={() => router.push({ pathname: "/module/[dev]", params: { dev: d } })}
      style={({ pressed }) => [{ flexDirection: "row", gap: 10, paddingVertical: 8, alignItems: "center", opacity: pressed ? 0.6 : 1 }]}>
      <Dot on={on} />
      <View style={{ flex: 1 }}>
        <Text style={{ fontWeight: "700", color: C.ink }}>{m ? moduleName(d, k, m.last, kit.names) : (KIND_NAME[k as keyof typeof KIND_NAME] || "Module") + " " + d.slice(-4).toUpperCase()}</Text>
        <Text style={{ fontSize: 12.5, color: on ? C.green : C.soft }}>{on ? "Connected" : "Not connected"} · {ageTxt}{v ? " · battery " + (v / 1000).toFixed(2) + " V" : ""}</Text>
        <Text style={{ fontSize: 11.5, color: C.soft }}>{via}</Text>
      </View>
      {m ? <Text style={{ color: C.soft, fontSize: 18 }}>›</Text> : null}
    </Pressable>
  );
}

function Activate({ known, email, error }: { known: boolean; email: string; error: string }) {
  const kit = useKit();
  const { setDemo, user } = useAuth();
  const [code, setCode] = useState("");
  const [msg, setMsg] = useState<{ ok: boolean; msg: string } | null>(null);
  const [busy, setBusy] = useState(false);
  if (!known) return (
    <ScrollView contentContainerStyle={s.pad} refreshControl={<RefreshControl refreshing={kit.loading} onRefresh={kit.refresh} />}>
      <P fine>{error || "Checking whether this account has a field kit…"}</P>
    </ScrollView>
  );
  return (
    <ScrollView contentContainerStyle={s.pad} keyboardShouldPersistTaps="handled">
      <Card>
        <View style={s.row}><Dot on={false} big /><H>Field kit not activated</H></View>
        <P>Enter the code on the card inside the kit's box. It links the kit to <Text style={{ fontWeight: "800" }}>{email}</Text>; once used, the code cannot activate the kit on another account.</P>
        <Field value={code} onChangeText={setCode} placeholder="GV-XXXX-XXXX-XXXX-XXXX" autoCapitalize="characters" autoCorrect={false} maxLength={24} />
        <Button title="Activate" busy={busy} onPress={async () => { setBusy(true); setMsg(await kit.activate(code)); setBusy(false); }} />
        {msg ? <P style={{ marginTop: 8, color: msg.ok ? C.green : C.red }}>{msg.msg}</P> : null}
      </Card>
      {user ? <Button kind="ghost" title="Look around with demo data instead" onPress={() => setDemo(true)} /> : null}
    </ScrollView>
  );
}
