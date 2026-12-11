/* The lowest app version still allowed to run. It lives in a static file on
   the download site (docs/mobile-min.json in green-vision-releases), so
   raising it needs no server deploy:
     { "min_android": "1.0.3", "min_ios": "1.0.3", "min_web": "1.0.3" }
   An app below its minimum shows the "Update required" screen, which cannot
   be closed. The last minimum seen is remembered, so going offline does not
   lift the block. */
import AsyncStorage from "@react-native-async-storage/async-storage";

export const MIN_URL = "https://rkthegoat837.github.io/green-vision-releases/mobile-min.json";
export const DOWNLOAD_URL = "https://rkthegoat837.github.io/green-vision-releases/#android";
const KEY = "gv.minversion";

export { cmpVersion, isBelow } from "./version";

export type Platform3 = "android" | "ios" | "web";

/** The minimum for this platform: fresh from the site if reachable, else the last one seen. */
export async function fetchMin(plat: Platform3, url = plat === "web" && typeof location !== "undefined"
  ? location.origin + "/green-vision-releases/mobile-min.json" : MIN_URL): Promise<string | null> {
  const key = "min_" + plat;
  try {
    const r = await fetch(url + (url.includes("?") ? "&" : "?") + "t=" + Date.now(), { cache: "no-store" as RequestCache });
    if (r.ok) {
      const j = await r.json();
      const v = typeof j?.[key] === "string" ? j[key] : null;
      await AsyncStorage.setItem(KEY + "." + plat, v || "");
      return v;
    }
  } catch {}
  try { return (await AsyncStorage.getItem(KEY + "." + plat)) || null; } catch { return null; }
}
