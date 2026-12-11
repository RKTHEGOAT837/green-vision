import React from "react";
import { Redirect, Tabs } from "expo-router";
import { useAuth } from "@/lib/auth";
import { useKit } from "@/lib/kitdata";
import { alertsOf, modulesOf } from "@/lib/kit";
import { C } from "@/components/ui";
import { AskIcon, BellIcon, ChartIcon, KitIcon, MapIcon, UserIcon } from "@/components/icons";

export default function TabsLayout() {
  const { ready, user, demo } = useAuth();
  const kit = useKit();
  if (!ready) return null;
  if (!user && !demo) return <Redirect href="/sign-in" />;
  const n = kit.status.activated ? alertsOf(modulesOf(kit.readings, kit.hubs), kit.hubs, Date.now()).length : 0;
  return (
    <Tabs screenOptions={{ tabBarActiveTintColor: C.green, tabBarInactiveTintColor: C.soft,
      headerStyle: { backgroundColor: C.bg }, headerTitleStyle: { color: C.ink, fontWeight: "800" }, sceneStyle: { backgroundColor: C.bg },
      tabBarStyle: { backgroundColor: C.card, borderTopColor: C.line } }}>
      <Tabs.Screen name="index" options={{ title: "Kit", headerTitle: "Kit status", tabBarIcon: p => <KitIcon color={p.color} /> }} />
      <Tabs.Screen name="readings" options={{ title: "Readings", tabBarIcon: p => <ChartIcon color={p.color} /> }} />
      <Tabs.Screen name="alerts" options={{ title: "Alerts", tabBarBadge: n ? n : undefined, tabBarIcon: p => <BellIcon color={p.color} /> }} />
      <Tabs.Screen name="map" options={{ title: "Map", tabBarIcon: p => <MapIcon color={p.color} /> }} />
      <Tabs.Screen name="assistant" options={{ title: "Ask", headerTitle: "Planning assistant", tabBarIcon: p => <AskIcon color={p.color} /> }} />
      <Tabs.Screen name="account" options={{ title: "Account", tabBarIcon: p => <UserIcon color={p.color} /> }} />
    </Tabs>
  );
}
