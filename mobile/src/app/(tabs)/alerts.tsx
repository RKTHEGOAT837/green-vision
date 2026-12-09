import React, { useEffect, useState } from "react";
import { RefreshControl, ScrollView, Text, View } from "react-native";
import { useAuth } from "@/lib/auth";
import { useKit } from "@/lib/kitdata";
import { ALERT, ago, alertsOf, modulesOf } from "@/lib/kit";
import { PushState, registerPush, testPush } from "@/lib/push";
import { Badge, Button, C, Card, H, P, SimBanner, s } from "@/components/ui";
import { Fetched } from "./index";

export default function Alerts() {
  const kit = useKit();
  const { user } = useAuth();
  const [push, setPush] = useState<PushState | null>(null);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState("");
  const now = Date.now();

  // Quietly register on open if permission was already given.
  useEffect(() => {
    if (user && kit.status.activated && !kit.demo) registerPush(user.session, false).then(setPush).catch(() => {});
  }, [user, kit.status.activated, kit.demo]);

  if (!kit.status.activated) return <View style={[s.screen, s.pad]}><P>Activate the field kit on the Kit tab to get its alerts.</P></View>;
  const list = alertsOf(modulesOf(kit.readings, kit.hubs), kit.hubs, now);

  return (
    <View style={s.screen}>
      {kit.demo ? <SimBanner /> : null}
      <ScrollView contentContainerStyle={s.pad} refreshControl={<RefreshControl refreshing={kit.loading} onRefresh={kit.refresh} />}>
        <Fetched />
        <H>Now</H>
        {!list.length ? <Card><P>No alerts. Every module's latest reading is inside the Hub's limits, and every Hub is checking in.</P></Card> : null}
        {list.map(a => (
          <Card key={a.key} style={{ borderColor: C.red, borderLeftWidth: 5 }}>
            <Text style={{ fontWeight: "800", color: C.ink, fontSize: 15 }}>{a.title}</Text>
            <P fine style={{ marginTop: 3 }}>{a.body}</P>
            <View style={[s.row, { marginTop: 6 }]}>
              {a.sim ? <Badge text="SIMULATED" tone="sim" /> : a.key.startsWith("off:") ? null : <Badge text={a.cal ? "Calibrated" : "Not calibrated"} tone={a.cal ? "ok" : "warn"} />}
              <Text style={{ fontSize: 12, color: C.soft }}>{ago(a.ts, now)}</Text>
            </View>
          </Card>
        ))}

        <H>Push notifications</H>
        <Card>
          <P>Your phone is told when a reading crosses the same lines as the Hub's red light, and when a Hub stops checking in:</P>
          <P fine style={{ marginTop: 6 }}>• Dust (estimate) above {ALERT.pm} µg/m³{"\n"}• WBGT heat stress above {ALERT.wbgt} °C{"\n"}• Soil wetness below {ALERT.soil} %{"\n"}• Module battery below {(ALERT.vbat / 1000).toFixed(1)} V{"\n"}• A Hub silent for more than 12 minutes</P>
          <P fine style={{ marginTop: 6 }}>The server checks every 5 minutes and sends each alert once, when it starts (and again only after it has cleared).</P>
          {kit.demo ? <P fine style={{ marginTop: 8, color: C.red }}>Demo data never sends notifications.</P> : (
            <>
              {push ? <P style={{ marginTop: 8, color: push.ok ? C.green : C.ink }}>{push.ok ? "This phone gets kit alerts." : push.msg}</P> : null}
              {!push || !push.ok ? <Button title="Turn on alerts on this phone" busy={busy} onPress={async () => { setBusy(true); setPush(await registerPush(user!.session, true)); setBusy(false); }} /> : null}
              {push && push.ok ? <Button kind="ghost" title="Send a test alert" onPress={async () => setNote(await testPush(user!.session))} /> : null}
              {note ? <P fine style={{ marginTop: 6 }}>{note}</P> : null}
            </>
          )}
        </Card>
      </ScrollView>
    </View>
  );
}
