/* Safari on iPhone cannot read or write NFC, so the web app has none. */
export type NfcState = "ok" | "off" | "none" | "web";
export const NFC_WEB_MSG = "NFC tree stickers need the Android app: Safari on iPhone can't read NFC.";
export async function nfcState(): Promise<NfcState> { return "web"; }
export const openNfcSettings = async () => false;
export const cancelNfc = async () => {};
export type ScanResult = { ok: true; dev: string } | { ok: false; why: "cancelled" | "not-ours" | "error"; text?: string };
export async function readSticker(): Promise<ScanResult> { return { ok: false, why: "error", text: NFC_WEB_MSG }; }
export async function writeSticker(_dev: string): Promise<{ ok: boolean; why?: string }> { return { ok: false, why: NFC_WEB_MSG }; }
