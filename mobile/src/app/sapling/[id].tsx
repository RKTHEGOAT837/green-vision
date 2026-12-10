/* One tree, opened from its NFC sticker (greenvision://sapling/<dev>).
   A module in this account's kit shows its full readings; any other sapling
   shows only its newest soil reading (GET /field/sapling/<dev>), which the
   Worker gives to any signed-in account without saying whose it is. */
import React, { useEffect, useState } from "react";
import { ScrollView, View } from "react-native";
import { Stack, router, useLocalSearchParams } from "expo-router";
import { api } from "@/lib/api";
import { useAuth } from "@/lib/auth";
import { useKit } from "@/lib/kitdata";
import { SAPLING_RE } from "@/lib/sapling";
import { ALERT, KIND_NAME, ago, fmt, metricsFor, moduleName, modulesOf, shortId, trustOf, when } from "@/lib/kit";
import { Value } from "@/components/Value";
import { Badge, Button, C, Card, H, P, SimBanner, s } from "@/components/ui";

interface Remote { dev: string; kind: string; ts: number; calibrated: boolean; soil_pct: number | null; t_soil_c: number | null }

export default function SaplingScreen() {
  const { id: raw } = useLocalSearchParams<{ id: string }>();
  const id = String(raw || "").toLowerCase();
  const { ready, user, demo } = useAuth();
  const kit = useKit();
  const now = Date.now();
  const mine = modulesOf(kit.readings, kit.hubs).find(m => m.dev === id);
  const [remote, setRemote] = useState<Remote | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!SAPLING_RE.test(id) || mine || demo || !user) return;
    let on = true;
    setBusy(true);
    api<any>("/field/sapling/" + id, { session: user.session }).then(r => {
      if (!on) return;
      setBusy(false);
      if (r.status === 200 && r.j) setRemote(r.j as Remote);
      else setErr(r.status === 404 ? "This sensor hasn't sent any readings yet." : r.status === 0 ? "You're offline. Try again when you have signal." : "Couldn't fetch this sapling (HTTP " + r.status + ").");
    });
    return () => { on = false; };
  }, [id, !!mine, demo, user?.session]);

  const title = mine ? moduleName(mine.dev, mine.kind, mine.last) : "Sapling " + shortId(id);
  let body: React.ReactNode;

  if (!SAPLING_RE.test(id)) {
    body = <Card><P>This sticker doesn't hold a valid sensor address.</P></Card>;
  } else if (mine) {
    const soilMetrics = metricsFor(mine.kind, mine.last).filter(m => /soil|t_soil|probe/i.test(m.key + m.label));
    const t = trustOf(mine.last);
    body = (
      <>
        <Card emphasis>
          <View style={[s.row, { justifyContent: "space-between" }]}><H>{title}</H><Badge text={t.text} tone={t.tone} /></View>
          <P fine>{KIND_NAME[mine.kind]} in your kit · {id}{mine.hub ? " · via Hub " + mine.hub : ""} · latest {ago(mine.last.ts, now)}</P>
          {(soilMetrics.length ? soilMetrics : metricsFor(mine.kind, mine.last)).map(m => <Value key={m.key} metric={m} r={mine.last} now={now} />)}
        </Card>
        <Button title="Open trends (24 h / 7 days)" onPress={() => router.push({ pathname: "/module/[dev]", params: { dev: id } })} />
      </>
    );
  } else if (demo) {
    body = <Card><P>In the demo, only the simulated kit's stickers open. Sign in to look up any sapling.</P></Card>;
  } else if (!ready) {
    body = <Card><P>Opening…</P></Card>;
  } else if (!user) {
    body = <Card><P>Sign in to see this sapling's readings.</P><Button title="Sign in" onPress={() => router.replace("/sign-in")} /></Card>;
  } else if (remote) {
    const dry = remote.soil_pct != null && remote.soil_pct < ALERT.soil;
    body = (
      <Card emphasis>
        <View style={[s.row, { justifyContent: "space-between" }]}>
          <H>Soil moisture</H>
          <Badge text={remote.calibrated ? "Calibrated" : "Not calibrated"} tone={remote.calibrated ? "ok" : "warn"} />
        </View>
        <P style={{ fontSize: 34, fontWeight: "800", color: dry ? C.red : C.ink }}>{fmt(remote.soil_pct, 0)} %</P>
        {dry ? <Badge text={"Dry: below " + ALERT.soil + " %"} tone="warn" /> : null}
        {remote.t_soil_c != null ? <P style={{ marginTop: 8 }}>Soil temperature {fmt(remote.t_soil_c, 1)} °C</P> : null}
        <P fine style={{ marginTop: 8 }}>
          Measured {ago(remote.ts, now)} ({when(remote.ts, now)}) by {KIND_NAME[remote.kind as keyof typeof KIND_NAME] || "sensor"} {shortId(id)}. Capacitive soil probe. Another account's kit: only the newest soil reading is shown.
        </P>
      </Card>
    );
  } else {
    body = <Card><P>{busy ? "Fetching this sapling…" : err || "…"}</P></Card>;
  }

  return (
    <View style={s.screen}>
      <Stack.Screen options={{ title }} />
      {demo ? <SimBanner /> : null}
      <ScrollView contentContainerStyle={s.pad}>
        {body}
        <Button title="Scan another tree" kind="ghost" onPress={() => router.replace("/scan")} />
      </ScrollView>
    </View>
  );
}
