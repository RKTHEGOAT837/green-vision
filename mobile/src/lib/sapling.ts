/* NFC stickers on trees. A sticker carries one module's 12-hex radio
   address as a link, greenvision://sapling/<dev>, so tapping it opens that
   sapling's latest soil reading (GET /field/sapling/<dev> on the Worker).
   Pure, so it is tested in test/kit.test.ts. */

export const SAPLING_RE = /^[0-9a-f]{12}$/;
export const STICKER_PACKAGE = "in.greenvision.field";

export const saplingUri = (dev: string) => "greenvision://sapling/" + String(dev).toLowerCase();

/** The module address in a sticker's text: the greenvision:// link, a web
    link ending in /sapling/<dev>, or the bare address. Null for anything else. */
export function parseSaplingId(text: string | null | undefined): string | null {
  const t = String(text || "").trim().toLowerCase();
  if (SAPLING_RE.test(t)) return t;
  const m = t.match(/^(?:greenvision:\/\/|https?:\/\/[^\s/]+\/(?:[^\s?#]*\/)?)sapling\/([0-9a-f]{12})\/?(?:[?#].*)?$/);
  return m ? m[1] : null;
}
