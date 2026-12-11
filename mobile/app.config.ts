import type { ExpoConfig } from "expo/config";

/* Green Vision for phones.

   VERSIONS (see docs/RELEASING.md):
   - `version` is what the stores show. Bump it for every store release.
   - runtimeVersion follows it ("appVersion" policy), so an over-the-air
     update only reaches builds of the same version: a JS change that needs
     new native code must ship as a new store version, never as an update.
   - Build numbers (Android versionCode, iOS buildNumber) are kept by EAS
     ("appVersionSource": "remote" in eas.json) and go up on every build.

   EAS_PROJECT_ID: paste the id `eas init` prints (it is public, not a
   secret) once the project exists on the owner's Expo account. Until then
   the app still builds and runs (local builds, the emulator); it just has
   no update server and no Expo push token, and says so in Account. */
const EAS_PROJECT_ID = "c370414b-5ea3-461d-a5a5-e0ec50424db5";
const EXPO_OWNER = "rk_thegoat123";          // the Expo account or organisation name
const projectId = process.env.EAS_PROJECT_ID || EAS_PROJECT_ID;

const config: ExpoConfig = {
  name: "Green Vision",
  slug: "green-vision",
  owner: process.env.EXPO_OWNER || EXPO_OWNER || undefined,
  version: "1.0.3",
  scheme: "greenvision",
  orientation: "portrait",
  icon: "./assets/icon.png",
  userInterfaceStyle: "automatic",
  backgroundColor: "#f4f8f6",
  runtimeVersion: { policy: "appVersion" },
  updates: projectId
    ? { url: `https://u.expo.dev/${projectId}`, checkAutomatically: "ON_LOAD", fallbackToCacheTimeout: 0,
        // The channel a locally built APK asks for (EAS builds set their own
        // from eas.json). The sideloaded beta APK follows "preview".
        requestHeaders: { "expo-channel-name": process.env.GV_CHANNEL || "preview" } }
    : { enabled: false },
  ios: {
    bundleIdentifier: "in.greenvision.field",
    supportsTablet: false,
    infoPlist: {
      ITSAppUsesNonExemptEncryption: false,
      // The Hub serves readings on its own Wi-Fi over plain http (a private
      // address), which is how this app shows Wi-Fi signal and queued readings.
      NSAppTransportSecurity: { NSAllowsLocalNetworking: true },
      NSLocalNetworkUsageDescription:
        "Green Vision reads your field kit's Hub directly when your phone is on the same Wi-Fi, to show its signal, queued readings and modules.",
      UIBackgroundModes: ["remote-notification"]
    }
    // NFC reading (NFCReaderUsageDescription and the entitlement) comes from
    // the react-native-nfc-manager plugin below.
  },
  android: {
    package: "in.greenvision.field",
    adaptiveIcon: {
      backgroundColor: "#12b981",
      foregroundImage: "./assets/android-icon-foreground.png",
      backgroundImage: "./assets/android-icon-background.png",
      monochromeImage: "./assets/android-icon-monochrome.png"
    },
    versionCode: 4,             // local builds only; EAS keeps its own count
    predictiveBackGestureEnabled: false,
    permissions: ["android.permission.POST_NOTIFICATIONS"],
    blockedPermissions: ["android.permission.RECORD_AUDIO", "android.permission.ACCESS_FINE_LOCATION",
      "android.permission.ACCESS_COARSE_LOCATION", "android.permission.CAMERA"],
    // Firebase config for push on Android. The file is the owner's (never
    // committed); EAS gets it as a file environment variable. See RELEASING.md.
    googleServicesFile: process.env.GOOGLE_SERVICES_JSON || undefined
  },
  // The iPhone Home Screen web app (scripts/build-web.mjs): one page, served
  // from GV_WEB_BASE (e.g. /green-vision-releases/ios) on GitHub Pages.
  web: { favicon: "./assets/favicon.png", output: "single", bundler: "metro", name: "Green Vision", shortName: "Green Vision",
    themeColor: "#0e9f6e", backgroundColor: "#f4f8f6" },
  plugins: [
    "expo-router",
    "expo-secure-store",
    ["expo-notifications", { icon: "./assets/notification-icon.png", color: "#0e9f6e", defaultChannel: "alerts" }],
    // Tree stickers (NFC): read on Android and iPhone, write on both.
    ["react-native-nfc-manager", { nfcPermission: "Green Vision reads the NFC sticker on a tree to show that sapling's soil readings, and writes new stickers for your Sapling Tags." }],
    // A tree sticker (greenvision://sapling/<dev>) opens this app on that sapling.
    "./plugins/with-sticker-intent",
    ["expo-splash-screen", { image: "./assets/splash-icon.png", imageWidth: 160, backgroundColor: "#f4f8f6", dark: { image: "./assets/splash-icon.png", backgroundColor: "#0a1411" } }],
    // Plain http to the Hub's private address on the local Wi-Fi (Android).
    ["expo-build-properties", { android: { usesCleartextTraffic: true } }]
  ],
  experiments: { typedRoutes: false, ...(process.env.GV_WEB_BASE ? { baseUrl: process.env.GV_WEB_BASE } : {}) },
  extra: {
    apiBase: process.env.GV_API_BASE || "https://green-vision-api.greenvision-rk.workers.dev",
    ...(projectId ? { eas: { projectId } } : {})
  }
};

export default config;
