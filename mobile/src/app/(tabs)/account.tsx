import React, { useState } from "react";
import { Linking, Pressable, ScrollView, Text, View } from "react-native";
import { router } from "expo-router";
import { useAuth } from "@/lib/auth";
import { useKit } from "@/lib/kitdata";
import { ThemePref, useTheme } from "@/lib/theme";
import { VersionCard } from "@/components/VersionCard";
import { unregisterThisPhone } from "@/lib/push";
import { Brand, Button, C, Card, H, P, s } from "@/components/ui";

const SUPPORT = "greenvision.support@gmail.com";

export default function Account() {
  const { user, demo, setDemo, signOut } = useAuth();
  const kit = useKit();

  const out = async () => {
    if (user) await unregisterThisPhone(user.session);
    setDemo(false);
    await signOut();
    router.replace("/sign-in");
  };

  return (
    <ScrollView style={s.screen} contentContainerStyle={s.pad}>
      <View style={{ marginBottom: 14 }}><Brand sub="Field kit, on your phone" /></View>
      <Card>
        <H>Account</H>
        {user ? <P>Signed in as <Text style={{ fontWeight: "800" }}>{user.email}</Text></P> : <P>Not signed in.</P>}
        {demo ? <P style={{ color: C.red, marginTop: 6, fontWeight: "700" }}>Showing SIMULATED demo data.</P> : null}
        {!demo && kit.status.known ? <P fine style={{ marginTop: 6 }}>{kit.status.activated ? "Field kit activated" + (kit.status.kit ? " (" + kit.status.kit + ")" : "") + (kit.status.since ? " on " + new Date(kit.status.since).toLocaleDateString() : "") + "." : "No field kit activated on this account."}</P> : null}
        {demo ? <Button kind="ghost" title={user ? "Back to my kit" : "Leave the demo"} onPress={() => { setDemo(false); if (!user) router.replace("/sign-in"); }} /> : null}
        {user ? <Button kind="ghost" title="Sign out" onPress={out} /> : null}
      </Card>
      <Appearance />
      <VersionCard />
      <Card>
        <H>Help and privacy</H>
        <P fine>The app reads your kit's readings from your Green Vision account and, on the same Wi-Fi, from the Hub itself. It stores your sign-in on this phone only, and sends your account a push token if you turn on alerts.</P>
        <Button kind="ghost" title="Terms of Use" onPress={() => router.push({ pathname: "/legal", params: { doc: "terms" } })} />
        <Button kind="ghost" title="Privacy Notice" onPress={() => router.push({ pathname: "/legal", params: { doc: "privacy" } })} />
        <Button kind="ghost" title="Email support" onPress={() => Linking.openURL("mailto:" + SUPPORT + "?subject=" + encodeURIComponent("Green Vision app"))} />
        {user ? <Button kind="danger" title="Delete my account" onPress={() => Linking.openURL("mailto:" + SUPPORT + "?subject=" + encodeURIComponent("Delete my Green Vision account") + "&body=" + encodeURIComponent("Please delete the Green Vision account " + user.email + " and its data, including field kit readings."))} /> : null}
      </Card>
    </ScrollView>
  );
}

function Appearance() {
  const { pref, setPref } = useTheme();
  const opts: { k: ThemePref; label: string }[] = [{ k: "system", label: "Automatic" }, { k: "light", label: "Light" }, { k: "dark", label: "Dark" }];
  return (
    <Card>
      <H>Appearance</H>
      <View style={{ flexDirection: "row", backgroundColor: C.neutralBg, borderRadius: 10, padding: 3 }}>
        {opts.map(o => (
          <Pressable key={o.k} onPress={() => setPref(o.k)} accessibilityRole="radio" accessibilityState={{ selected: pref === o.k }}
            style={{ flex: 1, paddingVertical: 9, borderRadius: 8, alignItems: "center", backgroundColor: pref === o.k ? C.card : "transparent" }}>
            <Text style={{ fontWeight: "700", color: pref === o.k ? C.green : C.soft }}>{o.label}</Text>
          </Pressable>
        ))}
      </View>
      <P fine style={{ marginTop: 8 }}>Automatic follows your phone's dark mode setting.</P>
    </Card>
  );
}
