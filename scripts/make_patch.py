"""Build a studio patch: one file, one hash, one manifest.

WHAT A PATCH IS

The installer is 1.33 GB and almost none of it is the app - it is CPython,
a 1.5-billion-parameter model, and 3.2 million building footprints. The
part that actually changes when a bug is fixed is the studio: one HTML
file. This script bakes that file the same way the installer's copy is
baked, hashes it, and prints the manifest the admin portal needs.

    python scripts/make_patch.py --version 1.4.1

It writes the payload into the GitHub Pages repo, because Pages serves it
free and with a real content-type, and the Worker only ever stores the
URL and the hash. The hash is the whole security model: the app executes
this file, so it refuses anything whose bytes do not match.

PUBLISHING

  1. run this
  2. commit and push the Pages repo
  3. paste the manifest into the admin portal's Patch section

Nothing else has to happen. Installed copies pick it up at their next
start, download about a megabyte, verify it, and render from it.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import shutil
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent

# Where the Pages repo lives on this machine. Same repo the download page
# and the reviews page are served from.
PAGES = Path("C:/gvrel/docs")
PAGES_URL = "https://rkthegoat837.github.io/green-vision-releases"


def bake(out: Path) -> Path:
    """Produce the studio exactly as the installer does.

    Deliberately the SAME script build_static.py the release uses. A patch
    built a different way from the thing it replaces is a second source of
    truth, and the whole point of this channel is that it ships the same
    page sooner.
    """
    tmp = ROOT / "dist_patch"
    if tmp.exists():
        shutil.rmtree(tmp)
    cmd = [sys.executable, str(ROOT / "scripts" / "build_static.py"),
           "--out", str(tmp), "--keep-local-osm"]
    print("  baking:", " ".join(cmd))
    r = subprocess.run(cmd, cwd=ROOT)
    if r.returncode != 0:
        raise SystemExit("build_static.py failed")
    src = tmp / "index.html"
    if not src.is_file():
        raise SystemExit("no index.html came out of the bake")
    out.parent.mkdir(parents=True, exist_ok=True)
    shutil.copy2(src, out)
    inline_siblings(out, tmp)
    return out


def inline_siblings(page: Path, built: Path) -> None:
    """Fold the files the studio loads BY RELATIVE PATH into the page itself.

    A patch is one HTML file, and the app drops it into a directory of its
    own. Everything the studio asks for beside itself - gv-engine.js, and
    data/i18n/*.json - is a 404 there.

    The symptom is not an error. The language picker falls back to its
    one-item English list and the assistant reports "offline-engine (LLM
    unavailable)", and neither of those points at a missing file. Every
    patch published so far has shipped that way.

    So they travel inside the payload. It roughly doubles the download, once
    per release, and buys fifteen languages that work with the machine
    offline - which is what the rest of this product claims about itself.
    """
    html = page.read_text(encoding="utf-8")
    bs = chr(92)

    # --- the dictionaries -------------------------------------------------
    i18n_dir = built / "data" / "i18n"
    if i18n_dir.is_dir():
        packs = {}
        for f in sorted(i18n_dir.glob("*.json")):
            try:
                packs[f.stem] = json.loads(f.read_text(encoding="utf-8"))
            except Exception as exc:
                print("  WARNING: " + f.name + " is not valid JSON, left out (" + str(exc) + ")")
        if packs:
            blob = json.dumps(packs, separators=(",", ":"), ensure_ascii=False)
            # "</" inside a string literal would close the script block early.
            blob = blob.replace("</", "<" + bs + bs + "/")
            anchor = chr(60) + 'script src="gv-engine.js"'
            if anchor not in html:
                raise SystemExit("could not find the engine script tag to anchor the bundle")
            tag = chr(60) + "script>window.GV_I18N=" + blob + ";" + chr(60) + "/script>\n"
            html = html.replace(anchor, tag + anchor, 1)
            print("  bundled " + str(len(packs)) + " language packs ("
                  + format(len(blob) / 1024, ".0f") + " KB) into the page")

    # --- the in-page planner ---------------------------------------------
    eng = built / "gv-engine.js"
    if eng.is_file():
        js = eng.read_text(encoding="utf-8").replace(chr(60) + "/script",
                                                     chr(60) + bs + bs + "/script")
        old_tag = chr(60) + 'script src="gv-engine.js" onerror="void 0">' + chr(60) + "/script>"
        if old_tag in html:
            html = html.replace(old_tag, chr(60) + "script>" + js + chr(60) + "/script>", 1)
            print("  bundled gv-engine.js (" + format(len(js) / 1024, ".0f") + " KB) into the page")
        else:
            print("  WARNING: engine script tag not found - gv-engine.js NOT bundled")

    # --- kit firmware newer than the installed app ----------------------
    # The installed app reads firmware only from its own install folder, so a
    # patch could never hand out new firmware. The list (sizes, SHA-256) goes
    # inside the page and the files onto Pages, in a folder named by the
    # list's own hash so a published set never changes under anyone.
    fw = ROOT / "field-kit" / "release"
    if (fw / "manifest.json").is_file():
        import hashlib
        man_txt = (fw / "manifest.json").read_text(encoding="utf-8")
        man = json.loads(man_txt)
        tag = hashlib.sha256(man_txt.encode("utf-8")).hexdigest()[:12]
        dest = PAGES / "firmware" / tag
        for mod, m in man["modules"].items():
            for part in m["parts"]:
                src = fw / mod / part["file"]
                data = src.read_bytes()
                if len(data) != part["size"] or hashlib.sha256(data).hexdigest() != part["sha256"]:
                    raise SystemExit(f"{mod}/{part['file']} does not match field-kit/release/manifest.json")
                (dest / mod).mkdir(parents=True, exist_ok=True)
                (dest / mod / part["file"]).write_bytes(data)
        gat = PAGES / "firmware" / ".gitattributes"
        if not gat.exists():
            gat.write_text("*.bin binary" + chr(10), encoding="utf-8")
        blob = json.dumps({"base": PAGES_URL + "/firmware/" + tag, "manifest": man}, separators=(",", ":"))
        tag_html = chr(60) + "script>window.GV_FW=" + blob.replace("</", "<" + bs + "/") + ";" + chr(60) + "/script>" + chr(10)
        end = chr(60) + "/body>"
        i = html.rfind(end)
        html = html[:i] + tag_html + html[i:]
        print("  firmware list (" + ", ".join(k + " " + v["version"] for k, v in man["modules"].items()) + ") in the page; files in docs/firmware/" + tag)

    # --- the firmware flasher's esptool-js --------------------------------
    # The Flash firmware page loads esptool.js beside itself. An installed
    # patch.js (1.6.3) copies gv-engine.js, data/ and brand/ beside a patch,
    # but not esptool.js - so a patched studio could not flash. It travels
    # inside the page as base64 (no "</script>" hazard), and the studio turns
    # it into a script only when the flash page needs it.
    est = built / "esptool.js"
    if est.is_file():
        import base64
        b64 = base64.b64encode(est.read_bytes()).decode("ascii")
        tag = chr(60) + 'script type="application/octet-stream" id="gvEsptoolSrc">' + b64 + chr(60) + "/script>" + chr(10)
        end = chr(60) + "/body>"
        if end not in html:
            raise SystemExit("no </body> to anchor esptool.js")
        i = html.rfind(end)
        html = html[:i] + tag + html[i:]
        print("  bundled esptool.js (" + format(len(b64) / 1024, ".0f") + " KB as base64) into the page")
    else:
        print("  WARNING: esptool.js not in the bake - a patched studio cannot flash firmware")

    page.write_text(html, encoding="utf-8")


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    ap.add_argument("--version", required=True,
                    help="the studio's version, e.g. 1.4.1 - not the app's")
    ap.add_argument("--min-app", default="",
                    help="lowest app version this studio is safe on")
    ap.add_argument("--notes", default="", help="one line, shown to nobody but you")
    ap.add_argument("--pages", default=str(PAGES))
    ap.add_argument("--raw", action="store_true",
                    help="copy index.html straight through instead of baking")
    args = ap.parse_args()

    pages = Path(args.pages)
    if not pages.is_dir():
        raise SystemExit(f"{pages} is not there - point --pages at the Pages repo")

    name = f"studio-{args.version}.html"
    dest = pages / "patch" / name

    if args.raw:
        dest.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(ROOT / "index.html", dest)
        print("  copied index.html straight through (--raw)")
    else:
        bake(dest)

    # LINE ENDINGS, WHICH ARE NOT A DETAIL HERE.
    #
    # The app hashes the bytes it downloads. Git on Windows checks files
    # out with CRLF and stores them with LF, and GitHub Pages serves what
    # is stored - so the file on disk hashed to one value and the file
    # people actually received hashed to another. Measured on the first
    # payload: 1,006,116 bytes locally, 986,918 bytes served, and two
    # different SHA-256s. Every app would have downloaded the patch,
    # rejected it, and downloaded it again at the next start, forever,
    # with nothing on screen to say why.
    #
    # So the payload is written LF-only and .gitattributes marks
    # patch/*.html as `-text` so nothing converts it back.
    data = dest.read_bytes().replace(b"\r\n", b"\n")
    dest.write_bytes(data)
    if not data.lstrip()[:15].lower().startswith(b"<!doctype html"):
        raise SystemExit("that is not an HTML document")
    sha = hashlib.sha256(data).hexdigest()

    print()
    print(f"  wrote {dest}  ({len(data) / 1024:.0f} KB)")
    print()
    print("  Paste this into the admin portal, Patch section:")
    print()
    print(f"    version   {args.version}")
    print(f"    url       {PAGES_URL}/patch/{name}")
    print(f"    sha256    {sha}")
    print(f"    bytes     {len(data)}")
    if args.min_app:
        print(f"    min_app   {args.min_app}")
    if args.notes:
        print(f"    notes     {args.notes}")
    print()
    print("  Then commit and push the Pages repo.")
    print()
    print("  The admin portal re-fetches that URL and re-hashes it before it")
    print("  saves anything, so a mismatch is caught there rather than by")
    print("  every installed copy. Wait for Pages to rebuild (a minute or so)")
    print("  before pressing Publish.")


if __name__ == "__main__":
    main()
