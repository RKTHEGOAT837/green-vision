"""Build the field-kit firmware images that the app's "Flash firmware" page writes.

    python scripts/build_firmware.py            # all firmware targets
    python scripts/build_firmware.py hub pen    # just these
    python scripts/build_firmware.py --manifest-only   # re-list what is in release/

Needs arduino-cli with the ESP32 core (3.x) and the libraries listed in
field-kit/README.md. It finds arduino-cli from $ARDUINO_CLI, then PATH, then
the copy inside the Arduino IDE 2 install.

Output, field-kit/release/ (committed, so a build of the app does not need a
compiler):
    <module>/bootloader.bin, partitions.bin, boot_app0.bin, app.bin
    manifest.json   chip, offsets, sizes, sha256 and version of every part

The parts are flashed separately (not the merged image) so the NVS sector at
0x9000, where each module keeps its calibration and pairing, is left alone.
"""
from __future__ import annotations

import hashlib
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
KIT = ROOT / "field-kit"
OUT = KIT / "release"

# name: (source dir, FQBN, chip, bootloader offset, extra #defines, label)
MODULES = {
    "hub":   ("hub",  "esp32:esp32:esp32",                   "ESP32",    0x1000, [],           "Hub (ESP32 DevKit V1)"),
    "node":  ("node", "esp32:esp32:esp32c3:CDCOnBoot=cdc",   "ESP32-C3", 0x0,    [],           "Field Node (ESP32-C3)"),
    "tag_a": ("tag",  "esp32:esp32:esp32c3:CDCOnBoot=cdc",   "ESP32-C3", 0x0,    ["GV_TAG_A"], "Sapling Tag A, with soil thermometer (ESP32-C3)"),
    "tag_a_esp32": ("tag", "esp32:esp32:esp32", "ESP32", 0x1000, ["GV_TAG_A", "GV_TAG_A_ESP32"], "Sapling Tag A (ESP32 Dev Module / DevKit V1)"),
    "tag_b": ("tag",  "esp32:esp32:esp32c3:CDCOnBoot=cdc",   "ESP32-C3", 0x0,    [],           "Sapling Tag B (ESP32-C3)"),
    "pen":   ("pen",  "esp32:esp32:esp32c3:CDCOnBoot=cdc",   "ESP32-C3", 0x0,    [],           "Penetrometer (ESP32-C3)"),
}


def find_cli() -> str:
    c = os.environ.get("ARDUINO_CLI") or shutil.which("arduino-cli")
    if c:
        return c
    ide = Path(os.environ.get("LOCALAPPDATA", "")) / "Programs/Arduino IDE/resources/app/lib/backend/resources/arduino-cli.exe"
    if ide.exists():
        return str(ide)
    sys.exit("arduino-cli not found: install it or set ARDUINO_CLI")


def sha(p: Path) -> str:
    return hashlib.sha256(p.read_bytes()).hexdigest()


def main(names: list[str], compile_: bool = True) -> None:
    cli = find_cli()
    data = Path(subprocess.check_output([cli, "config", "get", "directories.data"], text=True).strip())
    cores = sorted((data / "packages/esp32/hardware/esp32").glob("*"), key=lambda p: [int(x) for x in re.findall(r"\d+", p.name)])
    if not cores:
        sys.exit("ESP32 core not installed: arduino-cli core install esp32:esp32")
    core = cores[-1]
    boot_app0 = core / "tools/partitions/boot_app0.bin"

    old = {}
    if (OUT / "manifest.json").exists():
        old = json.loads((OUT / "manifest.json").read_text(encoding="utf-8")).get("modules", {})
    manifest = {"built": time.strftime("%Y-%m-%d"), "core": "esp32 " + core.name, "modules": dict(old)}

    for name in names:
        src, fqbn, chip, boot_off, defines, label = MODULES[name]
        code = (KIT / "src" / src / "main.cpp").read_text(encoding="utf-8")
        m = re.search(r'FW\s*=\s*"([^"]+)"', code)
        version = m.group(1) if m else "1.0.0"
        dest = OUT / name
        if not compile_:
            if not (dest / "app.bin").exists():
                print(f"=== {name}: not built, left out")
                manifest["modules"].pop(name, None)
                continue
        else:
          with tempfile.TemporaryDirectory() as td:
              sk = Path(td) / name
              sk.mkdir()
              head = "".join(f"#define {d}\n" for d in defines)
              (sk / f"{name}.ino").write_text(head + code, encoding="utf-8")
              build = Path(td) / "out"
              print(f"=== {name} ({fqbn})", flush=True)
              r = subprocess.run([cli, "compile", "--fqbn", fqbn, "--library", str(KIT / "lib/gvkit"),
                                  "--output-dir", str(build), str(sk)], capture_output=True, text=True)
              if r.returncode:
                  print(r.stdout[-3000:], r.stderr[-3000:])
                  sys.exit(f"{name}: compile failed")
              used = re.search(r"Sketch uses (\d+) bytes \((\d+)%\)", r.stdout)
              if used:
                  print(f"    {used.group(1)} bytes ({used.group(2)}% of the app partition)")
              dest = OUT / name
              if dest.exists():
                  shutil.rmtree(dest)
              dest.mkdir(parents=True)
              shutil.copy(build / f"{name}.ino.bootloader.bin", dest / "bootloader.bin")
              shutil.copy(build / f"{name}.ino.partitions.bin", dest / "partitions.bin")
              shutil.copy(boot_app0, dest / "boot_app0.bin")
              shutil.copy(build / f"{name}.ino.bin", dest / "app.bin")
        parts = []
        for file, off in (("bootloader.bin", boot_off), ("partitions.bin", 0x8000),
                          ("boot_app0.bin", 0xE000), ("app.bin", 0x10000)):
            p = dest / file
            parts.append({"file": file, "offset": off, "size": p.stat().st_size, "sha256": sha(p)})
        manifest["modules"][name] = {"label": label, "chip": chip, "version": version,
                                     "board": fqbn, "parts": parts}

    order = list(MODULES)
    manifest["modules"] = {k: manifest["modules"][k] for k in order if k in manifest["modules"]}
    (OUT / "manifest.json").write_text(json.dumps(manifest, indent=1) + "\n", encoding="utf-8")
    print("wrote", OUT / "manifest.json")


if __name__ == "__main__":
    args = [a for a in sys.argv[1:] if not a.startswith("--")]
    want = args or list(MODULES)
    bad = [w for w in want if w not in MODULES]
    if bad:
        sys.exit(f"unknown module(s) {bad}; choose from {list(MODULES)}")
    main(want, compile_="--manifest-only" not in sys.argv)
