/* The Terms of Use and Privacy Notice shown in the app: the same text as the
   desktop app and the website (one source, <template id="gvTermsDoc"> in the
   studio's index.html, copied by scripts/sync-terms.mjs into terms-text.ts).
   A new TERMS_VERSION there asks everyone to accept again. The text is a
   DRAFT with [Owner to …] items until the owner finalises it. */
export interface Section { h: string; p: string[] }
export { TERMS, PRIVACY, TERMS_VERSION } from "./terms-text";

export const SUPPORT_EMAIL = "greenvision.support@gmail.com";
export const TERMS_URL = "https://rkthegoat837.github.io/green-vision-releases/terms.html";
export const PRIVACY_URL = "https://rkthegoat837.github.io/green-vision-releases/privacy.html";
