import React from "react";
import { Text, View } from "react-native";
import { Metric, Reading, fmt, timeSource, trustOf, when } from "@/lib/kit";
import { Badge, C } from "./ui";

/** One number, labelled the way the desktop labels it: what it is, the
    sensor, the time (and where the time came from) and whether it is
    calibrated or SIMULATED. */
export function Value({ metric, r, now }: { metric: Metric; r: Reading; now: number }) {
  const x = metric.get(r);
  const bad = x != null && metric.alert ? metric.alert(x) : false;
  const t = trustOf(r);
  return (
    <View style={{ paddingVertical: 7, borderTopWidth: 1, borderTopColor: C.line }}>
      <View style={{ flexDirection: "row", justifyContent: "space-between", alignItems: "baseline", gap: 8 }}>
        <Text style={{ flex: 1, color: C.ink, fontSize: 14 }}>{metric.label}</Text>
        <Text style={{ fontSize: 18, fontWeight: "800", color: bad ? C.red : C.ink }}>{fmt(x, metric.digits)} <Text style={{ fontSize: 13, fontWeight: "600", color: C.soft }}>{metric.unit}</Text></Text>
      </View>
      <Text style={{ fontSize: 11.5, color: C.soft, marginTop: 1 }}>{metric.source} · {when(r.ts, now)} ({timeSource(r)})</Text>
      <View style={{ flexDirection: "row", gap: 6, marginTop: 3 }}>
        <Badge text={t.text} tone={t.tone} />
        {bad ? <Badge text={"Alert: " + (metric.alertText || "")} tone="sim" /> : null}
      </View>
    </View>
  );
}
