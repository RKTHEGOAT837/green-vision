import React from "react";
import { ActivityIndicator, Image, Pressable, StyleSheet, Text, TextInput, TextInputProps, View, ViewStyle } from "react-native";

/* Green Vision brand (brand/README.md), light and dark. Screens read C and s
   while rendering; applyScheme() swaps both in place and the root remounts
   the navigator (src/lib/theme.tsx), so every screen picks up the change. */
const LIGHT = {
  green: "#0e9f6e", gradA: "#12b981", gradB: "#2f7ef0", ink: "#0f2a22", soft: "#5c7168", ground: "#0d1a17",
  bg: "#f4f8f6", card: "#ffffff", line: "#dfe8e4", red: "#e5484d", amber: "#d98a00", off: "#9aa8a2", okBg: "#e3f6ee", warnBg: "#fff3dc", simBg: "#fde8e8",
  warnFg: "#8a5a00", infoBg: "#e6effd", ring: "#bff0dd", onGreen: "#ffffff", neutralBg: "#eef1f0"
};
const DARK: typeof LIGHT = {
  green: "#2ec98f", gradA: "#12b981", gradB: "#4b8ff5", ink: "#e4f1eb", soft: "#93a89f", ground: "#0d1a17",
  bg: "#0a1411", card: "#12201b", line: "#22342d", red: "#ff6b6f", amber: "#f0a830", off: "#5a6b64", okBg: "#0f3527", warnBg: "#3a2b0c", simBg: "#3d1618",
  warnFg: "#f3c46b", infoBg: "#142540", ring: "#1d5c45", onGreen: "#05130e", neutralBg: "#1b2a25"
};
export const C = { ...LIGHT };
export let isDark = false;

export function Card({ children, style, emphasis }: { children: React.ReactNode; style?: ViewStyle; emphasis?: boolean }) {
  return <View style={[s.card, emphasis && s.cardEm, style]}>{children}</View>;
}

export function Dot({ on, big }: { on: boolean; big?: boolean }) {
  const d = big ? 16 : 11;
  return <View accessibilityLabel={on ? "connected" : "not connected"}
    style={{ width: d, height: d, borderRadius: d / 2, backgroundColor: on ? C.gradA : C.off,
      borderWidth: on ? 3 : 0, borderColor: on ? C.ring : "transparent" }} />;
}

export function Badge({ text, tone }: { text: string; tone: "ok" | "warn" | "sim" | "off" | "info" }) {
  const bg = tone === "ok" ? C.okBg : tone === "warn" ? C.warnBg : tone === "sim" ? C.simBg : tone === "info" ? C.infoBg : C.neutralBg;
  const fg = tone === "ok" ? C.green : tone === "warn" ? C.warnFg : tone === "sim" ? C.red : tone === "info" ? C.gradB : C.soft;
  return <View style={[s.badge, { backgroundColor: bg }]}><Text style={[s.badgeT, { color: fg }, tone === "sim" && { fontWeight: "800" }]}>{text}</Text></View>;
}

export function Button({ title, onPress, kind = "primary", busy, disabled }: { title: string; onPress: () => void; kind?: "primary" | "ghost" | "danger"; busy?: boolean; disabled?: boolean }) {
  const bg = kind === "primary" ? C.green : "transparent";
  const fg = kind === "primary" ? C.onGreen : kind === "danger" ? C.red : C.green;
  return (
    <Pressable accessibilityRole="button" disabled={disabled || busy} onPress={onPress}
      style={({ pressed }) => [s.btn, { backgroundColor: bg, borderColor: kind === "primary" ? C.green : kind === "danger" ? C.red : C.line, opacity: disabled ? 0.5 : pressed ? 0.8 : 1 }]}>
      {busy ? <ActivityIndicator color={fg} /> : <Text style={[s.btnT, { color: fg }]}>{title}</Text>}
    </Pressable>
  );
}

export function Field(p: TextInputProps) {
  return <TextInput placeholderTextColor={C.off} {...p} style={[s.input, p.style]} />;
}

export function H({ children }: { children: React.ReactNode }) { return <Text style={s.h}>{children}</Text>; }
export function P({ children, fine, style }: { children: React.ReactNode; fine?: boolean; style?: any }) {
  return <Text style={[fine ? s.fine : s.p, style]}>{children}</Text>;
}

export function Brand({ sub }: { sub?: string }) {
  return (
    <View style={s.brand}>
      <Image source={require("../../assets/mark.png")} style={{ width: 34, height: 34 }} accessibilityIgnoresInvertColors />
      <View><Text style={s.brandT}>Green Vision</Text>{sub ? <Text style={s.brandS}>{sub}</Text> : null}</View>
    </View>
  );
}

/** The demo banner: on every screen while demo data is showing. */
export function SimBanner() {
  return <View style={s.sim}><Text style={s.simT}>SIMULATED demo data · not measurements · nothing is sent</Text></View>;
}

const makeStyles = () => ({
  card: { backgroundColor: C.card, borderRadius: 14, padding: 14, marginBottom: 12, borderWidth: 1, borderColor: C.line },
  cardEm: { borderColor: C.green, borderWidth: 2 },
  badge: { borderRadius: 999, paddingHorizontal: 8, paddingVertical: 2, alignSelf: "flex-start" },
  badgeT: { fontSize: 11.5, fontWeight: "700" },
  btn: { borderRadius: 10, paddingVertical: 12, paddingHorizontal: 16, alignItems: "center", borderWidth: 1, marginTop: 8 },
  btnT: { fontSize: 15, fontWeight: "700" },
  input: { borderWidth: 1, borderColor: C.line, borderRadius: 10, paddingHorizontal: 12, paddingVertical: 11, fontSize: 16, color: C.ink, backgroundColor: C.card, marginTop: 8 },
  h: { fontSize: 17, fontWeight: "800", color: C.ink, marginBottom: 6 },
  p: { fontSize: 14.5, color: C.ink, lineHeight: 20 },
  fine: { fontSize: 12.5, color: C.soft, lineHeight: 17 },
  brand: { flexDirection: "row", alignItems: "center", gap: 10 },
  brandT: { fontSize: 20, fontWeight: "800", color: C.ink },
  brandS: { fontSize: 12.5, color: C.soft },
  sim: { backgroundColor: C.red, paddingVertical: 6, paddingHorizontal: 10 },
  simT: { color: "#ffffff", fontWeight: "800", fontSize: 12.5, textAlign: "center" },
  screen: { flex: 1, backgroundColor: C.bg },
  pad: { padding: 14, paddingBottom: 40 },
  row: { flexDirection: "row", alignItems: "center", gap: 8 }
} as const);
export const s = StyleSheet.create(makeStyles());

/** Switch every colour to light or dark. Call before rendering screens. */
export function applyScheme(dark: boolean) {
  isDark = dark;
  Object.assign(C, dark ? DARK : LIGHT);
  Object.assign(s, StyleSheet.create(makeStyles()));
}
