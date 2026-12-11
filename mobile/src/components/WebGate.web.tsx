/* The iPhone web app opens only as a Home Screen app.

   - iPhone or iPad, launched from the Home Screen (standalone): the app.
   - iPhone or iPad in Safari: only an "Add to Home Screen" guide.
   - Anything else (Android, Windows, Mac): a pointer to the Android app or
     the desktop download.

   This is a client-side check for a real-app feel, not security: the page's
   code can be read by anyone. The kit's data stays protected by account
   sign-in on the server, exactly as in the phone apps. */
import React, { useEffect, useState } from "react";

type Mode = "app" | "install" | "other";

function detect(): Mode {
  const nav: any = navigator;
  // Testing aid, honoured only on this computer (never on the live site).
  if (/^(localhost|127\.0\.0\.1|\[::1\])$/.test(location.hostname)) {
    const q = new URLSearchParams(location.search).get("gvsim");
    if (q) sessionStorage.setItem("gvsim", q);
    const sim = sessionStorage.getItem("gvsim");
    if (sim === "ios-app") return "app";
    if (sim === "ios") return "install";
    if (sim === "other") return "other";
  }
  const ua = nav.userAgent || "";
  const iOS = /iPad|iPhone|iPod/.test(ua) || (nav.platform === "MacIntel" && (nav.maxTouchPoints || 0) > 1);
  const standalone = nav.standalone === true || (window.matchMedia && window.matchMedia("(display-mode: standalone)").matches);
  if (!iOS) return "other";
  return standalone ? "app" : "install";
}
const isIPad = () => /iPad/.test(navigator.userAgent) || (navigator.platform === "MacIntel" && (navigator.maxTouchPoints || 0) > 1);
const isAndroid = () => /Android/i.test(navigator.userAgent);

export function WebGate({ children }: { children: React.ReactNode }) {
  const [mode, setMode] = useState<Mode | null>(null);
  useEffect(() => { setMode(detect()); }, []);
  if (mode === null) return null;
  if (mode === "app") return <>{children}</>;
  return mode === "install" ? <Install /> : <Other />;
}

const BASE = "./";
const SITE = "../";   // the releases site's download page, one level up from /ios/

function Shell({ children, outside }: { children: React.ReactNode; outside?: React.ReactNode }) {
  return (
    <div className="gv-gate">
      <style>{CSS}</style>
      <div className="gv-orb a" /><div className="gv-orb b" /><div className="gv-orb c" />
      <main className="gv-card">{children}</main>
      {outside}
    </div>
  );
}

function Icon() {
  return <img className="gv-icon" src={BASE + "icons/icon-512.png"} alt="Green Vision" width={96} height={96} />;
}

