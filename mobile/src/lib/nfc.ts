/* Reading and writing tree stickers (NTAG213/215 or any NDEF tag) with
   react-native-nfc-manager. Every call ends the NFC session, success or not. */
import { Platform } from "react-native";
import NfcManager, { Ndef, NfcTech, type NdefRecord } from "react-native-nfc-manager";
import { STICKER_PACKAGE, parseSaplingId, saplingUri } from "./sapling";

export type NfcState = "ok" | "off" | "none" | "web";
export const NFC_WEB_MSG = "";

let started = false;
async function start() {
  if (!started) { await NfcManager.start(); started = true; }
}

/** Whether this phone has NFC, and whether it is switched on. */
export async function nfcState(): Promise<NfcState> {
  try {
    if (!(await NfcManager.isSupported())) return "none";
    await start();
    if (Platform.OS === "android" && !(await NfcManager.isEnabled())) return "off";
    return "ok";
  } catch {
    return "none";
  }
}

export const openNfcSettings = () => NfcManager.goToNfcSetting().catch(() => false);

export const cancelNfc = () => NfcManager.cancelTechnologyRequest().catch(() => {});

function recordText(r: NdefRecord): string | null {
  try {
    const bytes = Uint8Array.from(r.payload as number[]);
    if (Ndef.isType(r, Ndef.TNF_WELL_KNOWN, Ndef.RTD_URI)) return Ndef.uri.decodePayload(bytes);
    if (Ndef.isType(r, Ndef.TNF_WELL_KNOWN, Ndef.RTD_TEXT)) return Ndef.text.decodePayload(bytes);
  } catch {}
  return null;
}

export type ScanResult = { ok: true; dev: string } | { ok: false; why: "cancelled" | "not-ours" | "error"; text?: string };

/** Wait for one sticker and return the module address on it. */
export async function readSticker(): Promise<ScanResult> {
  try {
    await start();
    await NfcManager.requestTechnology(NfcTech.Ndef, { alertMessage: "Hold the top of your phone near the tree's sticker" });
    const tag = await NfcManager.getTag();
    const texts = (tag?.ndefMessage || []).map(recordText).filter((x): x is string => !!x);
    for (const t of texts) {
      const dev = parseSaplingId(t);
      if (dev) {
        if (Platform.OS === "ios") await NfcManager.setAlertMessageIOS("Sapling found").catch(() => {});
        return { ok: true, dev };
      }
    }
    return { ok: false, why: "not-ours", text: texts[0] };
  } catch (e: any) {
    const msg = String(e?.message || e || "");
    return { ok: false, why: /cancel/i.test(msg) || !msg ? "cancelled" : "error", text: msg };
  } finally {
    await cancelNfc();
  }
}

/** Write a module's link to a sticker. On Android the second record makes a
    tap open this app (or its Play Store page if it is not installed). */
export async function writeSticker(dev: string): Promise<{ ok: boolean; why?: string }> {
  try {
    await start();
    await NfcManager.requestTechnology(NfcTech.Ndef, { alertMessage: "Hold your phone near the blank sticker" });
    const bytes = Ndef.encodeMessage([Ndef.uriRecord(saplingUri(dev)), Ndef.androidApplicationRecord(STICKER_PACKAGE)]);
    if (!bytes) return { ok: false, why: "Could not build the sticker data." };
    await NfcManager.ndefHandler.writeNdefMessage(bytes);
    if (Platform.OS === "ios") await NfcManager.setAlertMessageIOS("Sticker written").catch(() => {});
    return { ok: true };
  } catch (e: any) {
    const msg = String(e?.message || e || "");
    return { ok: false, why: /cancel/i.test(msg) || !msg ? "cancelled" : msg };
  } finally {
    await cancelNfc();
  }
}
