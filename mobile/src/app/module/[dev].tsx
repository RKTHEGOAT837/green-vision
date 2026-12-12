import React, { useState } from "react";
import { Pressable, ScrollView, Text, View, useWindowDimensions } from "react-native";
import { Stack, useLocalSearchParams } from "expo-router";
import { useKit } from "@/lib/kitdata";
import { ALERT, ago, fmt, metricsFor, moduleName, modulesOf, seriesOf, trustOf } from "@/lib/kit";
import { Badge, Button, C, Card, H, P, SimBanner, s } from "@/components/ui";
import { NFC_WEB_MSG, cancelNfc, nfcState, openNfcSettings, writeSticker } from "@/lib/nfc";
import { Chart } from "@/components/Chart";
import { Value } from "@/components/Value";

const SPANS = [{ k: "24 h", ms: 864e5 }, { k: "7 days", ms: 7 * 864e5 }];

export default function ModuleScreen() {
  const { dev } = useLocalSearchParams<{ dev: string }>();
  const kit = useKit();
  const { width } = useWindowDimensions();
  const [span, setSpan] = useState(SPANS[0]);
  const now = Date.now();
  const m = modulesOf(kit.readings, kit.hubs).find(x => x.dev === dev);
  if (!m) return <View style={[s.screen, s.pad]}><P>No readings from this module in the last week.</P></View>;
  const name = moduleName(m.dev, m.kind, m.last, kit.names);
  const inSpan = m.rows.filter(r => now - r.ts <= span.ms);
  const calMix = new Set(inSpan.map(r => r.cal)).size > 1;
  return (
    <View style={s.screen}>
      <Stack.Screen options={{ title: name }} />
      {kit.demo ? <SimBanner /> : null}
      <ScrollView contentContainerStyle={s.pad}>
        <P fine>{m.dev}{m.hub ? " · via Hub " + m.hub : ""} · latest {ago(m.last.ts, now)} · {inSpan.length} readings in the last {span.k}</P>
        <View style={[s.row, { marginVertical: 10 }]}>
          {SPANS.map(x => (
            <Pressable key={x.k} onPress={() => setSpan(x)} style={{ paddingVertical: 7, paddingHorizontal: 16, borderRadius: 999,
              backgroundColor: span.k === x.k ? C.green : C.card, borderWidth: 1, borderColor: span.k === x.k ? C.green : C.line }}>
              <Text style={{ color: span.k === x.k ? C.onGreen : C.ink, fontWeight: "700" }}>{x.k}</Text>
            </Pressable>
          ))}
        </View>
        {calMix ? <P fine style={{ color: C.warnFg, marginBottom: 8 }}>This period mixes calibrated and uncalibrated readings (the sensor was calibrated part-way through).</P> : null}
        {metricsFor(m.kind, m.last).map(met => {
          const data = seriesOf(m, met, span.ms, now);
          if (!data.length && met.get(m.last) == null) return null;
          const lo = data.length ? Math.min(...data.map(d => d.y)) : null, hi = data.length ? Math.max(...data.map(d => d.y)) : null;
          const t = trustOf(m.last);
          return (
            <Card key={met.key}>
              <View style={[s.row, { justifyContent: "space-between" }]}><H>{met.label}</H><Badge text={t.text} tone={t.tone} /></View>
              <Chart data={data} width={width - 58} unit={met.unit} digits={met.digits} spanMs={span.ms} now={now}
                threshold={met.alert ? thresholdOf(met.key) : undefined} sim={m.sim} />
              <P fine>{data.length ? "Range " + fmt(lo, met.digits) + "–" + fmt(hi, met.digits) + " " + met.unit + " over " + span.k + ". " : ""}{met.source}.{met.alert ? " Dashed red line: alert level (" + met.alertText + ")." : ""}</P>
              <Value metric={met} r={m.last} now={now} />
            </Card>
          );
        })}
        {m.kind === "tag" || m.kind === "node" ? <StickerCard dev={m.dev} /> : null}
      </ScrollView>
    </View>
  );
}

/* Program a blank NFC sticker (NTAG213/215) for this module, to stick on its tree. */
function StickerCard({ dev }: { dev: string }) {
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const write = async () => {
    setMsg(null);
    const st = await nfcState();
    if (st === "web") return setMsg({ ok: false, text: NFC_WEB_MSG });
    if (st === "none") return setMsg({ ok: false, text: "This phone has no NFC." });
    if (st === "off") { setMsg({ ok: false, text: "NFC is off. Turn it on, then try again." }); openNfcSettings(); return; }
    setBusy(true);
    const r = await writeSticker(dev);
    setBusy(false);
    if (r.ok) setMsg({ ok: true, text: "Sticker written. Tapping it with any phone that has Green Vision now opens this sapling." });
    else if (r.why !== "cancelled") setMsg({ ok: false, text: "Couldn't write the sticker (" + r.why + "). Use a blank, unlocked NTAG213/215 sticker and hold the phone still." });
  };
  return (
    <Card>
      <H>NFC tree sticker</H>
      <P fine>Write this module's address to a blank NFC sticker and put it on the tree. Anyone signed in to Green Vision can then tap it to see the latest soil reading.</P>
      <Button title={busy ? "Hold the phone near the sticker…" : "Write NFC sticker"} busy={busy} onPress={write} />
      {busy ? <Button title="Cancel" kind="ghost" onPress={() => cancelNfc()} /> : null}
      {msg ? <P fine style={{ marginTop: 8, color: msg.ok ? C.green : C.red }}>{msg.text}</P> : null}
    </Card>
  );
}

function thresholdOf(key: string) {
  if (key === "dust") return ALERT.pm;
  if (key === "wbgt") return ALERT.wbgt;
  if (key === "vbat") return ALERT.vbat / 1000;
  if (key.startsWith("soil")) return ALERT.soil;
  return undefined;
}
