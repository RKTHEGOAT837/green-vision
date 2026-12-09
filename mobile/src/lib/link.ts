/** Token and state out of whatever was pasted or opened: the greenvision://
    callback, the https …/auth/verify?token= link from the email, or a bare token. */
export function parseLink(text: string): { token: string | null; state: string | null } {
  const s = String(text || "").trim();
  const m = s.match(/[?&]token=([^&\s#]+)/);
  const st = s.match(/[?&]state=([^&\s#]+)/);
  if (m) return { token: decodeURIComponent(m[1]), state: st ? decodeURIComponent(st[1]) : null };
  if (/^[A-Za-z0-9_-]{20,}$/.test(s)) return { token: s, state: null };
  return { token: null, state: null };
}

