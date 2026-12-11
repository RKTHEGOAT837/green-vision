/* Terms of Use or Privacy Notice, from Account. */
import React from "react";
import { ScrollView } from "react-native";
import { Stack, useLocalSearchParams } from "expo-router";
import { LegalText } from "@/components/Legal";
import { s } from "@/components/ui";

export default function Legal() {
  const { doc } = useLocalSearchParams<{ doc?: string }>();
  const d = doc === "privacy" ? "privacy" : "terms";
  return (
    <ScrollView style={s.screen} contentContainerStyle={s.pad}>
      <Stack.Screen options={{ title: d === "terms" ? "Terms of Use" : "Privacy Notice" }} />
      <LegalText doc={d} />
    </ScrollView>
  );
}
