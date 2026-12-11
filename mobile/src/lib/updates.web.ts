/* The web app updates through its service worker (scripts/build-web.mjs):
   it checks for a new version on every open and when the app comes back to
   the front, and reloads into it as soon as it is installed. */
export async function checkNow(): Promise<string> {
  try {
    const reg = await navigator.serviceWorker?.getRegistration();
    await reg?.update();
  } catch {}
  return "The web app updates itself: a new version loads as soon as it is published.";
}
export function useUpdateCheck() {}
