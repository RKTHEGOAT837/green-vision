/* Light, dark, or follow the phone (the default). The choice is kept on
   this phone. Changing it swaps the colours (applyScheme) and remounts the
   navigator under a new key, so every screen redraws in the new colours. */
import React, { createContext, useContext, useEffect, useState } from "react";
import { useColorScheme } from "react-native";
import AsyncStorage from "@react-native-async-storage/async-storage";
import { applyScheme } from "@/components/ui";

export type ThemePref = "system" | "light" | "dark";
const KEY = "gv.theme";

interface Ctx { pref: ThemePref; dark: boolean; setPref: (p: ThemePref) => void }
const ThemeCtx = createContext<Ctx>({ pref: "system", dark: false, setPref: () => {} });
export const useTheme = () => useContext(ThemeCtx);

export function ThemeProvider({ children }: { children: (dark: boolean) => React.ReactNode }) {
  const system = useColorScheme();
  const [pref, setPrefState] = useState<ThemePref>("system");
  useEffect(() => {
    AsyncStorage.getItem(KEY).then(v => { if (v === "light" || v === "dark" || v === "system") setPrefState(v); }).catch(() => {});
  }, []);
  const dark = pref === "dark" || (pref === "system" && system === "dark");
  applyScheme(dark);            // before any child reads C or s
  const setPref = (p: ThemePref) => { setPrefState(p); AsyncStorage.setItem(KEY, p).catch(() => {}); };
  return <ThemeCtx.Provider value={{ pref, dark, setPref }}>{children(dark)}</ThemeCtx.Provider>;
}
