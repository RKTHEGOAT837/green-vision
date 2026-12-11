/* The planning assistant: questions about greening a place, answered by the
   Worker's /assistant/ask (worker/src/assistant.js) from facts it gathers
   itself — Open-Meteo weather, soil and air for the place, this account's
   own kit readings, and Green Vision's species and cost tables. Every
   answer shows the model that wrote it, its sources, and whether its
   figures passed the check against those facts. */
import React, { useEffect, useRef, useState } from "react";
import { KeyboardAvoidingView, Linking, Platform, Pressable, ScrollView, Text, View } from "react-native";
import type { ScrollViewInstance } from "react-native";
import AsyncStorage from "@react-native-async-storage/async-storage";
import { api } from "@/lib/api";
import { useAuth } from "@/lib/auth";
import { Button, C, Card, Field, P, s } from "@/components/ui";

interface Source { name: string; url?: string; kind?: string }
interface Turn { q: string; place: string; help?: boolean; a?: string; by?: string; note?: string; sources?: Source[]; grounded?: boolean; err?: string; at: number }

const KEY = "gv.assistant";
/* A greeting or a word or two is not a planning question: answered here,
   without the server (which wants at least 3 characters) or the model. */
const SMALL_TALK = /^(yo+|hi+|hii+|hey+|hello+|helo|hlo|namaste|namaskar|ok(ay)?|thanks?|thank you|ty|sup|good (morning|afternoon|evening))[\s!.?]*$/i;
const HELP = "Hi! I help with planning greenery. Ask me things like:\n- Which trees for a road median here?\n- Is it too hot to plant saplings this week?\n- Which species cope with this air pollution?\n- Do my saplings need water today?\n- What will 6-8 ft saplings of Neem cost?\nPick a place above, or type one, so I can look up its weather, soil and air.";
const CITIES = ["Ahmedabad", "Bengaluru", "Chennai", "Delhi", "Mumbai"];
const KIT = "My kit's location";
const SUGGEST = [
  "Which trees for a 2 km road median here?",
  "Is it too hot to plant saplings this week?",
  "Which species cope with this air pollution?",
  "Do my saplings need water today?",
  "What will 6-8 ft saplings of Neem and Pongamia cost?"
];

function Chip({ text, on, onPress }: { text: string; on?: boolean; onPress: () => void }) {
  return (
    <Pressable accessibilityRole="button" onPress={onPress}
      style={{ paddingVertical: 7, paddingHorizontal: 12, borderRadius: 999, borderWidth: 1, marginRight: 8, marginBottom: 8,
        borderColor: on ? C.green : C.line, backgroundColor: on ? C.green : C.card }}>
      <Text style={{ color: on ? C.onGreen : C.ink, fontWeight: "700", fontSize: 13 }}>{text}</Text>
    </Pressable>
  );
}

