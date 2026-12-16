"use strict";
/* ---------- field kit: Web Serial for the studio window only ----------
   The Field kit tab talks to the kit's Hub over USB with the browser's own
   Web Serial API (navigator.serial), so no native module and nothing new
   in the preload. Electron denies serial unless the app grants it, and has
   no port chooser of its own, so:
   - permission is granted for "serial" only, only to the studio window's
     own file:// page (never to a web page it might be navigated to);
   - the port is picked here: the Hub's USB chip first (CH340, vendor
     0x1A86; also CP210x 0x10C4 and the ESP32's native USB 0x303A, for
     other boards), else the only port present. Several unknown ports and
     no Hub among them: cancel, and the studio says no Hub was found. */
const FIELD_KIT_USB_VENDORS = new Set(["6790", "4292", "12346"]);   // decimal, as Electron reports them
function allowFieldKitSerial(win) {
  const ses = win.webContents.session;
  const isStudio = (wc, origin) =>
    wc === win.webContents && /^file:/.test(String(origin || (wc && wc.getURL()) || ""));
  ses.setPermissionCheckHandler((wc, permission, origin) => {
    if (permission === "serial") return isStudio(wc, origin);
    return true;   // unchanged default for everything else
  });
  ses.setDevicePermissionHandler((d) =>
    d.deviceType === "serial" && /^file:/.test(String(d.origin || "")));
  ses.on("select-serial-port", (event, portList, wc, callback) => {
    event.preventDefault();
    if (!isStudio(wc)) return callback("");
    const hub = portList.find((p) => FIELD_KIT_USB_VENDORS.has(String(p.vendorId || "")));
    if (hub) return callback(hub.portId);
    callback(portList.length === 1 ? portList[0].portId : "");
  });
}

/* ---------- field kit: the firmware images for the Flash firmware page ----------
   The studio runs from file://, where fetch() cannot read files, so it asks
   here. Only the manifest and the four parts of known firmware targets can
   be read: the name is matched against a fixed pattern, never joined into a
   path as given. The studio may run from a downloaded patch (APP_DIR), which
   need not carry firmware, so the shipped copy is the fallback. */
const FIRMWARE_NAME = /^(?:manifest\.json|(?:hub|node|tag_a|tag_a_esp32|tag_b|pen)\/(?:bootloader|partitions|boot_app0|app)\.bin)$/;
function registerFirmwareIpc(ipcMain, dirs) {
  const fs = require("fs");
  const path = require("path");
  ipcMain.handle("gv:firmware", async (_e, name) => {
    name = String(name || "");
    if (!FIRMWARE_NAME.test(name)) return { error: "not a firmware file" };
    for (const d of dirs()) {
      const p = path.join(d, "firmware", ...name.split("/"));
      try { return { data: new Uint8Array(await fs.promises.readFile(p)) }; } catch (_) {}
    }
    return { error: "this build has no firmware files" };
  });
}

module.exports = { allowFieldKitSerial, registerFirmwareIpc, FIELD_KIT_USB_VENDORS, FIRMWARE_NAME };
