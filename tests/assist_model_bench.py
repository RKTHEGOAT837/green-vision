"""Which local model should write the assistant's free answers?

Runs the assistant's own grounded-answer prompt (llm_assistant._ANSWER_SYSTEM,
FACTS + question) through every runtime available on this machine and
measures, per answer: time to the full answer, whether every number in it
is in the FACTS (the engine's own numbers_are_grounded check, the condition
under which an answer is shown at all), whether it is in the language asked
for, and whether it contains the expected key fact.

    desktop/engine/python/python.exe tests/assist_model_bench.py [--out results.json]

Runtimes tried (each skipped when not present):
  openvino:<dir>   OpenVINO GenAI LLMPipeline on GPU then CPU (what ships);
  ollama:<model>   any model Ollama already has (llama.cpp / GGUF).
Nothing is downloaded.
"""
from __future__ import annotations

import json
import os
import re
import sys
import time
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))
from greenplan.reasoning import llm_assistant as L  # noqa: E402

FACTS_PLACE = "\n".join([
    "place: Naranpura, Ahmedabad", "CPCB National AQI: 142", "CPCB band: Moderate",
    "pollutant driving the AQI: PM2.5", "PM2.5: 58.3 ug/m3", "temperature now: 31.2 C",
    "tree canopy over the area: 9.4%", "annual rainfall: 782 mm/yr", "days over 40C: 31 per year",
    "buildings mapped in the area: 4462", "trees mapped: 1318", "parks and gardens mapped: 23",
])
FACTS_KIT = "\n".join([
    "Measured by field kit Sapling Tag A 04F5 (capacitive probe, calibrated, 19:41): soil wetness, probe 1 11.5 %",
    "Measured by field kit Sapling Tag A 04F5 (capacitive probe, calibrated, 19:41): soil wetness, probe 2 18 %",
    "Measured by field kit Field Node E4F6 (GP2Y1010 optical dust sensor, not calibrated, 19:42): dust (estimate) 72.4 ug/m3",
    "Field kit alert: Sapling Tag B E4F7 battery 3.35 V (alert line 3.4)",
    "Field kit alert: Field Node E4F6 dust (estimate) 72.4 ug/m3 (alert line 60)",
])
CASES = [
    ("en", FACTS_PLACE, "Why does Naranpura need more trees?", r"9\.4"),
    ("en", FACTS_PLACE, "Is the air bad enough to plant a dust barrier?", r"142|Moderate|58\.3"),
    ("en", FACTS_PLACE, "How tall is the tallest building here?", None),       # not in FACTS: must not invent
    ("en", FACTS_KIT, "Should I water my saplings today, and why?", r"11\.5|18"),
    ("en", FACTS_KIT, "Is the dust at my field node a problem?", r"72\.4|60"),
    ("hi", FACTS_PLACE, "यहाँ पेड़ क्यों लगाने चाहिए?", r"9\.4|1318"),
    ("gu", FACTS_PLACE, "અહીં હવા કેવી છે?", r"142|58\.3"),
    ("mr", FACTS_KIT, "माझ्या रोपांना पाणी हवे आहे का?", r"11\.5|18"),
    ("bn", FACTS_PLACE, "এখানে কত গাছ আছে?", r"1318"),
]
SCRIPT = {"hi": r"[\u0900-\u097F]", "mr": r"[\u0900-\u097F]", "gu": r"[\u0A80-\u0AFF]", "bn": r"[\u0980-\u09FF]", "en": r"[A-Za-z]"}


def prompt_for(lang, facts):
    return L._ANSWER_SYSTEM.format(language=L._LANGS.get(lang, "English"), facts=facts)


def run_openvino(model_dir: Path, device: str):
    import openvino_genai as genai
    t0 = time.time()
    pipe = genai.LLMPipeline(str(model_dir), device, CACHE_DIR=str(Path(os.environ.get("TEMP", ".")) / "greenvision-ovcache"))
    load = time.time() - t0
    cfg = genai.GenerationConfig()
    cfg.max_new_tokens = L.ANSWER_TOKENS
    cfg.do_sample = False
    cfg.repetition_penalty = 1.12

    def gen(system, user):
        return str(pipe.generate(L._CHATML.format(system=system, user=user), cfg))
    return gen, load


