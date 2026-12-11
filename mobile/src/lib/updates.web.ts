/* The iPhone web app updates through its service worker (public/sw.js). */
export async function checkNow(): Promise<string> { return "The web app updates itself; reopen it to use the newest version."; }
export function useUpdateCheck() {}
