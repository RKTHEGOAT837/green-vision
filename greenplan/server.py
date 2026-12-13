"""Local HTTP bridge that puts the *real* trainable GreenGrid engine behind the
Front_End.html map — no framework, stdlib only, runs on the same venv.

On startup it loads the city panel, builds the model (offline MockModel unless a
provider key is set), runs the backtest/memory TRAINING loop (this is the
"trained on all the data" step), and caches the ranked zones + recommendations.

Endpoints (all CORS-open so a file:// page can call them):
  GET  /api/health      -> engine status, city, model, training skill
  GET  /api/zones       -> recommendations.geojson (trained-engine top zones)
  POST /api/recommend   -> body {lat,lon,aqi,ndvi|green,plantable}; returns the
                           engine's species pick + justification for that point,
                           using the curated species KB + soil/pollution logic.

The frontend keeps its API-key slots empty and separate; this server needs no
key to run (mock/offline). Set NVIDIA_API_KEY to train/predict with live NVIDIA
reasoning instead — the per-click species selection stays fast + deterministic.

Run:  python -m greenplan.server --config config/city.yaml
"""

from __future__ import annotations

import argparse
import json
import logging
import math
import os
import re
import threading
import time as _time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any
from urllib.parse import parse_qs


class _TooLarge(ValueError):
    """A request body over its route's limit (answered 413)."""


_DRAIN_MAX = 64 << 20       # past this, close instead of reading it to the end


def _read_body(h: BaseHTTPRequestHandler, limit: int) -> bytes:
    """The request body, at most `limit` bytes, or _TooLarge.

    An oversized body is read and thrown away (up to _DRAIN_MAX) before the
    413 goes out. Answering without reading it made Windows reset the socket
    while the client was still sending, so the browser saw a dropped
    connection instead of the reason (stress test 2026-12-12: a 5 MB post).
    Beyond _DRAIN_MAX the connection is closed. A missing or bad
    Content-Length is an empty body, as before."""
    try:
        n = int(h.headers.get("Content-Length") or 0)
    except ValueError:
        n = 0
    if n <= 0:
        return b""
    if n > limit:
        if n <= _DRAIN_MAX:
            left = n
            while left > 0:
                chunk = h.rfile.read(min(left, 1 << 16))
                if not chunk:
                    break
                left -= len(chunk)
        else:
            h.close_connection = True
        raise _TooLarge("request body too large: %d bytes, the limit here is %d" % (n, limit))
    return h.rfile.read(n)


_OSM_MAX_BODY = 256 << 10   # an Overpass query is a few hundred bytes


class _Server(ThreadingHTTPServer):
    """ThreadingHTTPServer with a listen queue that fits how the studio talks
    to it. The stdlib default is 5: a sixth connection arriving while five
    wait is refused outright on Windows (ECONNREFUSED, not queued), and the
    studio opens far more than that at once - engine discovery, map tiles'
    local lookups, the point report's parallel calls. Measured on 1.6.6 with
    the stress test of 2026-12-12: 10 pings at once lost 4, 30 lost 21, and
    every route behaved the same. With 128 the OS holds them until a worker
    thread takes each one."""
    request_queue_size = 128


# --- the boot listener ---------------------------------------------------------
#
# Opened BEFORE the heavy imports below, when this file is run as the server.
#
# numpy, pandas, requests, h3 and OpenVINO take 6-11 s to import on an
# ordinary laptop, and the port stayed closed for all of it: the page saw
# "connection refused", decided there was no engine, and sent every map read
# to the public Overpass mirrors - including the 3D builder's real
# surroundings, which the local index answers in milliseconds and which needs
# none of those libraries. So the socket is bound here with the standard
# library alone and starts answering at once: /api/ping says "starting", the
# local map index answers /api/osm, and everything else is told to come back
# in a second. When main() has built the real handler it is swapped in on
# the same socket (socketserver reads RequestHandlerClass per request), so no
# request is dropped and the address never changes.
_BOOT_HTTPD = None
_BOOT_THREAD = None


def _boot_listen() -> None:
    global _BOOT_HTTPD, _BOOT_THREAD
    ap = argparse.ArgumentParser(add_help=False)
    ap.add_argument("--host", default="127.0.0.1")
    ap.add_argument("--port", type=int, default=8000)
    a, _ = ap.parse_known_args()
    logging.basicConfig(level=logging.INFO, format="%(levelname)s %(name)s: %(message)s")
    from . import osmlocal as _osm
    root = Path(__file__).resolve().parent.parent
    idx_path = None
    for name in ("index.slim.jsonl.gz", "index.all.jsonl.gz", "index.jsonl.gz"):
        if (root / "data" / "osm" / name).is_file():
            idx_path = root / "data" / "osm" / name
            break

    def _send(h, code: int, body: dict, extra: dict | None = None) -> None:
        raw = json.dumps(body).encode("utf-8")
        h.send_response(code)
        h.send_header("Content-Type", "application/json")
        h.send_header("Access-Control-Allow-Origin", "*")
        h.send_header("Content-Length", str(len(raw)))
        for k, v in (extra or {}).items():
            h.send_header(k, v)
        h.end_headers()
        h.wfile.write(raw)

    class BootHandler(BaseHTTPRequestHandler):
        def log_message(self, fmt, *args):      # quiet: the real handler logs
            pass

        def do_OPTIONS(self):
            self.send_response(204)
            self.send_header("Access-Control-Allow-Origin", "*")
            self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
            self.send_header("Access-Control-Allow-Headers", "Content-Type")
            self.end_headers()

        def do_GET(self):
            if self.path.startswith("/api/ping"):
                _send(self, 200, {"ok": True, "engine": "greenvision", "booting": True,
                                  "city_ready": False, "osm_ready": _osm.peek() is not None})
            else:
                _send(self, 503, {"error": "engine starting", "retry_after": 2},
                      {"Retry-After": "2"})

        def do_POST(self):
            try:
                raw = _read_body(self, _OSM_MAX_BODY).decode("utf-8", "replace")
            except _TooLarge as exc:
                _send(self, 413, {"error": str(exc)})
                return
            if not self.path.startswith("/api/osm"):
                _send(self, 503, {"error": "engine starting", "retry_after": 2},
                      {"Retry-After": "2"})
                return
            ql = raw
            if raw.startswith("data="):
                from urllib.parse import unquote_plus
                ql = unquote_plus(raw[5:])
            idx = _osm.peek()
            res = None
            if idx is not None:
                try:
                    res = idx.query(ql)
                except Exception as exc:
                    log.warning("/api/osm (boot) failed: %s", exc)
            if idx is None:
                _send(self, 503, {"error": "local index still loading", "warming": True,
                                  "retry_after": 2}, {"Retry-After": "2"})
            elif res is None:
                _send(self, 501, {"error": "not answerable locally"})
            else:
                _send(self, 200, res)

    try:
        httpd = _Server((a.host, a.port), BootHandler)
    except OSError as exc:
        log.warning("boot listener could not bind %s:%d (%s); the engine will "
                    "try again once it has loaded", a.host, a.port, exc)
        return
    httpd.daemon_threads = True
    _BOOT_HTTPD = httpd
    _BOOT_THREAD = threading.Thread(target=httpd.serve_forever, name="http", daemon=True)
    _BOOT_THREAD.start()
    log.info("listening on http://%s:%d while the engine loads", a.host, a.port)
    # Open the map index now - only when a cell pack is there, which opens
    # in milliseconds. Without one, main() loads it with the cities' focus.
    if idx_path is not None and _osm.find_pack(idx_path) is not None:
        threading.Thread(target=lambda: _osm.get(idx_path), name="osm-boot",
                         daemon=True).start()


log = logging.getLogger(__name__)
if __name__ == "__main__":
    _boot_listen()

import numpy as np


def _clean(obj: Any) -> Any:
    """Recursively replace NaN/Inf floats with None so output is valid JSON
    (json.dumps emits bare NaN/Infinity, which browsers' JSON.parse reject)."""
    if isinstance(obj, float):
        return obj if math.isfinite(obj) else None
    if isinstance(obj, dict):
        return {k: _clean(v) for k, v in obj.items()}
    if isinstance(obj, (list, tuple)):
        return [_clean(v) for v in obj]
    return obj

from .config import apply_env_overrides, load_config, user_data_dir
from .engine import load_panel, recommend, train
from .features.h3grid import cell_boundary_lonlat, cell_center, latlng_to_cell
from .features.soil import load_soil, species_soil_ok
from .features import quality
from . import osmlocal
from .cities import CityRegistry
from .reasoning import i18n, intent_model
from .reasoning.assistant import Assistant
from .reasoning import llm_assistant
from .reasoning import ai_tools
from .reasoning.client import MockModel, build_model
from .reasoning.species import SPECIES_KB, kb_by_name, validate_selection
from .training.memory import MemoryStore

log = logging.getLogger(__name__)


# Centre of the configured city, and how far around it to hold OSM in memory.
# Set by Engine.__init__ from config/city.yaml so nothing here is hard-coded to
# Ahmedabad; the default is only a fallback for the health check before the
# engine has loaded.
_CITY_FOCUS: list = [None, 150.0]


def _osm_health() -> dict:
    """Status of the local OSM index, if one has been built.

    Deliberately does NOT force the index to load. /api/health is the first
    call every page makes, and loading half a million features to answer it
    would put ~16 s in front of the map for a status line nobody is blocked
    on. If the index has not been touched yet this reports that it exists and
    will load on the first map query, which is the truth."""
    try:
        base = Path(__file__).resolve().parent.parent / "data" / "osm"
        path = osm_index_path(base)
        if osmlocal._INSTANCE is None:
            if not path.is_file():
                return {"ready": False, "loaded": False,
                        "note": "No local index. Map features come from the public Overpass "
                                "instance, which allows 2 requests per IP at a time. Build one "
                                "with scripts/osm_index.py to remove that limit."}
            return {"ready": True, "loaded": False,
                    "size_mb": round(path.stat().st_size / 1e6),
                    "note": "Local index present; it loads on the first map query."}
        idx = osmlocal.get(path, focus=_CITY_FOCUS[0], radius_km=_CITY_FOCUS[1])
        if not idx.ready:
            return {"ready": False,
                    "note": "No local index. Map features come from the public Overpass "
                            "instance, which allows 2 requests per IP at a time. Build one "
                            "with scripts/osm_index.py to remove that limit."}
        return {"ready": True, "loaded": True, "features": idx.n,
                "held_back": idx.skipped,
                "bbox": [round(v, 3) for v in idx.bbox],
                "focus_radius_km": round(idx.radius_m / 1000),
                "source": "Geofabrik extract, indexed locally",
                "note": "Map features are answered from this machine. No rate limit, no "
                        "network. Points outside the bbox fall back to public Overpass."}
    except Exception as exc:
        return {"ready": False, "note": f"index unavailable: {exc}"}


# Which local OSM index to use, in order of preference. Three separate call
# sites used to carry their own copy of this list, which is three places to
# forget when a new build appears - and forgetting in the warm-up but not the
# health endpoint would have the server report one index and load another.
#
#   index.slim   the bounded build: only what lies within 25 km of a served
#                city, coordinates at 5 decimals (~1.1 m) and geometry
#                simplified at 2 m. 75 MB, loads in ~20 s.
#   index.all    the same three Geofabrik zones with nothing dropped: 17.4M
#                features, 1,019 MB, ~746 s to load. The loader discarded
#                14.7M of those every single start, because they were nowhere
#                near a city this server serves.
#   index        the older single-zone build, kept so an existing install
#                does not lose its map features on upgrade.
OSM_INDEX_NAMES = ("index.slim.jsonl.gz", "index.all.jsonl.gz", "index.jsonl.gz")


