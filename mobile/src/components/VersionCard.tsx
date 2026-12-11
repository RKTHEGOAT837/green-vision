/* Account → App version: the build, its update channel, and "Check for updates". */
import React, { useState } from "react";
import * as Application from "expo-application";
import * as Updates from "expo-updates";
import { checkNow } from "@/lib/updates";
import { Button, Card, H, P } from "./ui";

export function VersionCard() {
  const [upd, setUpd] = useState("");
  const [busy, setBusy] = useState(false);
  const u = Updates.useUpdates();
  return (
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
  );
}
