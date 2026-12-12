/// <reference types="node" />
// The phone app's kit rules, checked against the desktop's (index.html GV.field)
// and the Hub's (field-kit/src/hub/main.cpp). Run: npm test
import { test } from "node:test";
import assert from "node:assert/strict";
import { ALERT, alertsOf, applyCut, heardFresh, hubCut, mergeShared, moduleName, pendingShared, hubOnline, kitLocation, mergeReadings, metricsFor, moduleConnected, modulesOf, seriesOf, trustOf, type Hub, type Reading } from "../src/lib/kit.ts";
import { parseLink } from "../src/lib/link.ts";
import { demoKit } from "../src/lib/demo.ts";

const now = 1_800_000_000_000;
const R = (o: Partial<Reading>): Reading => ({ device: "gvk-aaaaaaaaaaaa", dev: "d0e1f2a3b4c5", kind: "node", seq: 1, ts: now - 60_000,
  ts_src: "hub", lat: null, lon: null, cal: true, vbat_mv: 4000, v: {}, ...o });
const hub: Hub = { id: "gvk-aaaaaaaaaaaa", hub: "hub-4f92a0", fw: "1.2.4", last_seen: now - 60_000 };

test("thresholds match the Hub's red light", () => {
  assert.deepEqual(ALERT, { pm: 60, wbgt: 31, soil: 20, vbat: 3400 });
});

test("module connected = twice the wake interval plus a minute", () => {
  assert.equal(moduleConnected("node", 660), true);
  assert.equal(moduleConnected("node", 661), false);
  assert.equal(moduleConnected("tag", 1860), true);
  assert.equal(moduleConnected("tag", 1861), false);
  assert.equal(moduleConnected("pen", 600), true);
  assert.equal(moduleConnected("pen", null), false);
});

test("Hub online for 7 minutes after a check-in; seconds-era rows read as seconds", () => {
  assert.equal(hubOnline(hub, now), true);
  assert.equal(hubOnline({ ...hub, last_seen: now - 8 * 60_000 }, now), false);
  assert.equal(hubOnline({ ...hub, last_seen: Math.floor((now - 60_000) / 1000) }, now), true);
  assert.equal(hubOnline({ ...hub, last_seen: null }, now), false);
});

test("readings resolve to their Hub and merge without duplicates", () => {
  const a = R({ seq: 1 }), b = R({ seq: 2, ts: now - 30_000 });
  const m = mergeReadings([a], [a, b], now);
  assert.equal(m.length, 2);
  const mods = modulesOf(m, [hub]);
  assert.equal(mods.length, 1);
  assert.equal(mods[0].hub, "hub-4f92a0");
  assert.equal(mods[0].last.seq, 2);
});

test("alerts: the four sensor lines and the Hub going silent", () => {
  const rows = [
    R({ dev: "n1", v: { dust_ugm3: 61, wbgt_c: 31.1, soil_pct: 19 }, vbat_mv: 3399, cal: false }),
    R({ dev: "t1", kind: "tag", v: { soil_pct: [30, 19.5, 40] } }),
    R({ dev: "n2", v: { dust_ugm3: 60, wbgt_c: 31, soil_pct: 20 }, vbat_mv: 3400 }),       // exactly at the lines: nothing
    R({ dev: "n3", ts: now - 3 * 3600e3, v: { dust_ugm3: 500 } })                        // stale: nothing
  ];
  const keys = alertsOf(modulesOf(rows, [hub]), [{ ...hub, last_seen: now - 13 * 60_000 }], now).map(a => a.key).sort();
  assert.deepEqual(keys, ["dust:n1", "off:hub-4f92a0", "soil2:t1", "soil:n1", "vbat:n1", "wbgt:n1"]);
});

test("every alert and value says calibrated, uncalibrated or SIMULATED", () => {
  const a = alertsOf(modulesOf([R({ v: { dust_ugm3: 99 }, cal: false })], [hub]), [hub], now)[0];
  assert.match(a.body, /uncalibrated/);
  assert.match(a.body, /not only PM2\.5/);
  assert.equal(trustOf(R({ sim: true })).text, "SIMULATED");
  assert.equal(trustOf(R({ cal: false })).text, "Not calibrated");
  assert.equal(trustOf(R({})).text, "Calibrated");
});

test("sensor labels follow the desktop", () => {
  const n = metricsFor("node", R({ cal: false })).map(m => m.label);
  assert.deepEqual(n.slice(0, 7), ["Dust (estimate)", "Air temperature", "Humidity", "WBGT heat stress (estimate)", "Soil wetness", "Light", "Air pressure"]);
  assert.ok(metricsFor("node", R({ cal: false }))[4].source.includes("uncalibrated"));
  const t = metricsFor("tag", R({ kind: "tag", v: { soil_pct: [1, 2, 3], has_t: false } })).map(m => m.key);
  assert.deepEqual(t, ["soil1", "soil2", "soil3", "vbat"]);
});

test("trend series keep only the span asked for", () => {
  const rows = [R({ seq: 1, ts: now - 2 * 864e5, v: { t_air_c: 20 } }), R({ seq: 2, ts: now - 3600e3, v: { t_air_c: 30 } })];
  const m = modulesOf(rows, [hub])[0];
  const met = metricsFor("node", m.last).find(x => x.key === "t_air")!;
  assert.equal(seriesOf(m, met, 864e5, now).length, 1);
  assert.equal(seriesOf(m, met, 7 * 864e5, now).length, 2);
});

test("the kit location is the newest reading that carries one", () => {
  assert.equal(kitLocation([R({})]), null);
  assert.deepEqual(kitLocation([R({ lat: 1, lon: 2, ts: 5 }), R({ ts: 6 })]), { lat: 1, lon: 2, ts: 5, sim: false });
});