def osm_index_path(base: Path | None = None) -> Path:
    """The best available index. Returns the preferred NAME even when nothing
    is on disk, so callers can report which file they were looking for."""
    base = base or (Path(__file__).resolve().parent.parent / "data" / "osm")
    for name in OSM_INDEX_NAMES:
        p = base / name
        if p.is_file():
            return p
    return base / OSM_INDEX_NAMES[0]


def safe_static_path(root: Path, rel: str, within: str | None = None) -> Path | None:
    """The file `rel` names — but only if it stays where it is allowed.

    Two separate questions, and answering only the first is what went wrong.

    Is it inside the repo? has to be a DIRECTORY-BOUNDARY test, not a text
    prefix: str.startswith compares characters, so with the repo at
    .../Green-Vision a sibling named .../Green-Vision-secrets matched the
    prefix and sailed through. is_relative_to compares components.

    Is it inside the directory that ALLOWED it? The router decides a request is
    permitted by reading its first segment — "data" in
    /data/../greenplan/server.py — and that segment survives `..` untouched.
    Confining the result to the repo alone let every file in the repo out
    through a directory meant to publish nothing but JSON: the engine's source,
    config/city.yaml where an API key would live, and the venv config were all
    downloadable. The answer has to come from the directory that authorised the
    question.

    Returns the resolved path, or None if it may not be served.
    """
    base = (root / within).resolve() if within else root.resolve()
    try:
        target = (root / rel).resolve()
    except (OSError, ValueError):
        return None
    if not target.is_relative_to(base):
        return None
    if not target.is_file():
        return None
    return target


def point_offered(b: dict | None) -> bool:
    """Did the caller TRY to give a point, whatever the values were?

    body_point returns (None, None) for a location-free request and for a
    malformed one alike, and the caller then falls through to the default city.
    That is right for the first and wrong for the second: "help" has no point
    and deserves the boot city, while lat=999 is a question about somewhere
    that does not exist and deserves a refusal. This is the bit that tells them
    apart - was the key there at all.
    """
    def has(d):
        return isinstance(d, dict) and (d.get("lat") is not None
                                        or d.get("lon") is not None)
    if has(b):
        return True
    return has((b or {}).get("aoi") if isinstance(b, dict) else None)


def resolve_slug(registry, want: str | None, lat: float | None,
                 lon: float | None, gave_point: bool) -> tuple[str | None, str | None]:
    """Which city answers this request, or why none should.

    Three cases, and collapsing the last two is what went wrong:

      no point         the boot city. A location-free question - "help", a
                       health check - is properly answered by whatever is
                       loaded.
      point, unusable  refuse. lat=999 or lat=abc is not a place.
      point, unserved  refuse. Surat sits between two trained cities and is
                       covered by neither; it used to come back as 146
                       Ahmedabad cells with nothing marking them as somewhere
                       else. Every figure real, every figure about a different
                       city - which pick()'s own docstring already called worse
                       than refusing, for the ?city= path it did refuse on.

    The browser survives the refusal: getJSON treats a non-200 as null, the
    ranking falls through to its static paths and then shows its "no data for
    this area" notice, which is the honest thing to put on screen.
    """
    if want:
        slug = registry.pick(want, None, None)
        if slug is None:
            names = ", ".join(c["slug"] for c in registry.summary() if c["ready"])
            return None, "unknown or unavailable city %r; have: %s" % (want, names)
        return slug, None

    if gave_point:
        if lat is None or lon is None:
            return None, ("coordinates are not a usable lat, lon - "
                          "expected -90..90 and -180..180")
        hit = registry.containing(lat, lon)
        if hit is None:
            names = ", ".join(c["slug"] for c in registry.summary() if c["ready"])
            return None, ("no trained city covers %.4f, %.4f; have: %s"
                          % (lat, lon, names))
        return hit, None

    return registry.default_slug, None


def body_point(b: dict | None) -> tuple[float | None, float | None]:
    """The (lat, lon) a request is about, wherever the caller put it.

    /api/recommend and /api/species carry the point at the top level.
    /api/assistant routes on its CONTEXT, and a context keeps the point one
    level down under "aoi". Reading only the top level meant every assistant
    call looked point-less, fell through to the default city, and answered a
    question about Bengaluru with Ahmedabad's ranking and Ahmedabad's species.

    Returns (None, None) rather than raising for anything unusable, because
    the caller's fallback - the default city - is the right answer for a
    genuinely location-free request and the wrong one for a malformed number.
    Both are unroutable; neither should be a 500.
    """
    def one(d):
        if not isinstance(d, dict):
            return None, None
        try:
            la = float(d["lat"]) if d.get("lat") is not None else None
            lo = float(d["lon"]) if d.get("lon") is not None else None
        except (TypeError, ValueError):
            return None, None
        if la is None or lo is None:
            return None, None
        if not (-90.0 <= la <= 90.0 and -180.0 <= lo <= 180.0):
            return None, None
        return la, lo

    lat, lon = one(b)
    if lat is None:
        lat, lon = one((b or {}).get("aoi") if isinstance(b, dict) else None)
    return lat, lon


