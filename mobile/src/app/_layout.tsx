import React from "react";
import { Stack } from "expo-router";
import { StatusBar } from "expo-status-bar";
import { SafeAreaProvider } from "react-native-safe-area-context";
import { AuthProvider } from "@/lib/auth";
import { KitProvider } from "@/lib/kitdata";
import { ThemeProvider } from "@/lib/theme";
import { TermsGate } from "@/components/Legal";
import { ForceUpdate } from "@/components/ForceUpdate";
import { WebGate } from "@/components/WebGate";
import { C } from "@/components/ui";

export default function Root() {
  return (
    <SafeAreaProvider>
      <WebGate>
      <AuthProvider>
        <KitProvider>
          <ThemeProvider>
            {dark => (
              <>
                <StatusBar style={dark ? "light" : "dark"} />
                {/* Keyed on the theme: switching remounts every screen in the new colours. */}
                <Stack key={dark ? "dark" : "light"}
                  screenOptions={{ headerTintColor: C.ink, headerStyle: { backgroundColor: C.bg }, headerTitleStyle: { color: C.ink },
                    contentStyle: { backgroundColor: C.bg } }}>
                  <Stack.Screen name="(tabs)" options={{ headerShown: false }} />
                  <Stack.Screen name="sign-in" options={{ headerShown: false }} />
                  <Stack.Screen name="auth" options={{ title: "Signing in" }} />
                  <Stack.Screen name="module/[dev]" options={{ title: "Module" }} />
                  <Stack.Screen name="scan" options={{ title: "Scan a tree" }} />
                  <Stack.Screen name="sapling/[id]" options={{ title: "Sapling" }} />
                  <Stack.Screen name="legal" options={{ title: "Terms" }} />
                </Stack>
                <TermsGate />
                <ForceUpdate />
              </>
            )}
          </ThemeProvider>
        </KitProvider>
      </AuthProvider>
      </WebGate>
    </SafeAreaProvider>
  );
}
