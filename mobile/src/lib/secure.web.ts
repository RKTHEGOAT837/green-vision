/* The iPhone web app has no keychain: the sign-in is kept in this web app's
   own storage, which iOS keeps separate from Safari's for a Home Screen app. */
const ls = () => (typeof window !== "undefined" ? window.localStorage : null);
export const secureGet = async (k: string) => ls()?.getItem(k) ?? null;
export const secureSet = async (k: string, v: string) => { ls()?.setItem(k, v); };
export const secureDel = async (k: string) => { ls()?.removeItem(k); };