def run_ollama(model: str):
    def gen(system, user):
        body = json.dumps({"model": model, "stream": False, "keep_alive": "10m",
                           "options": {"temperature": 0, "num_predict": L.ANSWER_TOKENS, "repeat_penalty": 1.12},
                           "messages": [{"role": "system", "content": system}, {"role": "user", "content": user}]}).encode()
        r = urllib.request.urlopen(urllib.request.Request("http://127.0.0.1:11434/api/chat", body,
                                                          {"Content-Type": "application/json"}), timeout=300)
        return json.loads(r.read())["message"]["content"]
    t0 = time.time()
    gen("Reply OK.", "OK?")        # load the model once, outside the timings
    return gen, time.time() - t0


def score(lang, facts, q, key, out):
    clean = L._dedupe(L._clean(out or ""))
    grounded = L.numbers_are_grounded(clean, facts, q)
    in_lang = bool(re.search(SCRIPT[lang], clean)) and (lang == "en" or len(re.findall(SCRIPT[lang], clean)) > len(re.findall(r"[A-Za-z]", clean)) * 0.5)
    hit = True if key is None else bool(re.search(key, clean))
    if key is None:   # the honest answer is "I do not have that"
        hit = not re.search(r"\d+\s*(storeys|stories|floors|m\b|metres|meters)", clean)
    return clean, grounded, in_lang, hit


def main():
    out_path = sys.argv[sys.argv.index("--out") + 1] if "--out" in sys.argv else None
    runtimes = []
    ov = Path(os.environ.get("GV_LLM_DIR") or ROOT / "desktop/engine/models/openvino/qwen2.5-1.5b-instruct-int4-ov")
    if not (ov / "openvino_model.xml").is_file():
        ov = Path(r"C:\Program Files\GreenVision\resources\engine\models\openvino\qwen2.5-1.5b-instruct-int4-ov")
    if (ov / "openvino_model.xml").is_file():
        for dev in [d for d in (os.environ.get("BENCH_OV_DEVICES") or "GPU").split(",") if d]:
            runtimes.append(("openvino " + ov.name + " on " + dev, lambda dev=dev: run_openvino(ov, dev)))
    try:
        tags = json.loads(urllib.request.urlopen("http://127.0.0.1:11434/api/tags", timeout=3).read())
        for m in tags.get("models", []):
            runtimes.append(("ollama " + m["name"], lambda n=m["name"]: run_ollama(n)))
    except Exception as exc:
        print("ollama not reachable:", exc)

    report = []
    for name, make in runtimes:
        try:
            gen, load = make()
        except Exception as exc:
            print(name, "would not load:", exc)
            continue
        rows = []
        for lang, facts, q, key in CASES:
            t0 = time.time()
            try:
                out = gen(prompt_for(lang, facts), q)
            except Exception as exc:
                out = ""
                print("  failed:", exc)
            dt = time.time() - t0
            clean, g, il, hit = score(lang, facts, q, key, out)
            rows.append({"lang": lang, "q": q, "s": round(dt, 2), "grounded": g, "in_language": il, "key_fact": hit, "answer": clean})
            print(f"{name:55s} {lang} {dt:6.2f}s grounded={g!s:5} lang={il!s:5} key={hit!s:5} | {clean[:110]}")
        n = len(rows)
        summ = {"runtime": name, "load_s": round(load, 1),
                "median_s": sorted(r["s"] for r in rows)[n // 2],
                "grounded": sum(r["grounded"] for r in rows) / n,
                "in_language": sum(r["in_language"] for r in rows) / n,
                "key_fact": sum(r["key_fact"] for r in rows) / n,
                "usable": sum(r["grounded"] and r["in_language"] and r["key_fact"] for r in rows) / n}
        print("SUMMARY", json.dumps(summ))
        report.append({"summary": summ, "rows": rows})
        del gen
    if out_path:
        Path(out_path).write_text(json.dumps(report, ensure_ascii=False, indent=1), encoding="utf-8")


if __name__ == "__main__":
    main()
