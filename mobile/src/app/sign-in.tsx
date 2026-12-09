import React, { useState } from "react";
import { KeyboardAvoidingView, Platform, ScrollView, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import * as Clipboard from "expo-clipboard";
import { router } from "expo-router";
import { useAuth } from "@/lib/auth";
import { Brand, Button, C, Card, Field, H, P, s } from "@/components/ui";

export default function SignIn() {
  const { request, complete, lastEmail, setDemo, revoked } = useAuth();
  const [email, setEmail] = useState(lastEmail);
  const [sent, setSent] = useState(false);
  const [msg, setMsg] = useState("");
  const [busy, setBusy] = useState(false);
  const [link, setLink] = useState("");

  const ask = async () => {
    setBusy(true); setMsg("");
    const r = await request(email);
    setBusy(false); setMsg(r.msg); setSent(r.ok);
  };
  const finish = async (text: string) => {
    setBusy(true);
    const r = await complete(text);
    setBusy(false);
    if (r.ok) router.replace("/"); else setMsg(r.msg);
  };
  const paste = async () => { const t = await Clipboard.getStringAsync(); setLink(t); if (t) finish(t); };

  return (
    <SafeAreaView style={s.screen}>
      <KeyboardAvoidingView behavior={Platform.OS === "ios" ? "padding" : undefined} style={{ flex: 1 }}>
        <ScrollView contentContainerStyle={s.pad} keyboardShouldPersistTaps="handled">
          <View style={{ marginVertical: 18 }}><Brand sub="Field kit, on your phone" /></View>
          <Card>
            <H>Sign in</H>
            <P fine>Use the same Green Vision account as the desktop app. We email you a sign-in link; there is no password.</P>
            <Field value={email} onChangeText={setEmail} placeholder="you@example.com" keyboardType="email-address"
              autoCapitalize="none" autoComplete="email" textContentType="emailAddress" onSubmitEditing={ask} />
            <Button title={sent ? "Send another link" : "Email me a sign-in link"} onPress={ask} busy={busy && !sent} />
            {msg ? <P style={{ marginTop: 10, color: revoked ? C.red : C.ink }}>{msg}</P> : null}
          </Card>
          {sent ? (
            <Card>
              <H>Open the link</H>
              <P fine>Open the email on this phone and tap the link: it comes straight back here. If you opened it on a computer instead, copy the link from the email and paste it below.</P>
              <Field value={link} onChangeText={setLink} placeholder="Paste the link from the email" autoCapitalize="none" autoCorrect={false} />
              <View style={[s.row, { marginTop: 2 }]}>
                <View style={{ flex: 1 }}><Button kind="ghost" title="Paste" onPress={paste} /></View>
                <View style={{ flex: 1 }}><Button title="Sign in" onPress={() => finish(link)} busy={busy} disabled={!link} /></View>
              </View>
            </Card>
          ) : null}
          <Card>
            <H>No kit yet?</H>
            <P fine>Look around with demo data. It is marked SIMULATED everywhere, is not a measurement, and nothing is sent anywhere.</P>
            <Button kind="ghost" title="Look around with demo data" onPress={() => { setDemo(true); router.replace("/"); }} />
          </Card>
        </ScrollView>
      </KeyboardAvoidingView>
    </SafeAreaView>
  );
}