class Engine:
    """Loads + trains the pipeline once, then answers per-point queries."""

    def __init__(self, config_path: str) -> None:
        self.cfg = load_config(config_path)
        # MODEL_PROVIDER lets a deployment (the Dockerfile ships
        # `ENV MODEL_PROVIDER=mock`) pick the provider without editing the
        # tracked YAML. Shared with the CLI so both entry points behave
        # identically — see config.apply_env_overrides for the reasoning.
        apply_env_overrides(self.cfg)
        # The local OSM index loads discs around the cities being served.
        #
        # An Engine contributes its own centre but must NOT overwrite what is
        # already there. Engines are built LAZILY, so the first click in
        # Bengaluru would otherwise reset the focus to Bengaluru alone and
        # silently drop the map data for every other city the server is
        # serving - a bug that only appears on the second city, which is
        # exactly the kind that reaches a demo.
        try:
            bb = self.cfg.city.bbox                     # [lon_min, lat_min, lon_max, lat_max]
            here = ((bb[1] + bb[3]) / 2.0, (bb[0] + bb[2]) / 2.0)
            cur = _CITY_FOCUS[0]
            if cur is None:
                _CITY_FOCUS[0] = [here]
            elif isinstance(cur, tuple):
                _CITY_FOCUS[0] = [cur, here] if cur != here else [cur]
            elif here not in cur:
                _CITY_FOCUS[0] = list(cur) + [here]
            _CITY_FOCUS[1] = float(getattr(self.cfg.city, "osm_focus_km", 60.0) or 60.0)
        except Exception:
            pass
        # Two independent "mock" decisions:
        #  * adapters ALWAYS follow config (so real csv: streams like AQI are
        #    honored) — pass mock=False to load_panel.
        #  * the reasoning MODEL falls back to MockModel only when no LLM key is
        #    set, so the engine still runs fully offline.
        # `openvino` is a real provider that needs no key at all — it runs the
        # INT4 weights on this CPU — so it must not be mistaken for "no model
        # configured". Hosted providers still require their key before we trust
        # them; without one we fall back to the offline engine.
        self.mock_model = self.cfg.model.provider != "openvino" and not (
            os.environ.get("NVIDIA_API_KEY") or os.environ.get("OPENROUTER_API_KEY")
        )
        self.kb = kb_by_name()
        # Per-click reasoning engine: the real LLM when a provider key is set,
        # the deterministic offline engine otherwise. This is the ONLY place an
        # LLM is used — it answers the handful of clicks a user actually reads.
        # _fallback catches rate-limits/timeouts so a click never hard-fails.
        self._picker = build_model(self.cfg.model, self.mock_model, strict=False)
        self._fallback = MockModel()
        # build_model may have degraded to the offline engine (runtime missing,
        # weights not fetched). health() must report what is ACTUALLY answering,
        # not what the config asked for, so re-derive the flag from the object.
        if isinstance(self._picker, MockModel):
            self.mock_model = True
        self.assistant = Assistant(self)
        # Compile the assistant's language model in the background. The first
        # compile for an integrated GPU is tens of seconds, and the only
        # acceptable place to spend that is before anybody has asked
        # anything - never inside a reader's first question.
        try:
            llm_assistant.warm()
        except Exception:          # an optional model may never break startup
            log.debug("assistant LLM warm-up skipped", exc_info=True)
        self._build_and_train()

    def _build_and_train(self) -> None:
        cfg = self.cfg
        log.info("loading panel for %s (adapters from config; mock_model=%s)…",
                 cfg.city.name, self.mock_model)
        self.panel = load_panel(cfg, mock=False)  # honor configured adapters
        # Soil is loaded HERE, not only inside recommend(), because per-click
        # species matching needs it too. Without this the clicked-point pick
        # silently ignored pH and texture while the README said it did not.
        self.soil = load_soil(
            cfg.resolve(cfg.soil.soilgrids_csv) if cfg.soil.soilgrids_csv else None,
            cfg.resolve(cfg.soil.moisture_csv) if cfg.soil.moisture_csv else None,
            cfg.grid.h3_resolution,
        )
        # Batch forecasting/training is ALWAYS the offline deterministic model:
        # predict_future runs once per zone (146 cells) plus ~120 training calls.
        # Routing that through the LLM would mean ~270 requests at startup, which
        # this account answers with HTTP 429. The LLM is reserved for per-click
        # reasoning (self._picker) — the part a user actually reads.
        self.model = build_model(cfg.model, True)
        self.memory = MemoryStore(cfg.resolve(cfg.training.memory_path))
        log.info("training (backtest + memory) …")
        self.train_report = train(cfg, self.panel, self.model, self.memory)
        log.info("running recommendation pass …")
        result = recommend(cfg, self.panel, self.model, self.memory, self.train_report)
        self.ranked = result["ranked"]
        self.recommendations = result["recommendations"]
        # The trained-engine geojson for the map overlay, cached against the
        # file's mtime rather than read once and held for the process's life.
        #
        # It used to be read once here. That made a re-run of the engine, or
        # any tool that rewrites the file, invisible until the server was
        # restarted - and restarting means reloading the local OSM index,
        # which is minutes. So the map could sit there serving a ranking that
        # no longer existed on disk, with nothing on screen to say so.
        self._geo_path = cfg.resolve_out(cfg.run.outputs_dir) / "recommendations.geojson"
        self._geo_cache: tuple[float, dict] | None = None
        self.lessons = [
            r.get("lesson", "").strip()
            for r in reversed(self.memory.records)
            if r.get("lesson", "").strip()
        ][:12]
        self._build_greenloss()
        log.info(
            "engine ready: %d zones, %d memory records, model=%s | greenloss %s",
            len(self.ranked), len(self.memory), type(self.model).__name__,
            self.greenloss["count"],
        )

    @property
    def zones_geojson(self) -> dict:
        """The ranking as written to disk, re-read when the file changes.

        stat() on every request is cheap next to serving a few hundred
        polygons, and it means the file on disk is always what the map shows.
        A read that fails keeps the last good copy: a half-written file during
        someone else's rewrite should not blank the map.
        """
        try:
            mtime = self._geo_path.stat().st_mtime
        except OSError:
            return self._geo_cache[1] if self._geo_cache else {
                "type": "FeatureCollection", "features": []}
        if self._geo_cache and self._geo_cache[0] == mtime:
            return self._geo_cache[1]
        try:
            data = json.loads(self._geo_path.read_text(encoding="utf-8"))
        except Exception:
            return self._geo_cache[1] if self._geo_cache else {
                "type": "FeatureCollection", "features": []}
        self._geo_cache = (mtime, data)
        return data

    # Zone status thresholds on real NDVI (documented, not magic):
    #   GREEN_NDVI  — at/above this the cell is currently vegetated
    #   LOSS_DELTA  — forecast yr-on-yr NDVI change at/below this = meaningful loss
    GREEN_NDVI = 0.28
    LOSS_DELTA = -0.02

    def _build_greenloss(self) -> None:
        """All ranked cells as H3 polygons tagged green / yellow / red, from the
        trained engine's forecast. YELLOW (currently green but predicted to
        decline) is the whole point — it comes from ndvi_pred_delta, not a
        snapshot. GREEN/RED here are the engine's NDVI-based view; the browser
        refines them per-pixel (VARI) and with OSM (buildings/roads/water)."""
        feats = []
        for r in self.ranked.itertuples():
            nl, dd = float(r.ndvi_latest), float(r.ndvi_pred_delta)
            if not math.isfinite(nl) or not math.isfinite(float(r.score)):
                continue  # cell has no real NDVI coverage — omit, don't guess a colour
            if nl >= self.GREEN_NDVI and dd <= self.LOSS_DELTA:
                status = "yellow"          # has green, forecast to lose it
            elif nl >= self.GREEN_NDVI:
                status = "green"           # vegetated, stable/improving
            else:
                status = "red"             # low vegetation (plantable candidate)
            try:
                geom = {"type": "Polygon", "coordinates": [cell_boundary_lonlat(r.zone)]}
            except Exception:
                geom = None
            feats.append({
                "type": "Feature", "geometry": geom,
                "properties": {
                    "zone": r.zone, "rank": int(r.rank),
                    "score": round(float(r.score), 4),
                    "ndvi_latest": round(nl, 3),
                    "ndvi_slope_per_year": round(float(r.ndvi_slope) * 12, 4),
                    "ndvi_pred_delta": round(dd, 4),
                    "status": status,
                },
            })
        count = {s: sum(1 for f in feats if f["properties"]["status"] == s)
                 for s in ("green", "yellow", "red")}
        self.greenloss = {
            "type": "FeatureCollection",
            "features": feats,
            "thresholds": {"green_ndvi": self.GREEN_NDVI, "loss_delta": self.LOSS_DELTA},
            "count": count,
            "total_zones": len(feats),
        }

    def _reasoning_label(self) -> str:
        """What is actually answering clicks — named honestly. The old label
        said "nvidia-llm" whatever the provider was, which is wrong the moment
        inference is local."""
        if self.mock_model:
            return "offline-engine"
        return {
            "openvino": "openvino-local",
            "nvidia": "nvidia-llm",
            "openrouter": "openrouter-llm",
        }.get(self.cfg.model.provider, self.cfg.model.provider)

    def _quality(self) -> dict[str, Any]:
        """Screen the loaded panel once and keep the answer.

        Cached because health() is polled and this walks every zone; the
        panel does not change between reloads, so recomputing it per request
        would be work nobody asked for.
        """
        if getattr(self, "_quality_cache", None) is None:
            self._quality_cache = quality.check_panel(self.panel)
        return self._quality_cache

    def _accuracy(self) -> dict[str, Any]:
        """Measured forecast error, for the interface to show.

        Two separate things live here and they are NOT interchangeable:

        `backtest` is this city's own time-split validation, re-run every
        start. The model predicts a month it was not shown, against the value
        that actually occurred, `iterations` times. Its `skill` is the naive
        baseline's normalised error minus the model's on the SAME tasks, so
        positive means the trained model earned its place.

        `challenger` is the separately-trained neural forecaster from
        `python -m greenplan.forecast.train`. It is only ADOPTED if it shows
        positive held-out skill, and on this data it does not - Ahmedabad's
        MLP scores -1.41, meaning it is worse than a Theil-Sen trend with a
        seasonal profile. Reporting that plainly is the point: a bake-off that
        only ever announces wins is not a bake-off. The deployed forecaster is
        the baseline, and the interface should say so rather than let a reader
        assume a neural net is driving the map.

        Anything with no measured error says so with a null instead of a
        number.
        """
        tr = self.train_report or {}
        measured_at = "this session"
        if not tr:
            # The engine only re-runs its backtest when there are new months,
            # so a normal start has no fresh report - and reporting "accuracy:
            # unknown" because nothing happened this boot would be silly. The
            # last validation is written next to the memory it produced, so
            # read that and SAY it is the stored one rather than passing it off
            # as this session's.
            try:
                mp = self.cfg.resolve(self.cfg.training.memory_path)
                meta = mp.with_suffix("") .with_name(mp.stem.split(".")[0] + ".meta.json")
                if not meta.is_file():
                    meta = mp.parent / "memory.meta.json"
                if meta.is_file():
                    stored = json.loads(meta.read_text(encoding="utf-8"))
                    tr = stored.get("last_report") or {}
                    measured_at = stored.get("trained_at") or "a previous run"
            except Exception as exc:
                log.debug("stored backtest unreadable: %s", exc)
        mae = tr.get("mae") or {}
        out: dict[str, Any] = {
            "backtest": {
                "iterations": tr.get("iterations"),
                "horizon_months": tr.get("horizon"),
                # MAE in each metric's own units. traffic is the inert
                # placeholder at MCDA weight 0, so it is omitted rather than
                # reported as a suspiciously perfect 0.0.
                "mae": {k: round(float(v), 4) for k, v in mae.items()
                        if k != "traffic" and v is not None},
                "skill_vs_baseline": tr.get("skill_vs_baseline_second_half"),
                "norm_error": tr.get("norm_error_overall"),
                "memory_helped": tr.get("memory_helped"),
                "measured_at": measured_at,
            } if tr else None,
            "challenger": None,
            "deployed_forecaster": "baseline: Theil-Sen trend + detrended seasonal profile",
        }
        try:
            rp = self.cfg.resolve(self.cfg.model.forecaster_dir) / "report.json"
            if rp.is_file():
                rep = json.loads(rp.read_text(encoding="utf-8"))
                skill = rep.get("skill_combined")
                out["challenger"] = {
                    "model": rep.get("model"),
                    "skill_combined": skill,
                    "adopted": bool(skill is not None and skill > 0),
                    "n_test": rep.get("n_test"),
                    "per_metric": {
                        k: {"test_mae": v.get("test_mae"),
                            "baseline_mae": v.get("baseline_mae"),
                            "skill": v.get("skill_vs_baseline")}
                        for k, v in (rep.get("per_metric") or {}).items()
                        if not v.get("inert_placeholder")
                    },
                }
                if out["challenger"]["adopted"]:
                    out["deployed_forecaster"] = "challenger: %s (positive held-out skill)" % rep.get("model")
        except Exception as exc:      # a missing or malformed report is not fatal
            log.debug("challenger report unreadable: %s", exc)
        return out

    def health(self) -> dict[str, Any]:
        tr = self.train_report or {}
        return {
            "ok": True,
            "city": self.cfg.city.name,
            # Two models, deliberately. `forecast_model` does the 146-zone
            # batch numerically; `reasoning_model` answers the clicks a human
            # reads. Reporting only one of them misrepresents the system.
            "model": type(self._picker).__name__,
            "forecast_model": type(self.model).__name__,
            "mock_model": self.mock_model,
            "aqi_source": self.cfg.adapters.aqi,
            "zones": int(len(self.ranked)),
            "memory_records": int(len(self.memory)),
            "trained": int(len(self.memory)) > 0,
            "retrained_this_session": self.train_report is not None,
            "memory_helped": tr.get("memory_helped"),
            # How wrong this engine actually is, measured rather than claimed.
            #
            # The product tells a planner where to plant on the strength of a
            # 12-month forecast, and until now it never said how good that
            # forecast is. "Accuracy" for a regression is an error bar, not a
            # percentage, so this reports mean absolute error on held-out
            # tasks in the units of each metric - AQI points, NDVI index -
            # together with the sample size, because an error over 60 tasks
            # and one over 6 are not the same claim.
            "accuracy": self._accuracy(),
            "ndvi_source": self.cfg.adapters.green_cover,
            "reasoning": self._reasoning_label(),
            "reasoning_model": (
                None if self.mock_model
                else self.cfg.model.model_dir if self.cfg.model.provider == "openvino"
                else self.cfg.model.name
            ),
            "reasoning_device": (
                self.cfg.model.device if self.cfg.model.provider == "openvino" else None
            ),
            "greenloss": self.greenloss["count"],
            "assistant": True,
            # The trained intent classifier, when its weights are present.
            # Reported with the accuracy it MEASURED, not with a claim, and
            # {"loaded": false} when it is absent - the assistant works
            # either way and a reader should be able to tell which.
            "intent_classifier": intent_model.info(),
            # The local language model behind the assistant's free-text
            # answers. Reports what is actually loaded and on which device,
            # so "is the AI running" has an answer that is not a guess.
            "assistant_llm": llm_assistant.info(),
            # What in the loaded data does not look right. Reported rather
            # than repaired: an implausible reading is sometimes a real
            # monsoon flush, and silently smoothing it is how a confident
            # wrong answer gets made.
            "data_quality": self._quality(),
            "species_kb": len(SPECIES_KB),
            "soil_cells": int(len(self.soil)),
            "languages": [l["code"] for l in i18n.available()],
            # Both numbers, deliberately. `languages` is what actually works;
            # `languages_declared` is what index.json aspires to. Reporting
            # only the second is how the picker came to offer thirteen when
            # five had files.
            "languages_declared": [l["code"] for l in i18n.available(all_declared=True)],
            # Whether map features are answered locally or by the public
            # Overpass instance. Reported because it changes the reliability
            # of every map panel, and a reader should not have to guess which
            # one they are on.
            "osm_local": _osm_health(),
        }

    def recommend_point(self, body: dict[str, Any]) -> dict[str, Any]:
        """Species pick + justification for one clicked point, from the engine."""
        far = _outside_india(body.get("lat"), body.get("lon"), body.get("country_code"),
                             body.get("region"), body.get("region_code"))
        if far:
            return far
        aqi = _num(body.get("aqi"), 90.0)
        # accept ndvi (0..1) directly, or a 0..100 "green"/canopy percentage
        ndvi = body.get("ndvi")
        if ndvi is None and body.get("green") is not None:
            ndvi = _num(body.get("green"), 40.0) / 100.0
        if ndvi is None and body.get("vegPct") is not None:
            ndvi = _num(body.get("vegPct"), 40.0) / 100.0
        ndvi = float(np.clip(_num(ndvi, 0.4), 0.0, 1.0))
        plantable = float(np.clip(_num(body.get("plantable"), 1.0 - ndvi), 0.0, 1.0))
        lat, lon = body.get("lat"), body.get("lon")
        try:
            zone = latlng_to_cell(float(lat), float(lon), self.cfg.grid.h3_resolution)
        except Exception:
            zone = "point"

        # A stand-in for a point the trained grid does not cover. It is NOT the
        # MCDA score and must never be presented as one: different inputs
        # (today's AQI, not its forecast change; raw NDVI, not its decline),
        # different weights, and no cross-cell normalisation, so it is not even
        # on the same scale. Where the panel covers the cell, the real score
        # replaces it below.
        score = float(np.clip(0.3 * (aqi / 300.0) + 0.35 * (1.0 - ndvi) + 0.1 * plantable, 0, 1))
        # Real values wherever the trained panel covers this cell. The forecast
        # delta and the NDVI slope are the two things a browser click cannot
        # know; pinning them at 0.0 made every justification read "predicted
        # AQI change +0.0" no matter where the user clicked. Soil likewise:
        # it was hardcoded None while the README said species respected pH.
        prof = self.soil.get(zone)
        hist = self._panel_row(zone)
        # Is this click inside the city the engine was actually trained on?
        # Everything downstream depends on the answer, and getting it wrong is
        # not a cosmetic matter: `hist.get("aqi_pred_delta") or 0.0` turned an
        # ABSENT history into "predicted AQI change +0.0", which reads as a
        # measured forecast of no change. A user clicking Delhi was told the
        # air there is forecast to hold steady, by a model that has never seen
        # Delhi. Absent and zero are different claims.
        trained = bool(hist)
        # The number the ranking actually uses, wherever there is one.
        #
        # This used to ship the stand-in above under the name "Priority score",
        # in the same sentence as the panel's real forecast values. For cell
        # 8742cea64ffffff the report said "Priority score 0.385" while the
        # Priority view, the worklist and the exported GeoJSON all said 0.616
        # and rank 46 — two numbers, one name, one cell, and nothing on screen
        # to say they were computed differently. A planner checking the report
        # against the programme found a contradiction and no way to resolve it.
        #
        # Off-panel the stand-in stays, and the justification's other branch
        # already refuses to call it a priority score there: it says "live
        # readings only — no trained history for this cell" and prints no score
        # at all.
        panel_score = hist.get("score") if trained else None
        row = {
            "zone": zone,
            "score": round(panel_score if panel_score is not None else score, 3),
            "aqi_latest": round(aqi, 1),
            "aqi_pred_delta": hist.get("aqi_pred_delta") if trained else None,
            "traffic_latest": None, "traffic_pred_delta": None,
            # Quote what the score was actually computed from.
            #
            # These used to be the browser's numbers even where the panel had
            # its own, so the justification read "priority score 0.616 ... with
            # canopy at 0.29 and plantable-space 0.71" for a cell the engine
            # scored from NDVI 0.199 and plantable 0.67. One sentence, two
            # instruments: MODIS NDVI over 42 months on one side, a
            # visible-band greenness index off today's satellite tiles on the
            # other, presented as the reasoning behind a single number. The
            # browser's canopy is not wrong and the panel still shows it, under
            # its own label - it just did not produce this score.
            "ndvi_latest": hist.get("ndvi_latest") if trained else round(ndvi, 3),
            "ndvi_slope": hist.get("ndvi_slope") if trained else None,
            "plantable_space": (hist.get("plantable_space") if trained
                                else round(plantable, 2)),
            "soil": prof.as_dict() if prof is not None else None,
        }
        # Soil the Green Vision field kit measured near this point (the
        # studio sends it only for real readings within 500 m and 24 h).
        # It joins the SoilGrids/SMAP profile rather than replacing it: pH
        # and texture still come from SoilGrids, wetness from the probe.
        measured = _measured_soil(body.get("measured"))
        if measured:
            row["soil"] = {**(row["soil"] or {}), **measured}
        used = self._reasoning_label()
        write = None
        if self.cfg.model.provider == "openvino":
            # ON THIS MACHINE: the matcher picks, the model explains.
            #
            # Asking the 1.5B local model for the whole JSON - zone id,
            # species from a 30-row table, justification - failed almost
            # every time: it copied zone ids out of the lessons, picked names
            # not in the table, or ran out of tokens mid-object. Three
            # re-asks at up to a minute each, then the fallback, and every
            # click in the Area panel read "offline-engine (LLM
            # unavailable)" after a long wait. So the species come from the
            # deterministic matcher, which is already tested against the
            # soil and rainfall filters below, and the model writes only the
            # sentence a planner reads - from the cell's own figures, with
            # every number checked against them before it is shown.
            recs = self._fallback.recommend([row], self.lessons)
            names = validate_selection(recs[0]["species"]) if recs else []
            names = self._drop_thirsty(names, _num(body.get("rain_mm_yr"), None))
            facts = [f"Priority score: {row['score']:.3f} (0 to 1, higher means plant sooner)",
                     f"Air quality index now: {row['aqi_latest']:.0f}"]
            if row.get("aqi_pred_delta") is not None:
                facts.append(f"Forecast change in air quality index: {row['aqi_pred_delta']:+.1f} "
                             f"({'getting worse' if row['aqi_pred_delta'] > 0 else 'improving'})")
            if row.get("ndvi_slope") is not None:
                # ndvi_slope is per MONTH (the panel is monthly; engine.py
                # reports ndvi_slope * 12 as the yearly trend). This line used
                # to print it as "a year", so the AI-written reason understated
                # the trend twelvefold next to the rule-based +0.0010/yr.
                facts.append(f"Green cover is {'falling' if row['ndvi_slope'] < 0 else 'rising'} "
                             f"by {abs(row['ndvi_slope']) * 12:.4f} NDVI a year")
            if row.get("plantable_space") is not None:
                # Worded so it cannot be read as green cover: the model turned
                # "not vegetated: 55%" into "green cover at 55%".
                facts.append(f"Ground without any vegetation, so with room to plant: "
                             f"{round(row['plantable_space'] * 100)}% of the cell")
            if row.get("soil"):
                sd = row["soil"]
                if sd.get("ph") is not None:
                    facts.append(f"Soil pH: {sd['ph']}")
                if sd.get("texture"):
                    facts.append(f"Soil texture: {sd['texture']}")
                if sd.get("measured_soil_pct") is not None:
                    facts.append("Soil wetness measured on site by the field kit: "
                                 f"{round(sd['measured_soil_pct'])} on a scale from 0 (dry air) to 100 (water)")
            if names:
                facts.append("Species chosen: " + ", ".join(names))
            if str(body.get("text") or "") == "later" and recs:
                # The studio asked for the advice now and the sentence after.
                # Writing it takes the 1.5B model 6-50 s on an integrated GPU
                # (13 s typical, measured 2026-12-12), one request at a time,
                # and the studio gave up on this whole reply after 9 s - so on
                # a slower laptop the species list, computed in about 5 ms,
                # never reached the point report. Now the rule-based reason
                # goes out at once, labelled as not AI-written, with the facts
                # the model would write from; the studio sends those to
                # /api/ai/write and swaps the sentence in when it is ready.
                used = "offline-engine"
                write = {"task": "justify_cell", "facts": facts}
            else:
                said = ai_tools.write({"task": "justify_cell", "facts": facts})
                if said.get("ok"):
                    recs = [{**recs[0], "justification": said["text"]}]
                    used = "openvino-local (written on this machine, %s)" % (said.get("device") or "OpenVINO")
                else:
                    used = "offline-engine"
            species = [self._species_card(n) for n in names]
        else:
            try:
                recs = self._picker.recommend([row], self.lessons)
            except Exception as exc:  # 429 / timeout / invalid JSON from the provider
                log.warning("LLM failed (%s); using offline engine", exc)
                recs = self._fallback.recommend([row], self.lessons)
                used = "offline-engine (LLM unavailable)"
            names = validate_selection(recs[0]["species"]) if recs else []
            names = self._drop_thirsty(names, _num(body.get("rain_mm_yr"), None))
            species = [self._species_card(n) for n in names]
        return {
            "source": used,
            "zone": zone,
            # So the interface can say which of the two it is looking at
            # instead of implying a trained history everywhere.
            "trained_cell": trained,
            "city": self.cfg.city.name,
            "justification": recs[0]["justification"] if recs else "",
            "species": species,
            "score": row["score"],
            # Which soil the species check used, so the studio can say so.
            "soil_source": ((row["soil"] or {}).get("measured_source")
                            or ("SoilGrids / SMAP" if row["soil"] else None)),
            # Only with text="later": what to send to /api/ai/write for the
            # AI-written reason. None means the reply above is final.
            "write": write,
        }

    # ------------------------------------------------------------------
    # Assistant-facing surface
    # ------------------------------------------------------------------
    # Everything the natural-language layer is allowed to read goes through
    # these methods. They return JSON-safe dicts and never raise: the
    # assistant must be able to say "I don't have that" rather than 500.

    def reasoning_label(self) -> str:
        return self._reasoning_label()

    def n_zones(self) -> int:
        return int(len(self.ranked))

    def _panel_row(self, zone: str) -> dict[str, Any]:
        """The trained panel's row for one H3 cell, or {} when the cell is
        outside the modelled city. A click in Mumbai is a legitimate action;
        it just has no 42-month history behind it."""
        try:
            hit = self.ranked[self.ranked["zone"] == zone]
            if hit.empty:
                return {}
            r = hit.iloc[0]
        except Exception:
            return {}

        def g(name: str, digits: int = 4):
            try:
                v = float(r[name])
            except Exception:
                return None
            return round(v, digits) if math.isfinite(v) else None

        slope = g("ndvi_slope", 6)
        return {
            "zone": zone,
            "rank": int(r["rank"]),
            "score": g("score"),
            "aqi_latest": g("aqi_latest", 1),
            "aqi_pred_delta": g("aqi_pred_delta", 1),
            "ndvi_latest": g("ndvi_latest", 3),
            "ndvi_slope": slope,
            "ndvi_trend_per_year": round(slope * 12, 4) if slope is not None else None,
            "ndvi_pred_delta": g("ndvi_pred_delta"),
            "plantable_space": g("plantable_space", 2),
        }

    def cell_report(self, lat: float, lon: float):
        """What the trained engine knows about the cell containing (lat, lon)."""
        try:
            zone = latlng_to_cell(float(lat), float(lon), self.cfg.grid.h3_resolution)
        except Exception:
            return None
        row = self._panel_row(zone)
        if not row:
            return None
        rec = next((r for r in self.recommendations if r["zone"] == zone), None)
        rank, n = row.get("rank"), self.n_zones()
        parts = []
        if rank:
            parts.append("This point falls in H3 cell `%s`, which the engine ranks "
                         "**#%d of %d** for planting priority" % (zone, rank, n))
            if row.get("score") is not None:
                parts.append(" (score %.3f)" % row["score"])
            parts.append(".")
        if row.get("ndvi_trend_per_year") is not None:
            parts.append(" Its MODIS NDVI trend over 42 months is **%+.4f/yr**"
                         % row["ndvi_trend_per_year"])
            if row.get("aqi_pred_delta") is not None:
                parts.append(", with forecast AQI change **%+.1f**" % row["aqi_pred_delta"])
            parts.append(".")
        row["sentence"] = "".join(parts) or ("This point is in H3 cell `%s`." % zone)
        if rec:
            row["species"] = rec.get("species", [])
            row["justification"] = rec.get("justification", "")
        return row

    def soil_report(self, lat: float, lon: float):
        try:
            zone = latlng_to_cell(float(lat), float(lon), self.cfg.grid.h3_resolution)
        except Exception:
            return None
        prof = self.soil.get(zone)
        if prof is None:
            return None
        return {
            "zone": zone, "ph": prof.ph, "ph_class": prof.ph_class,
            "texture": prof.texture_class, "texture_simple": prof.texture_simple,
            "sand": prof.sand, "silt": prof.silt, "clay": prof.clay,
            "organic_carbon": prof.soc, "nitrogen": prof.nitrogen,
            "moisture": prof.moisture,
        }

    def top_cells(self, n: int = 5) -> list[dict[str, Any]]:
        out: list[dict[str, Any]] = []
        rec_by_zone = {r["zone"]: r for r in self.recommendations}
        for r in self.ranked.head(max(1, min(100, int(n)))).itertuples():
            try:
                if not math.isfinite(float(r.score)):
                    continue
                lat, lon = cell_center(r.zone)
            except Exception:
                lat = lon = None
            rec = rec_by_zone.get(r.zone, {})
            out.append({
                "zone": r.zone, "rank": int(r.rank), "score": float(r.score),
                "lat": lat, "lon": lon,
                "aqi_latest": float(r.aqi_latest),
                "aqi_pred_delta": float(r.aqi_pred_delta),
                "ndvi_latest": float(r.ndvi_latest),
                "ndvi_trend_per_year": float(r.ndvi_slope) * 12,
                "plantable_space": float(r.plantable_space),
                "species": rec.get("species", []),
                "justification": rec.get("justification", ""),
            })
        return out

    def bare_cells(self, lat=None, lon=None, n=5) -> list[dict[str, Any]]:
        """Ranked cells with the most plantable space, nearest first.

        This is the "where is there actually room" question, which is not the
        same as the priority ranking: a cell can be top-ranked on air quality
        and have nowhere to put a tree."""
        rows = []
        for r in self.ranked.itertuples():
            try:
                ps = float(r.plantable_space)
                if not math.isfinite(ps) or ps < 0.45:
                    continue
                clat, clon = cell_center(r.zone)
            except Exception:
                continue
            d = None
            if lat is not None and lon is not None:
                # Equirectangular is accurate well past the 100 km2 perimeter.
                dx = (clon - float(lon)) * 111.32 * math.cos(math.radians(float(lat)))
                dy = (clat - float(lat)) * 110.57
                d = math.hypot(dx, dy)
            rows.append({
                "zone": r.zone, "rank": int(r.rank),
                "plantable_space": ps,
                "ndvi_latest": float(r.ndvi_latest),
                "score": float(r.score),
                "lat": clat, "lon": clon,
                "dist_km": d if d is not None else 0.0,
            })
        rows.sort(key=lambda x: (x["dist_km"], -x["plantable_space"]))
        return rows[:max(1, min(20, int(n)))]

    # -- species matching -------------------------------------------------
    #
    # The piece the browser cannot do on its own: the page's 16-row seed list
    # carries no soil column at all. Here the full KB is filtered against the
    # cell's real SoilGrids pH and texture first, then scored on the
    # conditions actually measured at the point.

    _GOAL_CONTEXT = {
        "park": ("park",), "greenbelt": ("park", "peri-urban", "belt"),
        "riverfront": ("riverbank", "lakefront"),
        "community": ("park", "campus", "garden"),
        "campus": ("campus", "courtyard"),
        "avenue": ("avenue", "median", "street"),
        "residential": ("avenue", "compact", "home", "garden"),
        "industrial": ("peri-urban", "boundary", "screen"),
        "wetland": ("riverbank", "lakefront"),
    }

    # Phrases in a KB row's `context` that mean the species needs real room.
    # Planting one of these on a small urban plot is a decision to fell it, or
    # the wall next to it, inside twenty years.
    _NEEDS_ROOM = ("large park", "open ground", "wide avenue", "peri-urban")

    def _drop_thirsty(self, names, rain_mm_yr):
        """Remove species that cannot be established on this much rain.

        The point report's species come from the model picker, which ranks on
        the cell's pollution and canopy and knows nothing about rainfall. On a
        200 mm site it was recommending Banyan and Peepal - the two highest
        establishment-water species in the catalogue, 11,000 and 9,000 L/yr
        against a median near 4,000. Correct for the cell, indefensible for
        the climate.

        This drops only what is genuinely unaffordable, and only when the
        rainfall is actually known. A missing reading removes nothing: an
        absent measurement must not silently narrow a recommendation.
        """
        if rain_mm_yr is None or not (rain_mm_yr < 400):
            return names
        kb = {sp["common"]: sp for sp in SPECIES_KB}

        def affordable(n):
            row = kb.get(n)
            if not row:
                return True                 # not in the KB: not ours to judge
            # The combination that is unaffordable under 400 mm is a LARGE
            # crown that is not itself drought-frugal: the crown sets how much
            # water it wants and the water_need says whether it can go without.
            # A large low-water native (Neem) stays; a large medium-water Ficus
            # does not.
            return not (row.get("canopy") == "large"
                        and row.get("water_need") != "low")

        keep = [n for n in names if affordable(n)]
        # Never hand back an empty list - a shorter honest answer beats none.
        return keep or names

    def match_species(self, lat=None, lon=None, aqi=None, canopy_pct=None,
                      rain_mm_yr=None, goal="park", limit=5,
                      area_m2=None, lang="en", measured=None,
                      country_code=None, region=None, region_code=None) -> dict[str, Any]:
        """Rank the KB for one location. Deterministic and explainable - every
        point of every score is attributable to a measured input."""
        far = _outside_india(lat, lon, country_code, region, region_code)
        if far:
            return far
        prof = None
        if lat is not None and lon is not None:
            try:
                zone = latlng_to_cell(float(lat), float(lon), self.cfg.grid.h3_resolution)
                prof = self.soil.get(zone)
            except Exception:
                prof = None

        dirty = aqi is not None and aqi >= 120
        filthy = aqi is not None and aqi >= 180
        dry = rain_mm_yr is not None and rain_mm_yr < 750
        very_dry = rain_mm_yr is not None and rain_mm_yr < 400
        bare = canopy_pct is not None and canopy_pct < 12
        wants = self._GOAL_CONTEXT.get(goal, ("park",))
        # Plot-size bands. 2 ha is roughly where a Banyan or a Rain Tree stops
        # being a centrepiece and starts being a problem; 0.5 ha is where even
        # a large crown crowds everything else out.
        small = area_m2 is not None and area_m2 < 20000
        tiny = area_m2 is not None and area_m2 < 5000

        # Soil wetness the field kit measured near here joins the SoilGrids
        # profile for the filter (pH and texture still come from SoilGrids).
        meas = _measured_soil(measured)
        soil_for_filter = ({**(prof.as_dict() if prof is not None else {}), **meas}
                           if meas else prof)
        compatible = [sp for sp in SPECIES_KB if species_soil_ok(sp, soil_for_filter)]
        soil_filtered = len(compatible) < len(SPECIES_KB)
        use_compatible = len(compatible) >= 6
        pool = compatible if use_compatible else SPECIES_KB
        soil_relaxed = soil_filtered and not use_compatible

        def score(sp):
            s, why = 0.0, []
            tol = {"high": 2.0, "medium": 1.0, "low": 0.0}[sp["pollution_tolerance"]]
            if filthy:
                s += tol * 2.5
                if tol >= 2.0:
                    why.append(i18n.t("why.tolerant_at", lang, aqi="%.0f" % aqi))
            elif dirty:
                s += tol * 1.8
                if tol >= 2.0:
                    why.append(i18n.t("why.high_tolerance", lang))
            else:
                s += tol * 0.8
            if very_dry and sp["water_need"] == "low":
                s += 2.5
                why.append(i18n.t("why.survives_rain", lang, mm="%.0f" % rain_mm_yr))
            elif dry and sp["water_need"] == "low":
                s += 1.6
                why.append(i18n.t("why.low_water", lang))
            elif dry and sp["water_need"] == "high":
                s -= 1.5
            if bare and sp["canopy"] == "large" and not small:
                s += 1.2
                why.append(i18n.t("why.large_crown", lang))
            if sp["native_status"] == "native":
                s += 0.8
                why.append(i18n.t("why.native", lang))
            ctxs = sp.get("context", "").lower()
            if any(w in ctxs for w in wants):
                s += 1.5
                why.append(i18n.t("why.belongs", lang,
                                  goal=i18n.t("goal." + goal, lang)))
            if "aggressive" in ctxs and goal in (
                "avenue", "residential", "campus", "community"
            ):
                s -= 2.5
                why.append(i18n.t("why.aggressive", lang))
            # Fit to the ground actually available. Only species whose own
            # KB row says they need open ground are penalised by plot size -
            # a large tree is not a problem on a hectare, a Banyan is.
            if small and any(w in ctxs for w in self._NEEDS_ROOM):
                s -= 3.0
                why.append(i18n.t("why.needs_room", lang))
            if tiny and sp["canopy"] == "large":
                s -= 2.5
            if prof is not None and prof.ph is not None and use_compatible:
                why.append(i18n.t("why.tolerates_ph", lang, ph="%.1f" % prof.ph))
            return s, why

        scored = sorted(((score(sp), sp) for sp in pool),
                        key=lambda t: t[0][0], reverse=True)
        species = []
        for (sc, why), sp in scored[:max(1, min(10, int(limit)))]:
            card = self._species_card(sp["common"])
            card["score"] = round(sc, 2)
            uniq = list(dict.fromkeys(why))[:3]
            card["why"] = (", ".join(uniq).capitalize() + "."
                           if uniq else i18n.t("why.default", lang))
            species.append(card)

        cond = []
        if aqi is not None:
            cond.append(i18n.t("match.cond_aqi", lang, aqi="%.0f" % aqi))
        if rain_mm_yr is not None:
            cond.append(i18n.t("match.cond_rain", lang, mm="{:,.0f}".format(rain_mm_yr)))
        if canopy_pct is not None:
            cond.append(i18n.t("match.cond_canopy", lang, pct="%.0f" % canopy_pct))
        if prof is not None and prof.ph is not None:
            cond.append(i18n.t("match.cond_soil", lang, ph="%.1f" % prof.ph)
                        + (" (%s)" % prof.texture_class if prof.texture_class else ""))
        if area_m2 is not None:
            cond.append(i18n.t("match.cond_plot", lang, ha="%.2f" % (area_m2 / 10000.0)))
        if meas and "measured_soil_pct" in meas:
            cond.append("soil wetness %.0f%% measured on site" % meas["measured_soil_pct"])
        headline = (i18n.t("match.headline", lang, conditions=", ".join(cond))
                    if cond else i18n.t("match.headline_none", lang))

        caveats = []
        if prof is None:
            caveats.append(i18n.t("match.caveat_nosoil", lang))
        elif soil_relaxed:
            caveats.append(i18n.t("match.caveat_relaxed", lang))
        caveats.append(i18n.t("match.caveat_always", lang))
        return {"species": species, "headline": headline,
                "caveats": " ".join(caveats),
                "soil": prof.as_dict() if prof is not None else None,
                "soil_source": (meas["measured_source"] if meas and "measured_soil_pct" in meas
                                else ("SoilGrids" if prof is not None else None))}

    # -- layout planning ---------------------------------------------------

    def layout_plan(self, area_m2, goal, species, rain_mm_yr=None, aqi=None,
                    lang="en"):
        """Turn an area and a species shortlist into a placeable plan.

        Spacing follows mature crown width, not a round number: a Banyan at
        8 m centres is a plan to fell half of them in year fifteen."""
        area_m2 = max(200.0, float(area_m2))
        crown = {"small": 5.0, "medium": 8.0, "large": 12.0}

        # A planting plan is a structure, not a leaderboard. Take the best
        # available species in each canopy stratum so the result has shade
        # trees, a body, and an edge - which is also how it stays diverse
        # without diversity being bolted on afterwards.
        #   (large, medium, small) targets by plot size
        #
        # WIDE ENOUGH TO PASS OUR OWN REVIEW.
        #
        # These targets used to come to 3-8 species, and the cap below let
        # any one of them take 30% of the trees. The design review in the
        # studio then graded the result against Santamour's 10/20/30 rule
        # and returned CRITICAL - on a plan this same function had just
        # written. A 1 ha park came back with 20 Amla and 20 Bael out of 67
        # and its own reviewer told the planner to cap the largest species
        # at 6. Two engines in one app contradicting each other about the
        # same design is worse than either being wrong on its own.
        #
        # Ten species is the floor that makes 10% reachable at all, so the
        # mid-size bands now aim past it and the cap below follows suit.
        if area_m2 < 2000:
            target = (1, 2, 2)
        elif area_m2 < 10000:
            target = (2, 4, 4)
        elif area_m2 < 50000:
            target = (4, 5, 4)
        else:
            target = (5, 6, 5)
        if goal == "avenue":
            target = (1, 2, 0)            # a street wants uniform crowns, not an edge

        by_size = {"large": [], "medium": [], "small": []}
        for sp in species:
            by_size.setdefault(sp.get("canopy", "medium"), []).append(sp)

        picks, seen = [], set()
        for size, want in zip(("large", "medium", "small"), target):
            for sp in by_size.get(size, [])[:want]:
                if sp["common"] not in seen:
                    picks.append(sp)
                    seen.add(sp["common"])
        # A stratum can come back empty once soil and pollution filters have
        # run; backfill from the ranking rather than shipping a thin mix.
        for sp in species:
            if len(picks) >= sum(target):
                break
            if sp["common"] not in seen:
                picks.append(sp)
                seen.add(sp["common"])
        if not picks:
            picks = [{"common": "Neem", "canopy": "large"}]

        # Spacing follows the crowns actually chosen.
        avg = sum(crown.get(s.get("canopy", "medium"), 8.0) for s in picks) / len(picks)
        if goal == "avenue":
            avg = max(avg, 10.0)          # a row of street trees, not a thicket
        # Canopy must not exceed the plot: reserve ground for paths, water and
        # the open space that makes a park usable rather than a woodlot.
        share = 0.55 if goal in ("park", "community", "campus") else 0.75
        plantable = area_m2 * share
        n_trees = int(max(3, min(600, plantable / (avg ** 2))))

        # Weight the split by crown: one Neem occupies what four Amlas do, so
        # an even split by count would still be a plan dominated by big trees.
        weights = [1.0 / (crown.get(s.get("canopy", "medium"), 8.0) ** 2) for s in picks]
        wsum = sum(weights) or 1.0
        # ...but cap any one species, or pure area-weighting hands 45% of a
        # park to whichever small tree ranked first. A stand where one species
        # is a third of the trees is the monoculture risk this mix exists to
        # avoid, so no species exceeds `cap_share` while others can absorb it.
        #
        # Santamour 10/20/30, the same rule the design review applies. 10%
        # is only achievable with ten species or more, so the cap is the
        # tighter of the rule and what this mix can actually carry - a
        # four-species mix cannot put any species under 25% however it is
        # split, and pretending otherwise would just leave trees unplanted.
        if goal == "avenue":
            # A street wants uniform crowns; diversity there is handled by
            # varying between streets, not within one.
            cap_share = 0.45 if len(picks) < 4 else 0.34
        elif len(picks) >= 4:
            cap_share = max(0.10, 1.0 / len(picks))
        else:
            cap_share = 0.45
        cap = max(1, int(n_trees * cap_share))
        raw = [max(1, round(n_trees * w / wsum)) for w in weights]
        capped = [min(r, cap) for r in raw]
        # Redistribute what the cap freed onto the species still under it.
        spare = n_trees - sum(capped)
        guard = 0
        while spare > 0 and guard < 1000:
            room = [i for i, c in enumerate(capped) if c < cap]
            if not room:
                break
            for i in room:
                if spare <= 0:
                    break
                capped[i] += 1
                spare -= 1
            guard += 1
        mix, left = [], n_trees
        for i, sp in enumerate(picks):
            take = min(capped[i], left)
            if i == len(picks) - 1:
                take = min(left, max(take, 0))
            if take <= 0:
                continue
            mix.append({"species": sp["common"], "count": int(take)})
            left -= take

        elements = []
        if goal in ("park", "community", "campus"):
            elements += [
                {"id": "path_gravel", "name": "Gravel trail", "unit": "m2",
                 "qty": round(area_m2 * 0.06)},
                {"id": "meadow", "name": "Native grass meadow", "unit": "m2",
                 "qty": round(area_m2 * 0.15)},
                {"id": "shrub", "name": "Shrub massing", "unit": "m2",
                 "qty": round(area_m2 * 0.08)},
                {"id": "bench", "name": "Bench", "unit": "each",
                 "qty": max(3, int(area_m2 / 1200))},
                {"id": "light", "name": "Solar path light", "unit": "each",
                 "qty": max(2, int(area_m2 / 2000))},
                {"id": "tap", "name": "Drinking water point", "unit": "each",
                 "qty": max(1, int(area_m2 / 8000))},
                {"id": "compost", "name": "Composting bay", "unit": "each",
                 "qty": 1},
            ]
            # A park nobody can sit in the shade of is a lawn. Above half a
            # hectare there is room for shelter and, on a campus, for play.
            if area_m2 >= 5000:
                elements.append({"id": "gazebo", "name": "Shade pavilion",
                                 "unit": "each", "qty": 1})
            if goal in ("campus", "community") and area_m2 >= 4000:
                elements.append({"id": "play", "name": "Play equipment",
                                 "unit": "each", "qty": 1})
        if goal in ("industrial", "avenue", "greenbelt"):
            elements.append({"id": "hedge", "name": "Hedge screen", "unit": "m",
                             "qty": round(2 * math.sqrt(area_m2))})
        if goal in ("riverfront", "wetland"):
            elements.append({"id": "swale", "name": "Bioswale", "unit": "m",
                             "qty": round(math.sqrt(area_m2))})
        if rain_mm_yr is not None and rain_mm_yr < 750:
            elements += [
                {"id": "drip", "name": "Drip irrigation", "unit": "m2",
                 "qty": round(plantable * 0.5)},
                {"id": "mulch", "name": "Mulched planting bed", "unit": "m2",
                 "qty": round(plantable * 0.25)},
            ]
        if area_m2 >= 300:
            elements.append({"id": "rwh", "name": "Rainwater recharge pit",
                             "unit": "each", "qty": max(1, int(area_m2 / 5000))})

        why = [i18n.t("plan.spacing", lang, spacing="%.0f" % avg),
               i18n.t("plan.mix", lang, n=len(mix))]
        if goal in ("park", "community", "campus"):
            why.append(i18n.t("plan.open", lang))
        if rain_mm_yr is not None and rain_mm_yr < 750:
            why.append(i18n.t("plan.drip", lang, mm="{:,.0f}".format(rain_mm_yr)))
        if aqi is not None and aqi >= 120:
            why.append(i18n.t("plan.tolerance", lang, aqi="%.0f" % aqi))
        if area_m2 >= 300:
            why.append(i18n.t("plan.recharge", lang))

        return {"n_trees": sum(m["count"] for m in mix), "spacing_m": round(avg, 1),
                "mix": mix, "elements": elements, "rationale": " ".join(why),
                "plantable_m2": round(plantable)}

    def _species_card(self, name: str) -> dict[str, Any]:
        k = self.kb.get(name, {})
        return {
            "common": name,
            "botanical": k.get("botanical", ""),
            "native_status": k.get("native_status", ""),
            "canopy": k.get("canopy", ""),
            "pollution_tolerance": k.get("pollution_tolerance", ""),
            "water_need": k.get("water_need", ""),
            "context": k.get("context", ""),
            "soil_ph": k.get("soil_ph", ""),
        }


