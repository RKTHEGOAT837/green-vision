import React from "react";
import { Pressable, RefreshControl, ScrollView, Text, View } from "react-native";
import { router } from "expo-router";
import { useKit } from "@/lib/kitdata";
import { ago, metricsFor, moduleConnected, moduleName, modulesOf } from "@/lib/kit";
import { Badge, C, Card, Dot, P, SimBanner, s } from "@/components/ui";
import { Value } from "@/components/Value";
import { Fetched } from "./index";

export default function Readings() {
  const kit = useKit();
  const now = Date.now();
  if (!kit.status.activated) return <View style={[s.screen, s.pad]}><P>Activate the field kit on the Kit tab to see its readings.</P></View>;
  const mods = modulesOf(kit.readings, kit.hubs);
  return (
    <View style={s.screen}>
      {kit.demo ? <SimBanner /> : null}
      <ScrollView contentContainerStyle={s.pad} refreshControl={<RefreshControl refreshing={kit.loading} onRefresh={kit.refresh} />}>
        <Fetched />
        {!mods.length ? <Card><P>No readings in the last week. Readings appear here about a minute after the Hub uploads them.</P></Card> : null}
        {mods.map(m => {
          const on = moduleConnected(m.kind, (now - m.last.ts) / 1000);
          return (
            <Card key={m.dev}>
              <Pressable onPress={() => router.push({ pathname: "/module/[dev]", params: { dev: m.dev } })}>
                <View style={[s.row, { justifyContent: "space-between" }]}>
                  <View style={s.row}><Dot on={on} /><Text style={{ fontWeight: "800", fontSize: 16, color: C.ink }}>{moduleName(m.dev, m.kind, m.last, kit.names)}</Text></View>
                  <Text style={{ color: C.green, fontWeight: "700" }}>Trends ›</Text>
                </View>
                <P fine>Latest reading {ago(m.last.ts, now)}{m.hub ? " · via " + m.hub : ""} · {m.dev}</P>
              </Pressable>
              {m.sim ? <View style={{ marginTop: 4 }}><Badge text="SIMULATED" tone="sim" /></View> : null}
              <View style={{ marginTop: 6 }}>
                {metricsFor(m.kind, m.last).map(met => met.get(m.last) == null ? null : <Value key={met.key} metric={met} r={m.last} now={now} />)}
              </View>
            </Card>
          );
        })}
      </ScrollView>
    </View>
  );
}
