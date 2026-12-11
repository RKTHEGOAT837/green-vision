/* Where the sign-in is kept. Phone: the system keychain (expo-secure-store).
   secure.web.ts is the iPhone web app's version. */
import * as SecureStore from "expo-secure-store";
export const secureGet = (k: string) => SecureStore.getItemAsync(k);
export const secureSet = (k: string, v: string) => SecureStore.setItemAsync(k, v);
export const secureDel = (k: string) => SecureStore.deleteItemAsync(k);
