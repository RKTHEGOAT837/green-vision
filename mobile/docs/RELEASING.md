# Green Vision phone app: building, releasing and updating

The app is Expo (SDK 58, React Native 0.88) with Expo Router. It reaches
people two ways, the same as any store app:

| What changed | How it ships | Who gets it, when |
|---|---|---|
| JavaScript, text, layout, logic (`src/`) | **OTA update**: `eas update` | Every installed copy of the same app version, at its next launch |
| Native code, a new library with native parts, permissions, icon, splash, `app.config.ts`, an Expo SDK upgrade | **Store release**: new `version`, `eas build`, `eas submit` | Play Store / App Store, after review |

If you are not sure which, it is a store release. An OTA update must never
need native code the installed build lacks. `runtimeVersion` follows
`version` (the "appVersion" policy), so an update published from version
1.0.x only reaches 1.0.x builds.

---

## 1. Versioning

- **`version` in `app.config.ts`** (for example `1.0.0`) is what the stores
  show, and it is the OTA **runtime**.
  - Bump the **patch** (1.0.0 → 1.0.1) for a store release with small native
    changes.
  - Bump the **minor** (1.0 → 1.1) for new features.
  - Every bump starts a new runtime: builds on the old version stop getting
    OTA updates, so publish their last fixes before you ship the new store build.
- **Build numbers** (Android `versionCode`, iOS `buildNumber`) are kept by EAS
  (`"appVersionSource": "remote"`). The `production` profile auto-increments
  them on every build. You never edit them by hand.
- **OTA updates** carry a message. Write what changed, for example
  `eas update --channel production --environment production --message "Kit tab: clearer offline text"`.
  Account → App version shows the running update's id and date.

## 2. Channels and build profiles (`eas.json`)

| Profile | Build | Channel | Use |
|---|---|---|---|
| `development` | dev client (APK / iOS simulator) | none | Day-to-day work with `npx expo start --dev-client` |
| `preview` | APK, internal distribution | `preview` | Testers install from a link; try OTA updates here first |
| `production` | AAB (Play) / IPA (App Store) | `production` | The stores |

**OTA flow:** publish to `preview` and check it on a tester's phone. Then
publish the same commit to `production`:

```powershell
npx eas-cli@latest update --channel preview --environment preview --message "…"
npx eas-cli@latest update --channel production --environment production --message "…"
```

A bad update can be rolled back from the EAS dashboard (Updates → the
update → Roll back), or by republishing the previous commit.

**How a phone takes it:** the app checks on launch (`checkAutomatically:
ON_LOAD`) and again when it returns to the front, at most every 30 minutes
(`src/lib/updates.ts`). It downloads in the background and runs the new
code from the next launch. Account has "Check for updates" and "Restart to
use the new version".

## 3. Store release, step by step

```powershell
cd C:\gvwt163\mobile
npm ci
npm run typecheck
npm test
npx expo-doctor
# bump "version" in app.config.ts if this is a new store version
npx eas-cli@latest build --profile production --platform all
npx eas-cli@latest submit --profile production --platform android --latest
npx eas-cli@latest submit --profile production --platform ios --latest
```

- **Android** goes to the Play **internal** track as a **draft**
  (`eas.json` submit). Promote internal → closed → production in Play Console.
- **iOS** goes to App Store Connect / TestFlight. Add it to a version, then
  submit for review.

Builds run on EAS's cloud machines, including iOS on macOS, so no Mac is
needed here. Signing keys are created and kept by EAS (Android upload
keystore; iOS distribution certificate and provisioning profile). Download a
backup of the Android keystore from expo.dev → Credentials and keep it
somewhere safe.

## 4. Push notifications

The Worker sends alerts through Expo's push service (`worker/src/push.js`,
run by a 5-minute cron). Expo forwards them to Google (FCM) and Apple
(APNs), and each of those needs credentials on the EAS project:

- **Android (FCM v1):** create a Firebase project, add an Android app with
  package `in.greenvision.field`, and download `google-services.json`. Do not
  commit it; `.gitignore` already lists it. Then either:
  - upload it as an EAS **file** environment variable named
    `GOOGLE_SERVICES_JSON`, which `app.config.ts` reads; or
  - put it in `mobile/` for local builds only.

  In Firebase → Project settings → Service accounts, generate a private key.
  Upload it with `npx eas-cli@latest credentials` → Android → production →
  Google Service Account → "FCM V1".
- **iOS (APNs):** `eas build` offers to create a push key the first time.
  Say yes, or add one later with `npx eas-cli@latest credentials`.
- **Optional:** under Expo account settings → Access tokens, turn on
  "Enhanced security for push notifications" and create a token. Store it on
  the Worker as the secret `EXPO_ACCESS_TOKEN` (the owner runs
  `npx wrangler@3.114.14 secret put EXPO_ACCESS_TOKEN --name green-vision-api`).
  Without it, pushes still work.

Test it from the app: Alerts → "Turn on alerts on this phone", then "Send a
test alert".

## 5. Store listings (text ready to paste)

**App name:** Green Vision
**Subtitle / short description (≤ 80):** Your Green Vision field kit: live readings, trends and alerts.
**Category:** Productivity (Play: Tools) · **Content rating:** Everyone / 4+
**Price:** Free · **Ads:** none · **In-app purchases:** none

**Full description:**

> Green Vision puts your Green Vision field kit in your pocket.
>
> • Kit status: see whether each Hub is online and when it was last seen, with its firmware, Wi-Fi signal and queued readings. Each module has a connected or not-connected light.
> • Readings: soil wetness, soil temperature, dust, air temperature, humidity and pressure, light, WBGT heat stress, soil compaction and battery, each with 24-hour and 7-day trends.
> • Alerts: get a notification when dust passes 60 µg/m³, WBGT heat stress passes 31 °C, soil drops below 20 %, a battery falls below 3.4 V, or a Hub goes offline. These are the same lines as the Hub's own red light.
> • Map: your kit and its Sapling Tags.
> • Honest numbers: every value shows the sensor that measured it, when it was measured, and whether that sensor is calibrated. Demo data is always marked SIMULATED.
>
> Sign in with the same Green Vision account as the desktop app. There is no password: we email you a sign-in link. Activate your kit once with the code on the card in its box.

**Keywords (iOS, ≤ 100):** field kit,soil moisture,sensor,air quality,dust,heat stress,WBGT,trees,planting,environment

**Screenshots:** take them from the emulator or a phone showing the Kit,
Readings (module trends), Alerts and Map tabs. Use demo mode if no kit is to
hand: it is marked SIMULATED in the shots too, which is honest. Sizes:
- Play: phone, at least 2 shots, 1080×1920 or larger.
- App Store: 6.9″ (1320×2868) is required; 6.5″ is optional.

**Feature graphic (Play, 1024×500):** the mark on the brand gradient
(`#12b981` → `#2f7ef0`). **Icon:** `assets/icon.png` (1024×1024, opaque).