def _measured_soil(m: Any) -> dict[str, Any] | None:
    """Validate the studio's `measured` block (field-kit readings). Anything
    out of range is dropped rather than trusted: these numbers change which
    species are offered."""
    if not isinstance(m, dict):
        return None
    def rng(k: str, lo: float, hi: float) -> float | None:
        try:
            v = float(m.get(k))
        except (TypeError, ValueError):
            return None
        return v if math.isfinite(v) and lo <= v <= hi else None
    out: dict[str, Any] = {}
    soil = rng("soil_pct", 0.0, 100.0)
    if soil is not None:
        out["measured_soil_pct"] = round(soil, 1)
    t = rng("t_soil_c", -10.0, 70.0)
    if t is not None:
        out["measured_t_soil_c"] = round(t, 1)
    ci = rng("cone_index_kpa", 0.0, 20000.0)
    if ci is not None:
        out["measured_cone_index_kpa"] = round(ci)
    if not out:
        return None
    out["measured_calibrated"] = bool(m.get("calibrated"))
    src = str(m.get("source") or "Green Vision field kit")[:200]
    out["measured_source"] = src + ("" if out["measured_calibrated"] else " (uncalibrated)")
    return out


# India's extent, generously: Indira Point (6.75 N) to the Karakoram
# (37.1 N), Gujarat's west coast (68.1 E) to Arunachal (97.4 E). A rectangle,
# so it also takes in parts of the neighbouring countries.
_INDIA_BOX = (6.5, 68.0, 37.6, 97.5)      # min lat, min lon, max lat, max lon


