/* Account → App version, in the iPhone web app: it updates itself. */
import React from "react";
import { Button, Card, H, P } from "./ui";

declare const process: { env: Record<string, string | undefined> };
const VERSION = process.env.EXPO_PUBLIC_GV_VERSION || "web";

export function VersionCard() {
  return (
    <Card>
      <H>App version</H>
      <P fine>iPhone web app (beta), version {VERSION}.{"\n"}It updates itself: a new version downloads in the background and is used the next time you open the app.</P>
      <Button kind="ghost" title="Reload now" onPress={() => { try { (globalThis as any).location.reload(); } catch {} }} />
    </Card>
  );
}
