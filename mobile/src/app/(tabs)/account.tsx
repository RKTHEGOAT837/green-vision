import React, { useState } from "react";
import { Linking, Pressable, ScrollView, Text, View } from "react-native";
import { router } from "expo-router";
import * as Application from "expo-application";
import * as Updates from "expo-updates";
import * as Notifications from "expo-notifications";
import { useAuth } from "@/lib/auth";
import { useKit } from "@/lib/kitdata";
import { ThemePref, useTheme } from "@/lib/theme";
import { checkNow } from "@/lib/updates";
import { unregisterPush, projectId } from "@/lib/push";
import { Brand, Button, C, Card, H, P, s } from "@/components/ui";

const SUPPORT = "greenvision.support@gmail.com";

export default function Account() {
  const { user, demo, setDemo, signOut } = useAuth();
  const kit = useKit();
  const [upd, setUpd] = useState("");
  const [busy, setBusy] = useState(false);
  const u = Updates.useUpdates();

  const out = async () => {
    if (user) {
      try {
        const pid = projectId();
        if (pid) { const t = (await Notifications.getExpoPushTokenAsync({ projectId: pid })).data; await unregisterPush(user.session, t); }
      } catch {}
    }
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
      <Card>
        <H>App version</H>
        <P fine>Version {Application.nativeApplicationVersion || "?"} (build {Application.nativeBuildVersion || "?"}){"\n"}
          {Updates.isEnabled
            ? "Update channel " + (Updates.channel || "none") + " · runtime " + (Updates.runtimeVersion || "?") + "\n" +
              (Updates.isEmbeddedLaunch ? "Running the code that came with this build." : "Running update " + String(Updates.updateId || "").slice(0, 8) + (Updates.createdAt ? " from " + Updates.createdAt.toLocaleDateString() : "") + ".")
            : "Over-the-air updates are not set up in this build."}</P>
        {u.isUpdatePending ? <Button title="Restart to use the new version" onPress={() => Updates.reloadAsync()} /> : (
          <Button kind="ghost" title="Check for updates" busy={busy} onPress={async () => { setBusy(true); setUpd(await checkNow()); setBusy(false); }} />
        )}
        {upd ? <P fine style={{ marginTop: 6 }}>{upd}</P> : null}
        <P fine style={{ marginTop: 6 }}>Small fixes arrive by themselves and apply the next time the app opens. Bigger changes come as a normal update from the Play Store or the App Store.</P>
      </Card>
      <Card>
        <H>Help and privacy</H>
        <P fine>The app reads your kit's readings from your Green Vision account and, on the same Wi-Fi, from the Hub itself. It stores your sign-in on this phone only, and sends your account a push token if you turn on alerts.</P>
        <Button kind="ghost" title="Terms of Use" onPress={() => router.push({ pathname: "/legal", params: { doc: "terms" } })} />
        <Button kind="ghost" title="Privacy Policy" onPress={() => router.push({ pathname: "/legal", params: { doc: "privacy" } })} />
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
