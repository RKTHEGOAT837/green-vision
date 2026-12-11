/* The Terms of Use and Privacy Policy shown in the app. Changing either one
   means bumping TERMS_VERSION, which asks everyone to accept again.
   The owner should have these reviewed before the store release. */
export const TERMS_VERSION = "2026-12-10";
export const SUPPORT_EMAIL = "greenvision.support@gmail.com";
export const TERMS_URL = "https://rkthegoat837.github.io/green-vision-releases/terms.html";

export interface Section { h: string; p: string[] }

export const TERMS: Section[] = [
  { h: "1. What Green Vision is", p: [
    "The Green Vision app shows readings from a Green Vision field kit (a Hub with Field Nodes, Sapling Tags and a Penetrometer) that is registered to your account, sends you alerts about them, and lets you look up a tree from its NFC sticker.",
    "Demo mode shows SIMULATED data. It is labelled on every screen and is not a measurement of anything."
  ]},
  { h: "2. Your account", p: [
    "You sign in with a link sent to your email address. Anyone who can open that email can sign in as you, so keep your email account secure and sign out of phones you no longer use.",
    "Kit codes and Hub tokens belong to your kit. Do not share them."
  ]},
  { h: "3. Readings are estimates", p: [
    "Field kit sensors are low-cost instruments. Each reading shows which sensor made it, when, and whether it was calibrated. Uncalibrated readings, dust (all particles, not only PM2.5) and heat stress (WBGT) are estimates.",
    "Do not use Green Vision as the only basis for decisions about health, safety, or heat exposure. Alerts can be late or can fail to arrive (for example without signal, or when notifications are off). Follow official guidance and use your own judgement."
  ]},
  { h: "4. Fair use", p: [
    "Do not try to read other people's kits, overload or probe the service, copy it in bulk, or interfere with how it works.",
    "Only put NFC stickers on trees and equipment you are allowed to. Anyone signed in to Green Vision who taps a sticker sees that sensor's newest soil reading."
  ]},
  { h: "5. Your data", p: [
    "Your readings stay yours. You let Green Vision store and process them to run the service for you, as described in the Privacy Policy below."
  ]},
  { h: "6. Updates", p: [
    "The app may download small updates by itself and apply them the next time it opens. Bigger updates come through the Play Store or the App Store."
  ]},
  { h: "7. No warranty", p: [
    "Green Vision is provided \"as is\". To the extent the law allows, we are not liable for losses caused by relying on readings or alerts, or by the service being unavailable."
  ]},
  { h: "8. Ending", p: [
    "You can stop using Green Vision at any time and ask us to delete your account (Account → Delete my account). We may suspend accounts that break these terms."
  ]},
  { h: "9. Changes", p: [
    "If these terms or the Privacy Policy change, the app asks you to read and accept them again before you continue."
  ]}
];

export const PRIVACY: Section[] = [
  { h: "What we collect", p: [
    "Your email address, to sign you in. Your sign-in is stored on this phone, in its secure storage.",
    "If you turn on alerts: this phone's push token, its platform (Android or iOS) and its time zone.",
    "Your field kit's readings and details: sensor values, times, battery, firmware, when the Hub last checked in, the kit's location set on the Hub, and the Hub's local network address and access token (so the app can read it directly on the same Wi-Fi)."
  ]},
  { h: "What we don't collect", p: [
    "The app never asks for your phone's location, camera, microphone, contacts or photos. Sapling positions you place on the map stay on this phone. There are no ads and no advertising identifiers, and we don't sell your data."
  ]},
  { h: "Who handles it", p: [
    "The Green Vision service runs on Cloudflare. Sign-in emails are sent through an email provider. Push alerts go through Expo's push service to Google (Android) or Apple (iPhone)."
  ]},
  { h: "Tree stickers", p: [
    "When someone signed in taps an NFC sticker on one of your trees, they see that sensor's newest soil moisture, soil temperature and time. They don't see your email or the rest of your kit."
  ]},
  { h: "Security", p: [
    "Everything between the app and the service uses HTTPS. Reading the Hub on your own Wi-Fi uses the local network and is protected by the Hub's access token."
  ]},
  { h: "Keeping and deleting", p: [
    "We keep your account and readings while you use Green Vision. To delete them, use Account → Delete my account or email " + SUPPORT_EMAIL + ". Signing out removes your sign-in and push token from this phone."
  ]},
  { h: "Contact", p: ["Questions about privacy or these terms: " + SUPPORT_EMAIL + "."] }
];