# Regions India claims whose map labels (OpenStreetMap/Nominatim) name
# another country: Pakistan-administered Kashmir and Gilgit-Baltistan, Aksai
# Chin, and Arunachal Pradesh. An Indian app does not refuse them. The
# Pakistan-administered ones are recognised by Nominatim's ISO 3166-2 region
# code (PK-JK, PK-GB; Islamabad is PK-IS), since a box around them would also
# take in Islamabad and Sialkot, and region NAMES come in whatever language
# the lookup answered in (Urdu without an Accept-Language) - the name match
# below is only a fallback.
_CLAIM_PK_CODES = {"PK-JK", "PK-GB"}
_CLAIM_PK = re.compile(r"kashmir|gilgit|baltistan|کشمیر|گلگت|بلتستان|कश्मीर|गिलगित|बाल्टिस्तान", re.I)
_CLAIM_CN = ((34.6, 77.8, 36.1, 80.4),      # Aksai Chin
             (26.5, 91.5, 29.5, 97.5))      # Arunachal Pradesh


def _outside_india(lat: Any, lon: Any, country_code: Any = None,
                   region: Any = None, region_code: Any = None) -> dict[str, Any] | None:
    """The answer for a point the species catalogue does not cover, or None.

    The catalogue, its soil and rainfall rules and the city models are all
    Indian; a point in Antarctica (stress test, 2026-12-12) got a normal
    recommendation of Neem and Banyan after 13.8 s. A point without usable
    coordinates is left to the caller, as before.

    The rectangle alone also takes in Sri Lanka, Nepal, Bangladesh and parts
    of Pakistan, so when the studio sends the country code of its place
    lookup, anything but "in" is outside - except the claimed regions above.
    Without a code (offline, older studio) the rectangle decides."""
    try:
        la, lo = float(lat), float(lon)
    except (TypeError, ValueError):
        return None
    if not (math.isfinite(la) and math.isfinite(lo)):
        return None
    a, b, c, d = _INDIA_BOX
    if a <= la <= c and b <= lo <= d:
        cc = str(country_code or "").strip().lower()
        if not re.fullmatch(r"[a-z]{2}", cc) or cc == "in":
            return None
        if cc == "pk" and (str(region_code or "").upper() in _CLAIM_PK_CODES
                           or _CLAIM_PK.search(str(region or ""))):
            return None
        if cc == "cn" and any(y0 <= la <= y1 and x0 <= lo <= x1 for y0, x0, y1, x1 in _CLAIM_CN):
            return None
    return {"error": "outside the area Green Vision covers",
            "outside_coverage": True,
            "message": ("Planting advice and species are for India: the tree catalogue, "
                        "soil and rainfall rules and city models are all Indian. "
                        "This point (%.3f, %.3f) is outside that area." % (la, lo))}


