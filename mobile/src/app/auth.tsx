/* greenvision://auth?token=…&state=… lands here: the page the sign-in email
   opens hands the token to the app (worker /auth/verify). */
import React, { useEffect, useRef, useState } from "react";
import { ActivityIndicator, View } from "react-native";
import { router, useLocalSearchParams } from "expo-router";
import { useAuth } from "@/lib/auth";
import { Button, C, Card, P, s } from "@/components/ui";

export default function AuthCallback() {
  const { token, state } = useLocalSearchParams<{ token?: string; state?: string }>();
  const { ready, complete } = useAuth();
  const [msg, setMsg] = useState("");
  const done = useRef(false);
  useEffect(() => {
    if (!ready || done.current) return;
    done.current = true;
    const link = "greenvision://auth?token=" + encodeURIComponent(String(token || "")) + "&state=" + encodeURIComponent(String(state || ""));
    complete(link).then(r => { if (r.ok) router.replace("/"); else setMsg(r.msg); });
  }, [ready, token, state, complete]);
  return (
    <View style={[s.screen, s.pad]}>
      {msg ? <Card><P>{msg}</P><Button title="Back to sign-in" onPress={() => router.replace("/sign-in")} /></Card>
           : <ActivityIndicator color={C.green} style={{ marginTop: 40 }} />}
    </View>
  );
}
