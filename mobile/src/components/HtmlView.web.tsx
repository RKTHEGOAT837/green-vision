/* Web twin of HtmlView: an iframe. The page's ReactNativeWebView.postMessage
   becomes a postMessage to this window, checked against the iframe itself. */
import React, { forwardRef, useEffect, useImperativeHandle, useMemo, useRef } from "react";

export interface HtmlViewHandle { run: (js: string) => void }
const SHIM = "<script>window.ReactNativeWebView={postMessage:function(d){parent.postMessage({gvFrame:1,d:d},'*')}}</script>";

export const HtmlView = forwardRef<HtmlViewHandle, { html: string; onMessage: (data: string) => void }>(function HtmlView({ html, onMessage }, ref) {
  const f = useRef<HTMLIFrameElement | null>(null);
  const cb = useRef(onMessage); cb.current = onMessage;
  const doc = useMemo(() => html.replace("<head>", "<head>" + SHIM), [html]);
  useImperativeHandle(ref, () => ({ run: js => { try { (f.current?.contentWindow as any)?.eval(js); } catch {} } }), []);
  useEffect(() => {
    const on = (e: MessageEvent) => { if (e.source === f.current?.contentWindow && e.data && e.data.gvFrame) cb.current(String(e.data.d)); };
    window.addEventListener("message", on);
    return () => window.removeEventListener("message", on);
  }, []);
  return <iframe ref={f} srcDoc={doc} title="Map" style={{ border: 0, flex: 1, width: "100%", height: "100%" }} />;
});
