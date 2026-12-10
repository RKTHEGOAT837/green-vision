/* Tapping a tree sticker (greenvision://sapling/<dev>) opens the app on that
   sapling even when it is closed. Expo's android.intentFilters always puts
   "android.intent.action." in front of the action, which would break the NFC
   action's name, so this plugin adds the filter itself. */
const { withAndroidManifest, AndroidConfig } = require("expo/config-plugins");

module.exports = function withStickerIntent(config) {
  return withAndroidManifest(config, (c) => {
    const activity = AndroidConfig.Manifest.getMainActivityOrThrow(c.modResults);
    const filters = (activity["intent-filter"] = activity["intent-filter"] || []);
    const NDEF = "android.nfc.action.NDEF_DISCOVERED";
    if (!filters.some((f) => (f.action || []).some((a) => a.$["android:name"] === NDEF))) {
      filters.push({
        action: [{ $: { "android:name": NDEF } }],
        category: [{ $: { "android:name": "android.intent.category.DEFAULT" } }],
        data: [{ $: { "android:scheme": "greenvision", "android:host": "sapling" } }]
      });
    }
    return c;
  });
};