**Privacy (Play Data safety / App Store privacy label):**
- Collected: email address (account sign-in; linked to the user; not used for tracking); device push token (app functionality); field kit sensor readings (app functionality, from the user's own kit).
- Not collected: location from the phone (the app asks for no location permission; the kit's location is set on the kit), contacts, photos, ads identifiers.
- Encrypted in transit: yes (HTTPS). Hub-to-phone reads on the same Wi-Fi are plain HTTP on the local network, protected by the Hub's LAN token.
- Deletion: the user can ask from Account → "Delete my account", which emails support today. See "Owner's checklist" item 9.
- Privacy policy URL: required by both stores. Publish one; it can be a page on the releases site.

**App Review notes (iOS) / App access (Play):** reviewers cannot receive
your sign-in email or own a kit. Say: *"Tap 'Look around with demo data' on
the first screen. It shows the full app with SIMULATED data. A real account
needs an emailed sign-in link and a physical Green Vision field kit."* If a
reviewer asks for a real account, give them a test account and kit code by
email. Never put a kit code in the listing.

---

## 6. Owner's checklist: only you can do these

1. **Expo account.** Sign up at expo.dev, or use an organisation. Then, in `C:\gvwt163\mobile`:
   `npx eas-cli@latest login`, `npx eas-cli@latest init`. Paste the
   printed project id into `EAS_PROJECT_ID` (and your account name into
   `EXPO_OWNER`) in `app.config.ts`. Commit that.
2. **Google Play Console.** It costs a one-time US$25. Create the app
   "Green Vision" with package `in.greenvision.field`. Fill in the store
   listing, Data safety, content rating and target audience from section 5.
3. **Play upload for `eas submit`.** In Play Console, create a service
   account with release rights and download its JSON key as
   `mobile/play-service-account.json`. Never commit it; `.gitignore` covers
   it. The very first AAB must be uploaded by hand in Play Console (a Google
   rule); `eas submit` works after that.
4. **Apple Developer Program.** It costs US$99 a year. In App Store
   Connect, create the app with bundle id `in.greenvision.field`. Put its
   Apple ID number into `ascAppId` and your Team ID into `appleTeamId` in
   `eas.json`.
5. **Firebase for Android push.** See section 4. Upload the FCM v1 key to
   EAS credentials.
6. **First builds.** `npx eas-cli@latest build --profile production --platform all`.
   Let EAS create and keep the signing keys, and say yes to the iOS push key.
7. **Privacy policy.** Publish it and put its URL in both stores.
8. **Deploy the Worker change** (push routes and cron). See "Worker" below.
   Run the match check first, as always.
9. **Account deletion.** Apple requires deletion to start inside the app.
   Today the button emails support, and someone deletes the account by
   hand. A `/me/delete` Worker route would make this automatic.
10. **Review and submit** in both consoles.

## 7. Worker side (already in `worker/`)

- `src/push.js`: the alert rules, Expo push sending, and the routes
  `POST /field/push`, `POST /field/push/remove`, `POST /field/push/test` and
  `GET /field/alerts`. All need a signed-in account; all except remove also
  need an activated kit.
- `src/index.js`: routes to it, and has a `scheduled()` handler.
- `wrangler.toml`: `[triggers] crons = ["*/5 * * * *"]`.
- Tables (created on first use): `field_push` and `field_alert_state`.
- Tests: `node test/push.test.mjs`, which covers thresholds, sending once,
  hysteresis, Hub offline and back, dead tokens, and access rules.

## 8. Local builds (no EAS account needed)

```powershell
$env:JAVA_HOME = "C:\Program Files\Android\Android Studio\jbr"
cd C:\gvwt163\mobile
npx expo prebuild --platform android
cd android
.\gradlew.bat assembleRelease
adb install -r app\build\outputs\apk\release\app-release.apk
```

This APK is signed with the debug key. It is for the emulator and your own
phone only, never the store. It has no OTA updates and no Expo push token
until `EAS_PROJECT_ID` is set.

### Building on this Windows PC: what it takes (found 2026-12-10)

- **The SDK path has a space** (`C:\Users\Rishabh Khara\…`), so the NDK links
  through `CLANG_~1.EXE` and drops the C++ library. Point the build at a
  space-free junction: `C:\gvmsdk` → the SDK (`sdk.dir=C\:/gvmsdk` in
  `android/local.properties`).
- **Java 25 (Android Studio's JBR)** needs
  `JAVA_TOOL_OPTIONS=-Djdk.net.unixdomain.tmpdir=C:/gvtmp -Djava.net.preferIPv4Stack=true`.
  Without it, it fails with "Unable to establish loopback connection" or
  hangs on downloads.
- **Path length.** `react-native-gesture-handler` (pulled in by
  expo-router) creates an object path of 332 characters. The SDK's
  CMake 3.22.1 ships ninja 1.10, which stops at 260 characters even though
  Windows long paths are on. Fix: in Android Studio → SDK Manager → SDK
  Tools, tick "Show Package Details" and install **CMake 3.31.6** (ninja
  1.12 handles long paths). Then add `cmake.dir=C\:/gvmsdk/cmake/3.31.6`
  to `android/local.properties`. (On this PC it is unpacked from Google's
  `cmake-3.31.6-windows.zip`, sha1 1efbef16…, at `C:\gvcmake`, so the line
  is `cmake.dir=C\:/gvcmake`.)
- **Phone APK small enough to send:** build arm64 only with compressed
  native libraries, 16 MB instead of 57 MB:
  `gradlew assembleRelease -PreactNativeArchitectures=arm64-v8a -Pexpo.useLegacyPackaging=true`.
  A local release APK is signed with the debug key: fine for testing,
  but it cannot be updated by the Play Store build (uninstall it first).
- **`expo prebuild` rewrites `android/`:** keep a copy of
  `android/local.properties` (and the wrapper's `distributionUrl` if it
  points at a local Gradle zip) and put them back afterwards.
- Or skip all of this: `eas build -p android --profile preview` builds the
  APK on EAS's Linux machines.

## NFC tree stickers (1.0.1)

- A sticker holds `greenvision://sapling/<12-hex module address>` plus an
  Android application record for `in.greenvision.field`. Write one from a
  Sapling Tag's or Field Node's page ("Write NFC sticker"); use blank,
  unlocked NTAG213/215 stickers.
- Tapping a sticker: on Android it opens the app on that sapling even when
  it is closed (`plugins/with-sticker-intent.js` adds the NDEF_DISCOVERED
  filter). On iPhone, scan from Kit → "Scan a tree's NFC sticker"
  (iOS background reading only opens https links).
- It reads `GET /field/sapling/<dev>` (signed-in accounts only). For a module
  in your own kit the app shows the full readings instead.
- NFC is native code: it needs a new store/APK build, never an OTA update.
  iOS needs the "NFC Tag Reading" capability on the App ID; EAS turns it on
  from the entitlement when it manages credentials.

## Over-the-air updates (from 1.0.3)

- EAS project `c370414b-5ea3-461d-a5a5-e0ec50424db5`, owner `rk_thegoat123`. This PC is signed in with `eas login --device` (the owner approves in a browser; never type their password).
- The sideloaded APK asks the `preview` channel (`GV_CHANNEL` overrides at build time). Runtime version = app version, so an update reaches only phones on that exact version.
- Publish a JS/screen change: `npx eas-cli@latest update --channel preview --environment preview --platform android --message "..." --non-interactive`.
- Check what a phone would get: `curl https://u.expo.dev/<projectId> -H "expo-platform: android" -H "expo-runtime-version: 1.0.3" -H "expo-channel-name: preview" -H "expo-protocol-version: 1" -H "accept: multipart/mixed"`.
- Native changes (new modules, permissions, plugins) need a new APK with a new version.
- `eas update` exports into `dist/` and wipes it: keep built APKs in `apk/` (git-ignored), not `dist/`.

## Compulsory updates

- Over-the-air updates apply at once: the app fetches and restarts into a waiting update on launch and on return to the front.
- Minimum versions live in `docs/mobile-min.json` of green-vision-releases (`min_android`, `min_ios`, `min_web`). An app below its minimum shows a full-screen "Update required" screen that cannot be closed; the last minimum seen is remembered offline. Raise `min_android` only after that APK is published, or everyone is locked out with nothing to install.
- Only 1.0.3 and later have this; 1.0.0–1.0.2 cannot be forced.
