/* A small HTML page inside the app (the Leaflet map). Native: a WebView.
   The page talks back with window.ReactNativeWebView.postMessage(string);
   the app runs code in it with ref.run(js). HtmlView.web.tsx is the web twin. */
import React, { forwardRef, useImperativeHandle, useRef } from "react";
import { WebView as WebView0 } from "react-native-webview";
// The package's class typings do not match React 19.3's yet; the component works.
const WebView = WebView0 as any;

export interface HtmlViewHandle { run: (js: string) => void }
export const HtmlView = forwardRef<HtmlViewHandle, { html: string; onMessage: (data: string) => void }>(function HtmlView({ html, onMessage }, ref) {
  const w = useRef<any>(null);
  useImperativeHandle(ref, () => ({ run: js => w.current?.injectJavaScript(js + "; true;") }), []);
  return <WebView ref={w} originWhitelist={["*"]} source={{ html }} onMessage={(e: any) => onMessage(String(e.nativeEvent.data))} javaScriptEnabled style={{ flex: 1 }} />;
});
