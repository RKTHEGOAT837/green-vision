/* Terms of Use and Privacy Notice: the first-launch prompt (TermsGate) and
   the text itself (LegalText), which Account → Terms / Privacy also shows. */
import React, { useEffect, useRef, useState } from "react";
import { Animated, Linking, Modal, Pressable, ScrollView, Text, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import AsyncStorage from "@react-native-async-storage/async-storage";
import { PRIVACY, PRIVACY_URL, Section, TERMS, TERMS_URL, TERMS_VERSION } from "@/lib/terms";
import { Brand, Button, C, P, s } from "./ui";

const KEY = "gv.terms";

export function LegalText({ doc }: { doc: "terms" | "privacy" }) {
  const list: Section[] = doc === "terms" ? TERMS : PRIVACY;
  const url = doc === "terms" ? TERMS_URL : PRIVACY_URL;
  return (
    <View>
      {list.map((x, n) => x.h === "Draft" ? (
        <View key={n} style={{ backgroundColor: C.warnBg, borderRadius: 10, padding: 10, marginBottom: 12 }}>
          <Text style={{ color: C.warnFg, fontWeight: "700", fontSize: 13 }}>{x.p.join(" ")}</Text>
        </View>
      ) : (
        <View key={n} style={{ marginBottom: 12 }}>
          {x.h ? <Text style={{ fontSize: 15, fontWeight: "800", color: C.ink, marginBottom: 4 }}>{x.h}</Text> : null}
          {x.p.map((p, i) => <P key={i} style={{ marginBottom: 6 }}>{p}</P>)}
        </View>
      ))}
      <P fine>Version {TERMS_VERSION}. Also online at{" "}
        <Text style={{ color: C.green, textDecorationLine: "underline" }} onPress={() => Linking.openURL(url)}>{url.replace("https://", "")}</Text></P>
    </View>
  );
}

/** Shown over the app until this version of the terms is accepted. Deep
    links (the sign-in callback, a tree sticker) still arrive underneath. */
export function TermsGate() {
  const [state, setState] = useState<"loading" | "ask" | "ok">("loading");
  const [doc, setDoc] = useState<"terms" | "privacy">("terms");
  const [agreed, setAgreed] = useState(false);
  const [declined, setDeclined] = useState(false);
  const insets = useSafeAreaInsets();
  const fade = useRef(new Animated.Value(0)).current;

  useEffect(() => {
    AsyncStorage.getItem(KEY).then(v => setState(v === TERMS_VERSION ? "ok" : "ask")).catch(() => setState("ask"));
  }, []);
  useEffect(() => { if (state === "ask") Animated.timing(fade, { toValue: 1, duration: 350, useNativeDriver: true }).start(); }, [state]);

  if (state !== "ask") return null;
  const accept = async () => {
    await AsyncStorage.setItem(KEY, TERMS_VERSION).catch(() => {});
    setState("ok");
  };

  return (
    <Modal visible animationType="slide" onRequestClose={() => setDeclined(true)} statusBarTranslucent>
      <Animated.View style={[s.screen, { opacity: fade, paddingTop: insets.top + 12, paddingBottom: insets.bottom + 10 }]}>
        <View style={{ paddingHorizontal: 18 }}>
          <Brand sub="Before you start" />
          <Text style={{ fontSize: 22, fontWeight: "800", color: C.ink, marginTop: 16 }}>Terms of Use and Privacy</Text>
          <P fine style={{ marginTop: 4 }}>Please read and accept these to use Green Vision.</P>
          <View style={{ flexDirection: "row", backgroundColor: C.neutralBg, borderRadius: 10, padding: 3, marginTop: 12 }}>
            {(["terms", "privacy"] as const).map(k => (
              <Pressable key={k} onPress={() => setDoc(k)} accessibilityRole="tab" accessibilityState={{ selected: doc === k }}
                style={{ flex: 1, paddingVertical: 8, borderRadius: 8, alignItems: "center", backgroundColor: doc === k ? C.card : "transparent" }}>
                <Text style={{ fontWeight: "700", color: doc === k ? C.ink : C.soft }}>{k === "terms" ? "Terms of Use" : "Privacy Notice"}</Text>
              </Pressable>
            ))}
          </View>
        </View>
        <ScrollView style={{ flex: 1, marginTop: 10 }} contentContainerStyle={{ paddingHorizontal: 18, paddingBottom: 12 }}>
          <LegalText doc={doc} />
        </ScrollView>
        <View style={{ paddingHorizontal: 18, borderTopWidth: 1, borderTopColor: C.line, paddingTop: 10 }}>
          <Pressable onPress={() => setAgreed(a => !a)} accessibilityRole="checkbox" accessibilityState={{ checked: agreed }}
            style={{ flexDirection: "row", alignItems: "center", gap: 10, paddingVertical: 6 }}>
            <View style={{ width: 24, height: 24, borderRadius: 6, borderWidth: 2, borderColor: agreed ? C.green : C.off,
              backgroundColor: agreed ? C.green : "transparent", alignItems: "center", justifyContent: "center" }}>
              {agreed ? <Text style={{ color: C.onGreen, fontWeight: "900", fontSize: 15 }}>✓</Text> : null}
            </View>
            <Text style={{ flex: 1, color: C.ink, fontSize: 14 }}>I have read and agree to the Terms of Use and the Privacy Notice.</Text>
          </Pressable>
          <Button title="Accept and continue" disabled={!agreed} onPress={accept} />
          {declined
            ? <P fine style={{ marginTop: 8, textAlign: "center" }}>Green Vision can't be used without accepting. You can close the app, or read the terms again and accept.</P>
            : <Button kind="ghost" title="Decline" onPress={() => setDeclined(true)} />}
        </View>
      </Animated.View>
    </Modal>
  );
}
