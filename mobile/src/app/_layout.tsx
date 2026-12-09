import React from "react";
import { Stack } from "expo-router";
import { StatusBar } from "expo-status-bar";
import { SafeAreaProvider } from "react-native-safe-area-context";
import { AuthProvider } from "@/lib/auth";
import { KitProvider } from "@/lib/kitdata";
import { C } from "@/components/ui";

export default function Root() {
  return (
    <SafeAreaProvider>
      <AuthProvider>
        <KitProvider>
          <StatusBar style="dark" />
          <Stack screenOptions={{ headerTintColor: C.ink, headerStyle: { backgroundColor: C.bg }, contentStyle: { backgroundColor: C.bg } }}>
            <Stack.Screen name="(tabs)" options={{ headerShown: false }} />
            <Stack.Screen name="sign-in" options={{ headerShown: false }} />
            <Stack.Screen name="auth" options={{ title: "Signing in" }} />
            <Stack.Screen name="module/[dev]" options={{ title: "Module" }} />
          </Stack>
        </KitProvider>
      </AuthProvider>
    </SafeAreaProvider>
  );
}