def _num(v: Any, default: float) -> float:
    try:
        if v is None:
            return default
        return float(v)
    except (TypeError, ValueError):
        return default


def make_handler(registry: CityRegistry):
    class Handler(BaseHTTPRequestHandler):
        server_version = "GreenGridEngine/1.0"

        def _cors(self) -> None:
            self.send_header("Access-Control-Allow-Origin", "*")
            self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
            self.send_header("Access-Control-Allow-Headers", "Content-Type")

        def _json(self, obj: Any, code: int = 200,
                  headers: dict[str, str] | None = None) -> None:
            payload = json.dumps(_clean(obj)).encode("utf-8")
            self.send_response(code)
            self._cors()
            for k, v in (headers or {}).items():
                self.send_header(k, v)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(payload)))
            self.end_headers()
            self.wfile.write(payload)

        def do_OPTIONS(self) -> None:  # noqa: N802 (stdlib naming)
            self.send_response(204)
            self._cors()
            self.end_headers()

        # --- static files ---------------------------------------------------
        # The studio and the engine ship from ONE origin. That is not a
        # convenience: same-origin means the page calls /api/... with no CORS
        # negotiation and no hard-coded host, so the whole product survives
        # being moved behind a tunnel, a reverse proxy or a different port
        # without a rebuild.
        STATIC = {
            "/": ("index.html", "text/html; charset=utf-8"),
            "/index.html": ("index.html", "text/html; charset=utf-8"),
            # index.html loads this unconditionally. It lives in web/ and is
            # copied into dist/ by scripts/build_static.py, so without this
            # route a locally-served page 404s on it and logs a console error
            # that looks like a fault but is not.
            #
            # Serving it here is not merely cosmetic: it means that if this
            # engine dies mid-session, the page falls back to the in-page
            # planner instead of going dead, exactly as the static build does.
            "/gv-engine.js": ("web/gv-engine.js", "text/javascript; charset=utf-8"),
        }
        # Directories a page is allowed to read from, relative to the repo root.
        #
        # "dist" is here for one specific reason. index.html falls back to the
        # in-page planner (web/gv-engine.js) when /api/assistant errors, and
        # that planner loads its tables from engine/*.json — the STATIC BUILD's
        # layout. Under this server those files exist only in dist/engine/, so
        # the fallback loaded nothing and answered "the engine's ranking has not
        # loaded": the safety net was broken in precisely the situation it
        # exists for. /engine/* is mapped onto dist/engine/* below so the
        # fallback behaves the same way it does on the static deploy. If dist/
        # has not been built the request 404s and the planner says so, which is
        # the honest degradation.
        STATIC_DIRS = ("outputs", "data", "dist")
        # Answered inline so a browser's automatic request does not fill the
        # log with 404s that look like a real failure during a demo.
        NO_CONTENT = ("/favicon.ico", "/apple-touch-icon.png",
                      "/apple-touch-icon-precomposed.png")

        def _send_file(self, rel: str, ctype: str, within: str | None = None) -> bool:
            # The decision itself is safe_static_path, at module level, so it
            # can be tested without standing a server up.
            root = Path(__file__).resolve().parent.parent
            target = safe_static_path(root, rel, within)
            # Outputs may not live under the install any more. When the
            # install directory is read-only the engine writes them to the
            # user's data directory instead (see Config.resolve_out), and a
            # request for /outputs/... has to follow them there - otherwise
            # the server keeps serving whatever shipped in the installer and
            # a freshly computed ranking is written, ignored, and invisible.
            if within == "outputs":
                alt_root = user_data_dir()
                alt = safe_static_path(alt_root, rel, within)
                if alt is not None and alt.is_file():
                    target = alt
            if target is None or not target.is_file():
                return False
            body = target.read_bytes()
            self.send_response(200)
            self._cors()
            self.send_header("Content-Type", ctype)
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
            return True

        def _pick(self):
            """The engine that should answer THIS request.

            Order: an explicit ?city=, then the lat/lon if one was given, then
            the city the server booted with. Returns (engine, slug, error) so a
            route can report a bad city name instead of quietly serving the
            wrong one - answering Bengaluru's question with Ahmedabad's data
            would be worse than refusing."""
            qs = parse_qs(self.path.split("?", 1)[1] if "?" in self.path else "")
            want = (qs.get("city") or [None])[0]
            gave_point = bool(qs.get("lat") or qs.get("lon"))
            lat = lon = None
            try:
                if qs.get("lat") and qs.get("lon"):
                    lat, lon = float(qs["lat"][0]), float(qs["lon"][0])
                    if not (-90.0 <= lat <= 90.0 and -180.0 <= lon <= 180.0):
                        lat = lon = None
            except ValueError:
                lat = lon = None
            slug, err = resolve_slug(registry, want, lat, lon, gave_point)
            if err:
                return None, None, err
            return registry.engine(slug), slug, None

        def do_GET(self) -> None:  # noqa: N802
            path = self.path.split("?", 1)[0]

            if path in self.NO_CONTENT:
                self.send_response(204)
                self._cors()
                self.end_headers()
            elif path.startswith("/api/cities"):
                # What the browser needs to know before it can route anything:
                # which cities exist, where they are, which are ready.
                self._json({"cities": registry.summary(),
                            "default": registry.default_slug,
                            "loaded": registry.loaded})
            elif path.startswith("/api/ai/status"):
                # Which on-device AI jobs can run here. The studio shows the
                # voice, photo and writing buttons only for what is present.
                self._json(ai_tools.status())
            elif path.startswith("/api/ping"):
                # Never waits on a city being built - see _build_boot_city.
                # The page uses it to find this server (and so the local map
                # index) while /api/health is still waiting for the city.
                self._json({"ok": True, "engine": "greenvision",
                            "city_ready": bool(registry.default_slug and
                                               registry.default_slug in registry.loaded),
                            "osm_ready": osmlocal.peek() is not None})
            elif path.startswith("/api/health"):
                eng, slug, err = self._pick()
                if err:
                    self._json({"error": err}, 404)
                else:
                    h = eng.health()
                    h["city_slug"] = slug
                    h["cities"] = registry.summary()
                    self._json(h)
            elif path.startswith("/api/greenloss"):
                eng, slug, err = self._pick()
                if err:
                    self._json({"error": err}, 404)
                else:
                    self._json(eng.greenloss)
            elif path.startswith("/api/cells"):
                # Every ranked cell, numbers only - what the map needs to draw
                # the whole city rather than the top ten.
                qs = parse_qs(self.path.split("?", 1)[1] if "?" in self.path else "")
                try:
                    n = int((qs.get("n") or ["0"])[0])
                except ValueError:
                    n = 0
                eng, slug, err = self._pick()
                if err:
                    self._json({"error": err}, 404)
                else:
                    self._json({"cells": eng.top_cells(n or eng.n_zones()),
                                "total": eng.n_zones(), "city": slug})
            elif path.startswith("/api/languages"):
                self._json({"languages": i18n.available()})
            elif path.startswith("/api/zones"):
                eng, slug, err = self._pick()
                if err:
                    self._json({"error": err}, 404)
                else:
                    self._json(eng.zones_geojson)
            elif path in self.STATIC:
                rel, ctype = self.STATIC[path]
                if not self._send_file(rel, ctype):
                    self._json({"error": f"{rel} not found on disk"}, 404)
            elif path.lstrip("/").split("/", 1)[0] in self.STATIC_DIRS or (
                path.startswith("/engine/")
            ):
                rel = path.lstrip("/")
                # The static build serves these from its own root; this server
                # keeps them under dist/. Same bytes, same URL for the page.
                if rel.startswith("engine/"):
                    rel = "dist/" + rel
                # The directory that authorised this request is the directory
                # the answer has to come from.
                allowed_dir = rel.split("/", 1)[0]
                ctype = (
                    "application/geo+json" if rel.endswith(".geojson")
                    else "text/csv; charset=utf-8" if rel.endswith(".csv")
                    else "application/json" if rel.endswith(".json")
                    else "application/octet-stream"
                )
                if not self._send_file(rel, ctype, within=allowed_dir):
                    self._json({"error": "not found"}, 404)
            else:
                self._json({"error": "not found"}, 404)

        # Body cap: a browser has no reason to post more than this, and an
        # unbounded read on a public-ish port is how a stdlib server dies.
        MAX_BODY = 1 << 20  # 1 MiB

        def _body(self) -> dict[str, Any]:
            # Voice clips and photos are posted to /api/ai as raw samples and
            # pixels, which is larger than any JSON question.
            limit = self.MAX_BODY * 4 if self.path.startswith("/api/ai/") else self.MAX_BODY
            raw = _read_body(self, limit)
            if not raw:
                return {}
            obj = json.loads(raw or b"{}")
            return obj if isinstance(obj, dict) else {}

        def do_POST(self) -> None:  # noqa: N802
            path = self.path.split("?", 1)[0]

            # Overpass-compatible, answered from the local Geofabrik index.
            # The browser lists this FIRST in CFG.OVERPASS and the public
            # instance second, so anything this cannot answer — a query shape
            # outside the supported subset, or a point outside the indexed
            # extract — returns 501 and the client moves on to overpass-api.de.
            # Refusing is the whole point: a local index that guessed would be
            # worse than the rate limit it replaces.
            if path.startswith("/api/osm"):
                try:
                    try:
                        raw = _read_body(self, _OSM_MAX_BODY).decode("utf-8", "replace")
                    except _TooLarge as exc:
                        self._json({"error": str(exc)}, 413)
                        return
                    ql = raw
                    if raw.startswith("data="):
                        from urllib.parse import unquote_plus
                        ql = unquote_plus(raw[5:])
                    root = Path(__file__).resolve().parent.parent
                    _idx = osm_index_path(root / "data" / "osm")
                    # peek(), not get(): get() BLOCKS on the loader's lock
                    # until the index is built, which is up to a minute on a
                    # cold start. Holding a map click for that long is the
                    # bug this endpoint was written to avoid - see the
                    # comment on _LOAD_STARTED in osmlocal.
                    idx = osmlocal.peek()
                    if idx is None:
                        # Nobody loading? Start one. The boot warm-up normally
                        # has, but if it failed this is what stops the answer
                        # being "warming" forever.
                        osmlocal.start(_idx, focus=_CITY_FOCUS[0],
                                       radius_km=_CITY_FOCUS[1])
                        warming = _idx.is_file()
                        res = None
                    else:
                        warming = False
                        res = idx.query(ql)
                except Exception as exc:
                    log.warning("/api/osm failed: %s", exc)
                    warming = False
                    res = None
                if res is None and warming:
                    # 503, not 501. "I cannot answer this" and "ask me again
                    # in a moment" are different claims, and the client spends
                    # its budget differently on each: a 501 means go to public
                    # Overpass, a 503 means the fast, unthrottled answer is
                    # seconds away and worth waiting for.
                    eta = osmlocal.eta_s()
                    # The seconds go in the BODY as well as the header: this
                    # is read from a page on another origin, where a custom
                    # response header is invisible unless it is named in
                    # Access-Control-Expose-Headers. The body always arrives.
                    self._json({"error": "local index still loading",
                                "warming": True, "retry_after": eta},
                               503, {"Retry-After": str(eta)})
                elif res is None:
                    self._json({"error": "not answerable locally"}, 501)
                else:
                    self._json(res)
                return

            def _eng_for(b):
                """Engine for a POST body. The body carries lat/lon for every
                one of these calls, so a click routes itself to the right city
                without the page having to track which one it is looking at.

                /api/recommend and /api/species put the point at the top level.
                /api/assistant passes its CONTEXT here instead, and a context
                keeps the point one level down, under "aoi" - which this used
                to miss entirely. lat and lon came back None, pick() fell
                through to the default city, and the assistant answered a
                question about Bengaluru with Ahmedabad's 146 cells and
                Ahmedabad's species. Every figure real; every figure about
                somewhere else, which is the worst way to be wrong."""
                lat, lon = body_point(b)
                # A point that was offered but is not a point at all - lat=999,
                # lat="north" - is a question about nowhere, and answering it
                # with the boot city's numbers is the quiet kind of wrong. The
                # caught exception below turns this into a 400 with the reason.
                #
                # A VALID point outside every trained city is different, and is
                # deliberately allowed through: air, canopy and the OSM census
                # are read live and work anywhere, and the engine's own answers
                # already say when a point is outside the trained grid rather
                # than pretending otherwise. Refusing here would take the
                # assistant offline for most of India to fix a smaller problem.
                if point_offered(b) and lat is None:
                    raise ValueError("coordinates are not a usable lat, lon - "
                                     "expected -90..90 and -180..180")
                slug = registry.pick(b.get("city"), lat, lon)
                return registry.engine(slug) or registry.engine(registry.default_slug)

            routes = {
                "/api/recommend": lambda b: _eng_for(b).recommend_point(b),
                "/api/species": lambda b: _eng_for(b).match_species(
                    lat=b.get("lat"), lon=b.get("lon"), aqi=b.get("aqi"),
                    canopy_pct=b.get("canopy_pct"), rain_mm_yr=b.get("rain_mm_yr"),
                    goal=str(b.get("goal") or "park"), limit=int(b.get("limit") or 5),
                    lang=i18n.normalise(b.get("lang")), measured=b.get("measured"),
                    country_code=b.get("country_code"), region=b.get("region"),
                    region_code=b.get("region_code"),
                ),
                "/api/ai/write": ai_tools.write,
                "/api/ai/transcribe": ai_tools.transcribe,
                "/api/ai/see": ai_tools.see,
                "/api/ai/fetch": ai_tools.fetch,
                "/api/assistant": lambda b: _eng_for(
                    (b.get("context") or {}) if isinstance(b.get("context"), dict) else {}
                ).assistant.handle(
                    str(b.get("message") or ""), b.get("context"), b.get("lang"),
                    memory=b.get("memory"),
                ),
            }
            fn = next((f for pre, f in routes.items() if path.startswith(pre)), None)
            if fn is None:
                self._json({"error": "not found"}, 404)
                return
            try:
                self._json(fn(self._body()))
            except _TooLarge as exc:
                self._json({"error": str(exc)}, 413)
            except Exception as exc:  # keep the server alive on any bad request
                log.warning("%s failed: %s", path, exc)
                self._json({"error": str(exc)}, 400)

        def log_message(self, fmt: str, *args: Any) -> None:  # quieter logs
            log.info("%s - %s", self.address_string(), fmt % args)

    return Handler