function ShareGlyph() {
  return (
    <svg viewBox="0 0 24 24" width="22" height="22" aria-hidden="true">
      <path d="M12 3v12M8 7l4-4 4 4" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
      <path d="M6 11H5v9h14v-9h-1" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}
function AddGlyph() {
  return (
    <svg viewBox="0 0 24 24" width="22" height="22" aria-hidden="true">
      <rect x="4" y="4" width="16" height="16" rx="4" fill="none" stroke="currentColor" strokeWidth="2" />
      <path d="M12 8v8M8 12h8" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
    </svg>
  );
}

function Install() {
  const ipad = isIPad();
  return (
    <Shell outside={!ipad ? <div className="gv-arrow" aria-hidden="true">↓</div> : <div className="gv-arrow up" aria-hidden="true">↑</div>}>
      <Icon />
      <h1>Green Vision for iPhone</h1>
      <p className="gv-sub">Add it to your Home Screen to open it like an app. <span className="gv-beta">Beta</span></p>
      <ol className="gv-steps">
        <li style={{ animationDelay: ".15s" }}><span className="gv-n">1</span><span>Tap <b>Share</b> <span className="gv-glyph"><ShareGlyph /></span> {ipad ? "at the top of Safari" : "in Safari's toolbar"}</span></li>
        <li style={{ animationDelay: ".3s" }}><span className="gv-n">2</span><span>Scroll down and tap <b>Add to Home Screen</b> <span className="gv-glyph"><AddGlyph /></span></span></li>
        <li style={{ animationDelay: ".45s" }}><span className="gv-n">3</span><span>Tap <b>Add</b>, then open <b>Green Vision</b> from your Home Screen</span></li>
      </ol>
      <div className="gv-phone" aria-hidden="true">
        <div className="gv-screen">
          <div className="gv-sheet">
            <div className="gv-row"><span className="gv-glyph"><AddGlyph /></span>Add to Home Screen</div>
          </div>
        </div>
        <div className="gv-tap" />
      </div>
      <p className="gv-fine">The app only opens from the Home Screen. In Safari you'll just see this page. Using Chrome on iPhone? Open this page in Safari to add it.</p>
    </Shell>
  );
}

function Other() {
  const android = isAndroid();
  return (
    <Shell>
      <Icon />
      <h1>This is the iPhone app</h1>
      <p className="gv-sub">Green Vision's web app is made for iPhone and iPad and opens from their Home Screen.</p>
      <div className="gv-links">
        <a className={"gv-btn" + (android ? " primary" : "")} href={SITE + "#android"}>Android app (beta)</a>
        <a className={"gv-btn" + (!android ? " primary" : "")} href={SITE}>Windows and Mac app</a>
      </div>
      <p className="gv-fine">On an iPhone or iPad? Open this page in Safari there.</p>
    </Shell>
  );
}

const CSS = `
.gv-gate{position:fixed;inset:0;overflow:auto;display:flex;align-items:center;justify-content:center;
  padding:calc(24px + env(safe-area-inset-top)) 20px calc(64px + env(safe-area-inset-bottom));
  font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;color:#0f2a22;
  background:radial-gradient(120% 80% at 10% 0%,#d9f7ea 0%,#f4f8f6 45%,#eaf1fd 100%)}
@media (prefers-color-scheme:dark){.gv-gate{color:#e4f1eb;background:radial-gradient(120% 80% at 10% 0%,#0f3527 0%,#0a1411 50%,#0f1c33 100%)}
  .gv-card{background:rgba(18,32,27,.72)!important;border-color:rgba(46,201,143,.25)!important}.gv-steps li{background:rgba(255,255,255,.04)!important}
  .gv-sub,.gv-fine{color:#93a89f!important}.gv-btn{background:#12201b!important;color:#e4f1eb!important;border-color:#22342d!important}
  .gv-phone{border-color:#2ec98f!important}.gv-screen{background:#0f1c18!important}.gv-sheet{background:#22342d!important}.gv-row{color:#e4f1eb!important}}
.gv-orb{position:fixed;border-radius:50%;filter:blur(40px);opacity:.55;animation:gvFloat 12s ease-in-out infinite;pointer-events:none}
.gv-orb.a{width:260px;height:260px;background:#12b981;top:-80px;left:-60px}
.gv-orb.b{width:220px;height:220px;background:#2f7ef0;bottom:-70px;right:-50px;animation-delay:-4s}
.gv-orb.c{width:140px;height:140px;background:#7ee0b5;top:40%;right:10%;animation-delay:-8s;opacity:.35}
@keyframes gvFloat{0%,100%{transform:translate(0,0) scale(1)}50%{transform:translate(18px,-22px) scale(1.08)}}
.gv-card{position:relative;max-width:420px;width:100%;text-align:center;padding:28px 22px;border-radius:28px;
  background:rgba(255,255,255,.72);border:1px solid rgba(14,159,110,.18);backdrop-filter:blur(18px);-webkit-backdrop-filter:blur(18px);
  box-shadow:0 20px 60px rgba(15,42,34,.15);animation:gvIn .6s cubic-bezier(.2,.8,.2,1) both}
@keyframes gvIn{from{opacity:0;transform:translateY(18px) scale(.97)}to{opacity:1;transform:none}}
.gv-icon{width:96px;height:96px;border-radius:22px;box-shadow:0 10px 30px rgba(18,185,129,.4);animation:gvPop .7s .1s cubic-bezier(.2,1.4,.4,1) both}
@keyframes gvPop{from{transform:scale(.6) rotate(-8deg);opacity:0}to{transform:none;opacity:1}}
h1{font-size:26px;margin:16px 0 6px;font-weight:800;letter-spacing:-.02em;
  background:linear-gradient(90deg,#12b981,#2f7ef0);-webkit-background-clip:text;background-clip:text;color:transparent}
.gv-sub{margin:0 0 18px;color:#5c7168;font-size:15px;line-height:1.45}
.gv-beta{display:inline-block;font-size:11px;font-weight:800;color:#2f7ef0;background:rgba(47,126,240,.12);border-radius:999px;padding:2px 8px;vertical-align:middle}
.gv-steps{list-style:none;padding:0;margin:0 0 18px;text-align:left}
.gv-steps li{display:flex;gap:12px;align-items:center;padding:12px 14px;margin-bottom:8px;border-radius:16px;background:rgba(14,159,110,.07);
  font-size:15px;line-height:1.4;animation:gvIn .5s both}
.gv-n{flex:none;width:28px;height:28px;border-radius:50%;display:grid;place-items:center;font-weight:800;color:#fff;
  background:linear-gradient(135deg,#12b981,#2f7ef0)}
.gv-glyph{display:inline-flex;vertical-align:middle;color:#2f7ef0}
.gv-phone{position:relative;width:150px;height:110px;margin:0 auto 14px;border-radius:22px 22px 0 0;border:4px solid #0f2a22;border-bottom:0;overflow:hidden}
.gv-screen{position:absolute;inset:0;background:#fff}
.gv-sheet{position:absolute;left:8px;right:8px;bottom:-60px;height:56px;border-radius:12px;background:#f1f4f3;animation:gvSheet 3.2s ease-in-out infinite}
.gv-row{display:flex;align-items:center;gap:6px;padding:16px 10px;font-size:11px;font-weight:700;color:#0f2a22}
@keyframes gvSheet{0%,15%{bottom:-60px}35%,80%{bottom:10px}100%{bottom:-60px}}
.gv-tap{position:absolute;width:26px;height:26px;border-radius:50%;background:rgba(47,126,240,.35);left:50%;margin-left:-13px;bottom:22px;
  animation:gvTap 3.2s ease-in-out infinite;opacity:0}
@keyframes gvTap{0%,45%{opacity:0;transform:scale(.4)}55%{opacity:1;transform:scale(1)}70%,100%{opacity:0;transform:scale(1.6)}}
.gv-fine{font-size:12.5px;color:#5c7168;line-height:1.45;margin:6px 0 0}
.gv-arrow{position:fixed;z-index:2;left:50%;bottom:calc(10px + env(safe-area-inset-bottom));transform:translateX(-50%);font-size:30px;font-weight:800;color:#2f7ef0;
  animation:gvBob 1.4s ease-in-out infinite}
.gv-arrow.up{bottom:auto;top:calc(6px + env(safe-area-inset-top));left:auto;right:64px;transform:none}
@keyframes gvBob{0%,100%{translate:0 0}50%{translate:0 8px}}
.gv-links{display:flex;flex-direction:column;gap:10px;margin:4px 0 12px}
.gv-btn{display:block;padding:14px 16px;border-radius:14px;font-weight:700;text-decoration:none;color:#0f2a22;background:#fff;border:1px solid #dfe8e4;
  transition:transform .15s}
.gv-btn:active{transform:scale(.98)}
.gv-btn.primary{color:#fff!important;border:0!important;background:linear-gradient(135deg,#12b981,#2f7ef0)!important;box-shadow:0 8px 24px rgba(18,185,129,.35)}
@media (prefers-reduced-motion:reduce){*{animation:none!important}}
`;
