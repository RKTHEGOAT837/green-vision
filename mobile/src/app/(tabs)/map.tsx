/* The kit and its Sapling Tags on a map (Leaflet in a WebView, the same
   library and Esri tiles as the desktop).

   Readings carry the KIT's location (set on the Hub), not each module's.
   So the kit marker is real; a Sapling Tag sits where the owner placed it
   on this phone, and until then it is drawn on a ring around the kit and
   says so. */
import React, { useEffect, useMemo, useRef, useState } from "react";
import { Pressable, ScrollView, Text, View } from "react-native";
import { WebView as WebView0 } from "react-native-webview";
// The package's class typings do not match React 19.3's yet; the component works.
const WebView = WebView0 as any;
import AsyncStorage from "@react-native-async-storage/async-storage";
import { useAuth } from "@/lib/auth";
import { useKit } from "@/lib/kitdata";
import { ago, fmt, kitLocation, metricsFor, moduleName, modulesOf, trustOf, when } from "@/lib/kit";
import { C, P, SimBanner, s } from "@/components/ui";

type Pos = Record<string, { lat: number; lon: number }>;

export default function MapScreen() {
  const kit = useKit();
  const { user } = useAuth();
  const web = useRef<any>(null);
  const [pos, setPos] = useState<Pos>({});
  const [placing, setPlacing] = useState<string | null>(null);
  const posKey = "gv.pos:" + (kit.demo ? "demo" : user?.email || "");
  useEffect(() => { AsyncStorage.getItem(posKey).then(x => setPos(x ? JSON.parse(x) : {})).catch(() => {}); }, [posKey]);

  const now = Date.now();
  const mods = useMemo(() => modulesOf(kit.readings, kit.hubs), [kit.readings, kit.hubs]);
  const loc = kitLocation(kit.readings);
  const tags = mods.filter(m => m.kind === "tag");

  const markers = useMemo(() => {
    if (!loc) return [];
    const hubs = [...new Set(mods.map(m => m.hub).filter(Boolean))].join(", ") || kit.hubs.map(h => h.hub).join(", ");
    const out: any[] = [{ kind: "kit", lat: loc.lat, lon: loc.lon, title: "Field kit" + (hubs ? " · " + hubs : ""),
      body: "Kit location as set on the Hub. Last reading with it: " + when(loc.ts, now) + (loc.sim ? " · SIMULATED" : ""), sim: loc.sim }];
    tags.forEach((m, i) => {
      const p = pos[m.dev];
      const a = (2 * Math.PI * i) / Math.max(1, tags.length);
      const lat = p ? p.lat : loc.lat + 0.00022 * Math.cos(a), lon = p ? p.lon : loc.lon + 0.00022 * Math.sin(a) / Math.cos((loc.lat * Math.PI) / 180);
      const vals = metricsFor("tag", m.last).filter(x => x.key.startsWith("soil") || x.key === "t_soil")
        .map(x => x.label.replace("Soil wetness, ", "") + " " + fmt(x.get(m.last), x.digits) + " " + x.unit).join(" · ");
      const t = trustOf(m.last);
      out.push({ kind: "tag", dev: m.dev, lat, lon, placed: !!p, sim: m.sim,
        title: moduleName(m.dev, "tag", m.last),
        body: "Soil " + vals + "<br>capacitive probes · " + when(m.last.ts, now) + " (" + ago(m.last.ts, now) + ") · <b>" + t.text + "</b>" +
          (p ? "<br>Position placed on this phone." : "<br><i>Position not set: shown around the kit. Tap \"Place\" below to set it.</i>") });
    });
    return out;
  }, [loc && loc.lat, loc && loc.lon, tags.length, pos, kit.readings]);

  useEffect(() => { web.current?.injectJavaScript(`window.gvSet && gvSet(${JSON.stringify(markers)}, ${JSON.stringify(placing)}); true;`); }, [markers, placing]);

  const onMessage = async (e: any) => {
    try {
      const m = JSON.parse(e.nativeEvent.data);
      if (m.t === "ready") web.current?.injectJavaScript(`gvSet(${JSON.stringify(markers)}, ${JSON.stringify(placing)}); true;`);
      if (m.t === "tap" && placing) {
        const next = { ...pos, [placing]: { lat: m.lat, lon: m.lon } };
        setPos(next); setPlacing(null);
        await AsyncStorage.setItem(posKey, JSON.stringify(next));
      }
    } catch {}
  };

  if (!kit.status.activated) return <View style={[s.screen, s.pad]}><P>Activate the field kit on the Kit tab to see it on the map.</P></View>;
  return (
    <View style={s.screen}>
      {kit.demo ? <SimBanner /> : null}
      {loc ? (
        <View style={{ flex: 1 }}>
          <WebView ref={web} originWhitelist={["*"]} source={{ html: HTML }} onMessage={onMessage} javaScriptEnabled style={{ flex: 1 }} />
          {placing ? <View style={{ position: "absolute", top: 8, left: 8, right: 8, backgroundColor: C.ink, borderRadius: 10, padding: 10 }}>
            <Text style={{ color: "#fff", fontWeight: "700" }}>Tap the map where this Sapling Tag is.</Text>
            <Pressable onPress={() => setPlacing(null)}><Text style={{ color: "#bff0dd", marginTop: 4 }}>Cancel</Text></Pressable>
          </View> : null}
        </View>
      ) : (
        <View style={s.pad}><P>No reading has a location yet. Set the kit's location in the Green Vision desktop app (Field kit tab); the Hub then stamps it on every reading.</P></View>
      )}
      {loc && tags.length ? (
        <ScrollView style={{ maxHeight: 170, borderTopWidth: 1, borderTopColor: C.line, backgroundColor: "#fff" }} contentContainerStyle={{ padding: 10 }}>
          <P fine>Sapling Tag positions are kept on this phone; the kit only reports its own location.</P>
          {tags.map(m => (
            <View key={m.dev} style={[s.row, { justifyContent: "space-between", paddingVertical: 6 }]}>
              <Text style={{ color: C.ink }}>{moduleName(m.dev, "tag", m.last)}{pos[m.dev] ? "" : " · not placed"}</Text>
              <Pressable onPress={() => setPlacing(m.dev)}><Text style={{ color: C.green, fontWeight: "700" }}>{pos[m.dev] ? "Move" : "Place"}</Text></Pressable>
            </View>
          ))}
        </ScrollView>
      ) : null}
    </View>
  );
}