def _exit_with_parent() -> None:
    """Exit when the desktop app that started us is gone.

    The app passes its PID in GV_PARENT_PID. When the app is force-closed it
    never stops the engine, and on Windows an orphaned python.exe keeps files
    in the install folder open, so the next installer cannot replace them
    ("Failed to uninstall old application files: 2"). Waiting on the parent's
    process handle costs nothing until it ends. Without the variable (engine
    started by hand, tests) this does nothing.
    """
    pid = os.environ.get("GV_PARENT_PID", "")
    if not pid.isdigit() or os.name != "nt":
        return
    import ctypes
    SYNCHRONIZE, INFINITE = 0x00100000, 0xFFFFFFFF
    k32 = ctypes.windll.kernel32
    h = k32.OpenProcess(SYNCHRONIZE, False, int(pid))
    if not h:
        return  # parent already gone or not ours to watch; nothing safe to do

    def watch() -> None:
        k32.WaitForSingleObject(h, INFINITE)
        logging.getLogger(__name__).info("desktop app %s has exited; engine stopping", pid)
        os._exit(0)

    threading.Thread(target=watch, name="parent-watch", daemon=True).start()


def main() -> None:
    ap = argparse.ArgumentParser(description="GreenGrid local engine server")
    ap.add_argument("--config", default="config/city.yaml")
    ap.add_argument("--host", default="127.0.0.1")
    ap.add_argument("--port", type=int, default=8000)
    args = ap.parse_args()
    logging.basicConfig(level=logging.INFO, format="%(levelname)s %(name)s: %(message)s")
    _exit_with_parent()

    root = Path(__file__).resolve().parent.parent
    registry = CityRegistry(root / "config", args.config, Engine)

    # Build the boot city up front so the first page load is not the one that
    # pays for it - but on a thread, AFTER the server is listening.
    #
    # This used to run before the socket opened, so for the ~20 s it takes
    # (panel, backtest, recommendation pass) the port refused connections
    # outright: the map index, which needs none of it, sat unreachable, and
    # every map read in the app's first twenty seconds went to the public
    # Overpass mirrors. Requests that DO need the city simply wait on the
    # registry's per-city lock, exactly as a second city always has, and
    # /api/ping answers at once so the page can tell "starting" from "absent".
    def _build_boot_city():
        try:
            if registry.default_slug:
                registry.engine(registry.default_slug)
        except Exception as exc:
            log.warning("boot city failed to build (%s); it will be retried "
                        "on the first request that needs it", exc)
        # Then every other ready city, one at a time. A city's engine was
        # built by the first request that needed it: 1.4-4.2 s for that
        # click, and up to 30 s while several loaded at once (stress test,
        # 2026-12-12) - forecasting each zone and ranking, from the city's
        # own data files, nothing that depends on the click. Built here it
        # is ready before anyone clicks: 8.3 s in all for the four other
        # ready cities on an i3 laptop, adding 6 MB. registry.engine() takes
        # the city's lock, so a request for a city being built waits for
        # that build rather than starting a second. GV_WARM_CITIES=0 turns
        # this off.
        if os.environ.get("GV_WARM_CITIES", "1") == "0":
            return
        t0 = _time.time()
        done = []
        for c in registry.summary():
            if not c["ready"] or c["loaded"]:
                continue
            try:
                registry.engine(c["slug"])
                done.append(c["slug"])
            except Exception as exc:
                log.warning("could not prepare %s in advance (%s); it will be "
                            "built on its first request", c["name"], exc)
            _time.sleep(0.2)        # leave the GIL to requests between cities
        if done:
            log.info("cities ready in advance: %s (%.1f s)", ", ".join(done), _time.time() - t0)

    # Every ready city's centre is a focus for the local OSM index, so map
    # features work in all of them rather than only the one the server booted
    # with. Points outside every disc still fall through to public Overpass.
    foci = []
    for c in registry.summary():
        if c["ready"]:
            lon0, lat0, lon1, lat1 = c["bbox"]
            foci.append(((lat0 + lat1) / 2.0, (lon0 + lon1) / 2.0))
    if foci:
        _CITY_FOCUS[0] = foci

    # Warm the OSM index on a BACKGROUND thread.
    #
    # The three-zone index is most of a gigabyte, and streaming it to pull out
    # the discs around five cities takes long enough that doing it lazily
    # would blow past the 25 s budget the studio gives its first map query -
    # the panel would time out, fall back to public Overpass, and look broken
    # for a reason that has nothing to do with the data.
    #
    # Loading it here instead means the server answers immediately, the map
    # and every engine route work at once, and the feature panels start
    # working the moment the index is ready. No REQUEST waits on it:
    # /api/osm peeks rather than calling get(), so a map click arriving
    # mid-load is told "warming, come back in N seconds" immediately. That
    # used to be a claim this comment made and the code did not honour -
    # get() blocks on the loader's lock, so the click stalled for the rest
    # of the load and then went to public Overpass with no budget left.
    def _warm_osm():
        try:
            idx = osm_index_path(root / "data" / "osm")
            if not idx.is_file():
                return
            t = _time.time()
            got = osmlocal.get(idx, focus=_CITY_FOCUS[0], radius_km=_CITY_FOCUS[1])
            # Opened by the boot listener before the cities were known: give
            # it their discs now, so coverage is exactly what it always was.
            if not got.focus and _CITY_FOCUS[0]:
                f = _CITY_FOCUS[0]
                got.focus = [tuple(x) for x in ([f] if isinstance(f, tuple) else f) if x]
                got.radius_m = float(_CITY_FOCUS[1]) * 1000.0
            if got.ready:
                log.info("local OSM index warm: %s features across %d cities in %.0fs",
                         f"{got.n:,}", len(got.focus), _time.time() - t)
        except Exception as exc:
            log.warning("OSM index warm-up failed (%s); map features will use "
                        "the public Overpass instance", exc)

    threading.Thread(target=_warm_osm, name="osm-warm", daemon=True).start()

    if _BOOT_HTTPD is not None:
        # Same socket the boot listener opened; from the next request on it is
        # answered by the full handler.
        httpd = _BOOT_HTTPD
        httpd.RequestHandlerClass = make_handler(registry)
    else:
        httpd = _Server((args.host, args.port), make_handler(registry))
    threading.Thread(target=_build_boot_city, name="boot-city", daemon=True).start()
    log.info("GreenGrid engine serving on http://%s:%d  (Ctrl+C to stop)", args.host, args.port)
    ready = [c["name"] for c in registry.summary() if c["ready"]]
    log.info("  cities: %s", ", ".join(ready) or "none")
    log.info("  GET  /api/cities  /api/health  /api/zones  /api/greenloss  /api/cells")
    log.info("       add ?city=<slug> or ?lat=&lon= to any of them")
    log.info("  POST /api/recommend  /api/species  /api/assistant  (routed by lat/lon)")
    try:
        if _BOOT_THREAD is not None:
            while _BOOT_THREAD.is_alive():     # already serving; just stay up
                _BOOT_THREAD.join(1.0)
        else:
            httpd.serve_forever()
    except KeyboardInterrupt:
        log.info("shutting down")
        httpd.server_close()


if __name__ == "__main__":
    main()
