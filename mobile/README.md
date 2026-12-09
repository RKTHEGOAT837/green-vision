# Green Vision: phone app (Android and iOS)

Monitor a Green Vision field kit from a phone: Hub and module status,
readings with 24 h and 7 day trends, push alerts, and a map. It uses the
same account and API as the desktop app (`worker/src/index.js`):

| Screen | What | Where the data comes from |
|---|---|---|
| Sign in | Email link, as on the desktop (`desktop/auth.js`) | `/auth/request`, `/auth/exchange`; the link comes back via `greenvision://auth` or is pasted |
| Kit | Activation; each Hub (online / last seen, firmware, Wi-Fi signal, queued readings), each module's connected light | `/field/status`, `/field/activate`, `/field/latest`; the Hub's own `/api/devices` on the same Wi-Fi |
| Readings | Latest value per sensor, labelled with sensor, time, calibrated / SIMULATED; trends | `/field/latest?days=7`, then every minute |
| Alerts | Current alerts, push on/off, test | Computed here and by the Worker cron (`worker/src/push.js`) |
| Map | Kit marker; Sapling Tags placed on this phone | The kit location in the readings |
| Account | Sign out, version and OTA status, support, account deletion request | |

The rules that matter are the desktop's. They live in `src/lib/kit.ts` and
are tested in `test/kit.test.ts`:
- **Thresholds:** dust > 60, WBGT > 31, soil < 20 %, battery < 3.4 V.
- **Module connected:** heard within twice its wake interval plus a minute.
- **Hub online:** checked in within the last 7 minutes.
- **Honest labels:** every number says what measured it, when, and whether
  that sensor is calibrated.

## Develop

```powershell
cd C:\gvwt163\mobile
npm install
npm run typecheck
npm test
npx expo run:android      # dev build on the emulator or a USB phone
```

Releasing, OTA updates, versioning, store listings and the owner's
checklist are in [docs/RELEASING.md](docs/RELEASING.md).