test("demo data is all SIMULATED", () => {
  const d = demoKit(now);
  assert.ok(d.readings.length > 1000);
  assert.ok(d.readings.every(r => r.sim === true));
});

test("sign-in links: the callback, the emailed link, a bare token", () => {
  assert.deepEqual(parseLink("greenvision://auth?token=abc_DEF-123&state=s%2B1"), { token: "abc_DEF-123", state: "s+1" });
  assert.deepEqual(parseLink(" https://green-vision-api.greenvision-rk.workers.dev/auth/verify?token=Tok123 "), { token: "Tok123", state: null });
  assert.deepEqual(parseLink("AbCdEfGhIjKlMnOpQrStUv"), { token: "AbCdEfGhIjKlMnOpQrStUv", state: null });
  assert.deepEqual(parseLink("hello"), { token: null, state: null });
});

test("tree stickers: the link round-trips and only 12-hex addresses pass", async () => {
  const { parseSaplingId, saplingUri } = await import("../src/lib/sapling.ts");
  assert.equal(saplingUri("A1B2C3D4E5F6"), "greenvision://sapling/a1b2c3d4e5f6");
  assert.equal(parseSaplingId(saplingUri("a1b2c3d4e5f6")), "a1b2c3d4e5f6");
  assert.equal(parseSaplingId(" A1B2C3D4E5F6 "), "a1b2c3d4e5f6");
  assert.equal(parseSaplingId("https://greenvision.example/field/sapling/a1b2c3d4e5f6?x=1"), "a1b2c3d4e5f6");
  assert.equal(parseSaplingId("greenvision://sapling/a1b2c3d4e5f"), null);
  assert.equal(parseSaplingId("greenvision://sapling/a1b2c3d4e5f6/../x"), null);
  assert.equal(parseSaplingId("https://evil.example/a1b2c3d4e5f6"), null);
  assert.equal(parseSaplingId(""), null);
});

import { cmpVersion, isBelow } from "../src/lib/version.ts";
test("minimum version compare", () => {
  assert.equal(cmpVersion("1.0.3", "1.0.3"), 0);
  assert.equal(cmpVersion("1.0.10", "1.0.9"), 1);
  assert.equal(cmpVersion("1.0", "1.0.1"), -1);
  assert.equal(isBelow("1.0.3", "1.0.4"), true);
  assert.equal(isBelow("1.0.3", "1.0.3"), false);
  assert.equal(isBelow("1.0.4", "1.0.3"), false);
  assert.equal(isBelow(null, "9.9.9"), false);
  assert.equal(isBelow("1.0.3", ""), false);
  assert.equal(isBelow("1.0.3", "latest"), false);
});

/* Settings shared through the account (Worker /field/state), same rule as the desktop's applyState. */
test("shared settings: the newer change wins, either way", () => {
  const local = { names: { v: { a: "Neem" }, at: 100, synced: 100 }, pos: { v: { a: { lat: 1, lon: 2 } }, at: 300, synced: 0 } };
  const m = mergeShared(local, { names: { v: { a: "Neem, north gate" }, at: 200, by: "desktop" }, pos: { v: {}, at: 250 } });
  assert.equal(m.next.names!.v.a, "Neem, north gate");
  assert.equal(m.changed, true);
  assert.deepEqual(m.next.pos!.v, { a: { lat: 1, lon: 2 } }, "an older remote position does not undo the phone's newer one");
  assert.deepEqual(Object.keys(m.pending), ["pos"], "the phone's newer position is still to be sent");
});
test("shared settings: once the account has it, nothing is pending", () => {
  const local = { pos: { v: { a: { lat: 1, lon: 2 } }, at: 300, synced: 0 } };
  const m = mergeShared(local, { pos: { v: { a: { lat: 1, lon: 2 } }, at: 300, by: "phone" } });
  assert.deepEqual(pendingShared(m.next), {});
  assert.equal(m.changed, false);
});
test("a module removed in another app is left out, newer readings come back", () => {
  const rs = [R({ dev: "aaaaaaaaaaaa", ts: now - 5000 }), R({ dev: "aaaaaaaaaaaa", ts: now - 1000, seq: 2 }), R({ dev: "bbbbbbbbbbbb" })];
  const out = applyCut(rs, { aaaaaaaaaaaa: now - 2000 });
  assert.deepEqual(out.map(r => r.dev + r.seq), ["aaaaaaaaaaaa2", "bbbbbbbbbbbb1"]);
  assert.equal(applyCut(rs, { "*": now }).length, 0);
});
test("a removed Hub stays off until it checks in again", () => {
  assert.equal(hubCut(hub, { ["hub:" + hub.hub]: now }), true);
  assert.equal(hubCut(hub, { ["hub:" + hub.hub]: now - 120_000 }), false);
  assert.equal(hubCut(hub, {}), false);
});
test("status relayed by another app counts for 10 minutes", () => {
  const h = { ...hub, heard: { at: now - 9 * 60_000, via: "desktop-usb" as const, info: { fw: "1.3.0" } } };
  assert.ok(heardFresh(h, now));
  assert.equal(heardFresh({ ...h, heard: { ...h.heard, at: now - 11 * 60_000 } }, now), null);
});
test("a name set in any app replaces the default module name", () => {
  assert.equal(moduleName("d0e1f2a3b4c5", "node", null, { d0e1f2a3b4c5: "Gate node" }), "Gate node");
  assert.equal(moduleName("d0e1f2a3b4c5", "node", null, { d0e1f2a3b4c5: "  " }), "Field Node B4C5");
});