export default function Assistant() {
  const { user, demo } = useAuth();
  const [place, setPlace] = useState(KIT);
  const [typed, setTyped] = useState("");
  const [q, setQ] = useState("");
  const [busy, setBusy] = useState(false);
  const [turns, setTurns] = useState<Turn[]>([]);
  const scroll = useRef<ScrollViewInstance>(null);

  useEffect(() => {
    AsyncStorage.getItem(KEY).then(v => { try { const t = JSON.parse(v || "[]"); if (Array.isArray(t)) setTurns(t.slice(-20)); } catch {} });
  }, []);
  const save = (t: Turn[]) => { setTurns(t); AsyncStorage.setItem(KEY, JSON.stringify(t.slice(-20))).catch(() => {}); };

  const where = typed.trim() || (place === KIT ? "" : place);
  async function ask(text?: string) {
    const question = (text ?? q).trim();
    if (!question || busy || !user) return;
    if (question.length < 3 || SMALL_TALK.test(question)) {
      setQ("");
      save([...turns, { q: question, place: "", help: true, a: HELP, at: Date.now() }]);
      setTimeout(() => scroll.current?.scrollToEnd({ animated: true }), 50);
      return;
    }
    setBusy(true); setQ("");
    const label = where || KIT;
    const pending: Turn = { q: question, place: label, at: Date.now() };
    const list = [...turns, pending];
    setTurns(list);
    setTimeout(() => scroll.current?.scrollToEnd({ animated: true }), 50);
    const r = await api("/assistant/ask", { method: "POST", session: user.session, timeoutMs: 45000,
      body: { question, place: where || undefined, lang: "en" } });
    const done: Turn = r.status === 200 && r.j && r.j.reply
      ? { ...pending, a: String(r.j.reply), by: String(r.j.written_by || ""), note: r.j.ai_note ? String(r.j.ai_note) : undefined, sources: r.j.sources || [], grounded: r.j.grounded !== false,
          place: r.j.place ? r.j.place.name : (where ? label + " (not found)" : "no place") }
      : { ...pending, err: r.status === 0 ? "No connection. Try again when you are online."
          : r.status === 404 || r.status === 503 ? "The assistant is not switched on on the Green Vision server yet. It will work here as soon as it is, with no app update needed."
          : (r.j && r.j.error) || "The assistant could not answer (" + r.status + ")." };
    save([...turns, done]);
    setBusy(false);
    setTimeout(() => scroll.current?.scrollToEnd({ animated: true }), 50);
  }

  if (!user) {
    return (
      <ScrollView style={s.screen} contentContainerStyle={s.pad}>
        <Card><Text style={{ fontSize: 17, fontWeight: "800", color: C.ink, marginBottom: 6 }}>Planning assistant</Text>
          <P>{demo ? "The assistant needs a signed-in account with a field kit: it answers from your kit's readings and live data for your place, so it is not part of the demo."
                   : "Sign in to use the assistant."}</P></Card>
      </ScrollView>
    );
  }

  return (
    <KeyboardAvoidingView style={{ flex: 1, backgroundColor: C.bg }} behavior={Platform.OS === "ios" ? "padding" : undefined} keyboardVerticalOffset={90}>
      <ScrollView ref={scroll} style={s.screen} contentContainerStyle={[s.pad, { paddingBottom: 24 }]} keyboardShouldPersistTaps="handled">
        <Card>
          <Text style={{ fontSize: 17, fontWeight: "800", color: C.ink, marginBottom: 4 }}>Ask about greening a place</Text>
          <P fine>Trees and species, heat, air, soil, water and costs. Answers use live weather, soil and air for the place, your kit's readings,
            and Green Vision's species and cost tables, and only quote figures from those: each one is checked.</P>
          <Text style={{ color: C.soft, fontWeight: "700", fontSize: 12, marginTop: 12, marginBottom: 6 }}>PLACE</Text>
          <View style={{ flexDirection: "row", flexWrap: "wrap" }}>
            {[KIT, ...CITIES].map(c => <Chip key={c} text={c} on={!typed.trim() && place === c} onPress={() => { setPlace(c); setTyped(""); }} />)}
          </View>
          <Field placeholder="Or type a place, e.g. Vastrapur, Ahmedabad" value={typed} onChangeText={setTyped} autoCapitalize="words" />
        </Card>

        {!turns.length ? (
          <View style={{ marginTop: 4 }}>
            <Text style={{ color: C.soft, fontWeight: "700", fontSize: 12, marginBottom: 8 }}>TRY</Text>
            <View style={{ flexDirection: "row", flexWrap: "wrap" }}>
              {SUGGEST.map(t => <Chip key={t} text={t} onPress={() => ask(t)} />)}
            </View>
          </View>
        ) : null}

        {turns.map((t, i) => (
          <View key={t.at + ":" + i} style={{ marginTop: 10 }}>
            <View style={{ alignSelf: "flex-end", maxWidth: "88%", backgroundColor: C.green, borderRadius: 14, paddingVertical: 9, paddingHorizontal: 12 }}>
              <Text style={{ color: C.onGreen, fontSize: 15 }}>{t.q}</Text>
              {t.place ? <Text style={{ color: C.onGreen, opacity: 0.8, fontSize: 11, marginTop: 3 }}>{t.place}</Text> : null}
            </View>
            {t.a || t.err ? (
              <Card style={{ marginTop: 8 }}>
                {t.err ? <P style={{ color: C.red }}>{t.err}</P> : <Text style={{ color: C.ink, fontSize: 15, lineHeight: 22 }}>{t.a}</Text>}
                {t.a && !t.help ? (
                  <View style={{ marginTop: 10, borderTopWidth: 1, borderTopColor: C.line, paddingTop: 8 }}>
                    <Text style={{ color: t.grounded ? C.green : C.warnFg, fontSize: 12, fontWeight: "700" }}>
                      {t.grounded ? "✓ Every figure checked against the sources below" : "AI answer withheld: figures could not be checked"}</Text>
                    <Text style={{ color: C.soft, fontSize: 12, marginTop: 4 }}>{t.note || "Written by " + (t.by || "Green Vision")}</Text>
                    {(t.sources || []).map((src, k) => (
                      <Text key={k} style={{ color: C.soft, fontSize: 12, marginTop: 2 }}
                        onPress={src.url ? () => Linking.openURL(src.url!) : undefined}>• {src.kind ? src.kind + ": " : ""}{src.name}</Text>
                    ))}
                  </View>
                ) : null}
              </Card>
            ) : (
              <Card style={{ marginTop: 8 }}><P fine>Looking up the place and thinking…</P></Card>
            )}
          </View>
        ))}
        {turns.length ? <Button kind="ghost" title="Clear conversation" onPress={() => save([])} /> : null}
      </ScrollView>
      <View style={{ flexDirection: "row", alignItems: "center", padding: 10, borderTopWidth: 1, borderTopColor: C.line, backgroundColor: C.card }}>
        <View style={{ flex: 1, marginRight: 8 }}>
          <Field placeholder="Ask a planning question" value={q} onChangeText={setQ} onSubmitEditing={() => ask()} returnKeyType="send" style={{ marginBottom: 0 }} />
        </View>
        <View style={{ width: 84 }}><Button title="Ask" busy={busy} disabled={!q.trim()} onPress={() => ask()} /></View>
      </View>
    </KeyboardAvoidingView>
  );
}
