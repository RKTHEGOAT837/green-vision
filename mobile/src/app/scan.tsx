/* Scan a tree's NFC sticker: opens that sapling's latest soil reading. */
import React, { useCallback, useEffect, useRef, useState } from "react";
import { Image, Platform, View } from "react-native";
import { router, useFocusEffect } from "expo-router";
import { NFC_WEB_MSG, NfcState, cancelNfc, nfcState, openNfcSettings, readSticker } from "@/lib/nfc";
import { Button, C, Card, H, P, s } from "@/components/ui";

export default function ScanScreen() {
  const [state, setState] = useState<NfcState | null>(null);
  const [scanning, setScanning] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  const alive = useRef(true);

  const check = useCallback(async () => { const st = await nfcState(); if (alive.current) setState(st); return st; }, []);

  const scan = useCallback(async () => {
    setMsg(null);
    if ((await check()) !== "ok") return;
    setScanning(true);
    const r = await readSticker();
    if (!alive.current) return;
    setScanning(false);
    if (r.ok) { router.replace({ pathname: "/sapling/[id]", params: { id: r.dev } }); return; }
    if (r.why === "not-ours") setMsg("That sticker isn't a Green Vision tree sticker" + (r.text ? " (it holds: " + r.text.slice(0, 60) + ")" : "") + ".");
    else if (r.why === "error") setMsg("Couldn't read the sticker. Hold the phone still against it and try again.");
  }, [check]);

  // Android: start listening as soon as the screen opens. iOS shows its own
  // scan sheet, so there it waits for the button.
  useEffect(() => {
    alive.current = true;
    (async () => { if ((await check()) === "ok" && Platform.OS === "android") scan(); })();
    return () => { alive.current = false; cancelNfc(); };
  }, []);
  useFocusEffect(useCallback(() => { check(); }, [check]));

  return (
    <View style={[s.screen, s.pad]}>
      <Card emphasis>
        <View style={{ alignItems: "center", paddingVertical: 10 }}>
          <Image source={require("../../assets/mark.png")} style={{ width: 64, height: 64, marginBottom: 10, opacity: scanning ? 1 : 0.6 }} />
          <H>{state === "web" ? "NFC isn't available here" : state === "none" ? "This phone has no NFC" : state === "off" ? "NFC is switched off" : scanning ? "Ready to scan" : "Scan a tree"}</H>
          <P style={{ textAlign: "center" }}>
            {state === "web" ? NFC_WEB_MSG : state === "none" ? "Tree stickers need a phone with NFC. You can still open any sapling from the Kit tab."
              : state === "off" ? "Turn on NFC in your phone's settings, then come back here."
              : scanning ? "Hold the back of your phone (near the camera) against the sticker on the tree."
              : "Each tree's sticker opens its latest soil moisture and temperature."}
          </P>
        </View>
        {state === "off" ? <Button title="Open NFC settings" onPress={() => openNfcSettings()} /> : null}
        {state === "ok" && !scanning ? <Button title="Scan" onPress={scan} /> : null}
        {scanning && Platform.OS === "android" ? <Button title="Cancel" kind="ghost" onPress={() => { cancelNfc(); setScanning(false); }} /> : null}
        {msg ? <P fine style={{ color: C.red, marginTop: 10 }}>{msg}</P> : null}
      </Card>
      {Platform.OS === "web" ? null : <P fine>No stickers yet? Open a Sapling Tag or Field Node from the Kit tab and choose "Write NFC sticker" to program a blank NTAG213/215 sticker for it.</P>}
    </View>
  );
}