const HTML = `<!DOCTYPE html><html><head><meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1">
<link rel="stylesheet" href="https://unpkg.com/leaflet@1.9.4/dist/leaflet.css">
<script src="https://unpkg.com/leaflet@1.9.4/dist/leaflet.js"></script>
<style>html,body,#m{margin:0;height:100%;font-family:sans-serif}.k{width:22px;height:22px;border-radius:50%;background:linear-gradient(135deg,#12b981,#2f7ef0);border:3px solid #fff;box-shadow:0 0 0 2px #0e9f6e}
.t{width:14px;height:14px;border-radius:50%;background:#0e9f6e;border:2px solid #fff;box-shadow:0 0 0 1px #0e9f6e}.t.u{background:#fff;border:2px dashed #0e9f6e}.sim{box-shadow:0 0 0 3px #e5484d!important}</style></head>
<body><div id="m"></div><script>
var map=L.map('m',{zoomControl:true}),lay=L.layerGroup().addTo(map),fitted=false,placing=null;
var street=L.tileLayer('https://server.arcgisonline.com/ArcGIS/rest/services/World_Street_Map/MapServer/tile/{z}/{y}/{x}',{maxZoom:19,attribution:'Tiles &copy; Esri'}).addTo(map);
var sat=L.tileLayer('https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}',{maxZoom:19,attribution:'Imagery &copy; Esri'});
L.control.layers({'Streets':street,'Satellite':sat}).addTo(map);
map.setView([22.5,78.9],4);
function esc(s){return String(s).replace(/[&<>]/g,function(c){return{'&':'&amp;','<':'&lt;','>':'&gt;'}[c]})}
window.gvSet=function(ms,pl){placing=pl;lay.clearLayers();var b=[];ms.forEach(function(m){
 var ic=L.divIcon({className:'',html:'<div class="'+(m.kind==='kit'?'k':'t'+(m.placed?'':' u'))+(m.sim?' sim':'')+'"></div>',iconSize:m.kind==='kit'?[28,28]:[18,18]});
 L.marker([m.lat,m.lon],{icon:ic}).bindPopup('<b>'+esc(m.title)+'</b>'+(m.sim?' <b style="color:#e5484d">SIMULATED</b>':'')+'<br>'+m.body).addTo(lay);b.push([m.lat,m.lon]);});
 if(b.length&&!fitted){map.fitBounds(L.latLngBounds(b).pad(0.6),{maxZoom:18});fitted=true;}};
map.on('click',function(e){if(placing)window.ReactNativeWebView.postMessage(JSON.stringify({t:'tap',lat:e.latlng.lat,lon:e.latlng.lng}));});
window.ReactNativeWebView.postMessage(JSON.stringify({t:'ready'}));
</script></body></html>`;
