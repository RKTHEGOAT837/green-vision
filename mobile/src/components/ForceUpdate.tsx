/* Compulsory updates. Applies waiting over-the-air updates (useUpdateCheck),
   and when this app is below the minimum version in mobile-min.json, covers
   everything with an "Update required" screen that cannot be closed. Checked
   on launch and whenever the app comes back to the front. */
import React, { useEffect, useState } from "react";
import { AppState, Linking, Modal, Platform, Text, View } from "react-native";
import * as Application from "expo-application";
import { DOWNLOAD_URL, fetchMin, isBelow, Platform3 } from "@/lib/minversion";
import { useUpdateCheck } from "@/lib/updates";
import { Brand, Button, C, P } from "./ui";

const PLAT: Platform3 = Platform.OS === "android" ? "android" : Platform.OS === "ios" ? "ios" : "web";
/** The installed app's version: the native build for Android/iPhone, the published build for the web app. */
export const INSTALLED = PLAT === "web" ? (process.env.EXPO_PUBLIC_GV_VERSION || null) : Application.nativeApplicationVersion;

export function ForceUpdate() {
  useUpdateCheck();
  const [min, setMin] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    const run = () => fetchMin(PLAT).then(m => { if (alive) setMin(m); }).catch(() => {});
    run();
    const sub = AppState.addEventListener("change", st => { if (st === "active") run(); });
    return () => { alive = false; sub.remove(); };
  }, []);

  const blocked = isBelow(INSTALLED, min);
  if (!blocked) return null;
  const web = PLAT === "web";
  return (
    <Modal visible animationType="fade" onRequestClose={() => {}} statusBarTranslucent>
      <View style={{ flex: 1, backgroundColor: C.bg, padding: 28, justifyContent: "center" }}>
        <Brand />
        <Text style={{ fontSize: 26, fontWeight: "800", color: C.ink, marginTop: 24, marginBottom: 10 }}>Update required</Text>
        <P style={{ marginBottom: 8 }}>
          This version of Green Vision ({INSTALLED}) is no longer supported. Version {min} or later is needed to keep using the app.
        </P>
        <P fine style={{ marginBottom: 24 }}>
          {web
            ? "Close the app completely and open it again from the Home Screen to load the newest version."
            : PLAT === "android"
              ? "Download the newest version and install it over this one. Your account and settings stay as they are."
              : "Install the newest version to carry on."}
        </P>
        {web
          ? <Button title="Reload now" onPress={() => { try { (globalThis as any).location?.reload(); } catch {} }} />
          : <Button title="Download the update" onPress={() => Linking.openURL(DOWNLOAD_URL)} />}
      </View>
    </Modal>
  );
}
