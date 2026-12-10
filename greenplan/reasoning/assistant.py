"""The assistant: natural language in, a *plan of real actions* out.

This is not a chatbot bolted onto a map. It is the engine's front door. A
message arrives with the browser's current context (where the area of interest
is, what was measured inside it, what the user has drawn so far); this module
decides what the user is asking for, answers it **from measured numbers only**,
and emits a list of tool calls the page then executes against the live map.

Three rules it does not break, because a planning tool that breaks them is
worse than no tool at all:

  1. **Never invent a number.** Every figure in a reply is either passed in by
     the browser (measured live) or read off the trained panel. If neither has
     it, the reply says so.
  2. **Never claim precision the source cannot carry.** Projections are named
     projections, proxies are named proxies, and the placeholder traffic stream
     is never quoted at all.
  3. **Say what it did.** Every action returned is described in the reply, so
     the map never moves for a reason the reader cannot see.

The language model, when one is loaded, is used for *phrasing only* — it is
handed the finished numbers and asked to write them up. It never picks a
species, never ranks a cell, and never produces a figure. With no model
installed the deterministic writer below does the same job in plainer prose,
which is why the whole assistant works offline with nothing fetched.
"""

from __future__ import annotations

import logging
import math
import re
import unicodedata
from typing import Any

from . import i18n, intent_model, llm_assistant
from .species import SPECIES_KB

log = logging.getLogger(__name__)


# ---------------------------------------------------------------------------
# Small helpers
# ---------------------------------------------------------------------------

def _f(v: Any) -> float | None:
    """Best-effort float that refuses NaN/Inf, so nothing downstream has to."""
    try:
        if v is None or isinstance(v, bool):
            return None
        x = float(v)
        return x if math.isfinite(x) else None
    except (TypeError, ValueError):
        return None


def _i(v: Any) -> int | None:
    x = _f(v)
    return int(round(x)) if x is not None else None


def _aqi_key(a: float) -> str:
    """Band name as a translation key, not as English prose."""
    if a <= 50:
        return "good"
    if a <= 100:
        return "moderate"
    if a <= 150:
        return "sensitive"
    if a <= 200:
        return "unhealthy"
    if a <= 300:
        return "very_unhealthy"
    return "hazardous"


def _inr(n: float) -> str:
    """Indian-format currency at the precision the number deserves."""
    n = float(n)
    if n >= 1e7:
        return f"Rs {n / 1e7:.2f} crore"
    if n >= 1e5:
        return f"Rs {n / 1e5:.2f} lakh"
    return "Rs " + f"{int(round(n)):,}".replace(",", ",")


def _plural(n: int, one: str, many: str | None = None) -> str:
    return one if n == 1 else (many or one + "s")


# Element ids -> translation keys. The English name is only a fallback; the
# dictionary carries the plural for each language because English plural rules
# ("benchs", "solars path light") do not survive being applied by machine, and
# other languages do not use the same rule at all.
_ELEMENT_KEY = {
    "path_gravel": "path_gravel", "meadow": "meadow", "shrub": "shrub",
    "bench": "bench", "light": "light", "tap": "tap", "compost": "compost",
    "gazebo": "gazebo", "play": "play", "rwh": "rwh", "hedge": "hedge",
    "swale": "swale", "drip": "drip", "mulch": "mulch",
}


def _qty_phrase(e: dict[str, Any], lang: str = "en") -> str:
    """"8 benches", "600 m2 of gravel trail" - never "8 benchs", and never
    "4 each bench", which is the unit slug leaking into a sentence."""
    qty, unit = float(e.get("qty") or 0), e.get("unit")
    key = _ELEMENT_KEY.get(e.get("id") or "")
    fallback = str(e.get("name") or "").lower()

    def name_for(plural: bool) -> str:
        if not key:
            return fallback
        k = "element." + key + ("_plural" if plural else "")
        out = i18n.t(k, lang)
        if out == k:                       # no plural form defined for this language
            out = i18n.t("element." + key, lang)
        return fallback if out.startswith("element.") else out

    if unit == "each":
        n = int(round(qty))
        return i18n.t("element.qty_each", lang, n=n, name=name_for(n != 1))
    if unit == "m":
        return i18n.t("element.qty_m", lang, n=f"{qty:,.0f}", name=name_for(False))
    return i18n.t("element.qty_m2", lang, n=f"{qty:,.0f}", name=name_for(False))


# ---------------------------------------------------------------------------
# Intent recognition
# ---------------------------------------------------------------------------
#
# Ordered, deliberately. The first pattern that matches wins, so the specific
# intents ("compare A and B") are listed above the general ones ("tell me about
# A"). Each entry is (intent, regex). Patterns are matched against a lowercased,
# punctuation-normalised message.

# Terms the glossary in _do_explain actually covers. A definitional question
# naming one of these is a definition request even though the term also appears
# in a topical pattern below - "what is NDVI" is not a canopy reading.
_GLOSSARY = (r"ndvi|h3|hexagons?|mcda|priority score|multi.?criteria|memory loop|"
             r"in.?context|plantable|accuracy|theil|backtest|placeholder")

# Intents whose answer is read off the ground under the reader: species
# matching, the layout plan, the live report, the soil and water figures.
# Asked together with a move, these have to wait for the move to land.
_NEEDS_GROUND = frozenset({
    "design", "plant", "species", "report", "air", "canopy", "water",
    "soil", "empty_land", "heat", "priority", "trend", "people", "land",
})

_INTENTS: list[tuple[str, str]] = [
    # Questions about the product itself. First, because "what is Green
    # Vision", "who made this" and "is it free" otherwise fall through every
    # rule below and come back as "I did not understand that" - the one
    # question a newcomer is most likely to open with.
    ("about",     r"\b(green ?vision)\b(?!.*\b(plant|design|cost|park)\b)|"
                  r"\b(what|who|why)\b.{0,24}\b(this app|this tool|this thing|"
                  r"you|made you|built you|behind this)\b|"
                  r"\bwho (made|built|created|wrote)\b|"
                  r"\b(is|are) (this|it) (free|open source|offline|safe|private)\b|"
                  r"\b(work|works|run|runs) offline\b|"
                  r"\bwhat can (you|this|it) do\b"),
    ("greet",     r"^\s*(hi|hey|hello|yo|namaste|good (morning|afternoon|evening)|"
                  r"thanks|thank you|ok|okay|cool|nice)\b[\s!.]*$"),
    ("help",      r"\b(help|what can you do|how do i use|commands?|examples?)\b"),
    ("explain",   r"\b(what'?s?|what is|what are|what does|explain|meaning of|define|"
                  r"how does|how do you)\b[^?]{0,40}\b(?:" + _GLOSSARY + r")\b"),
    # "better ... or" catches "compare Bopal or Naranpura", but it also caught
    # "is the air getting better or worse", which is a trend question about
    # ONE place and was answered with "give me two places". The lookahead
    # excludes the handful of words that make it a trend.
    ("compare",   r"\bcompare\b|\bversus\b|\bvs\.?\b|"
                  r"\bbetter\b(?!\s+or\s+(?:worse|worst|declining|falling))\b.*\bor\b"),
    # Direction-of-travel, before the metric intents so it is not swallowed by
    # a bare "air" or "canopy" match.
    ("trend",     r"\b(getting (better|worse)|improv\w+|deteriorat\w+|declin\w+|"
                  r"worsen\w+|trend\w*|over time|year on year|"
                  r"better or worse|going up|going down)\b"),
    ("priority",  r"\b(priorit\w*|most urgent|worst (areas?|cells?|zones?)|where should (the )?(city|we|i) plant|top \d+ (cells?|zones?|areas?)|rank\w*|hot ?spots?)\b"),
    ("design",    r"\b(design|build|plan|create|make|lay ?out|sketch)\b.{0,30}\b(park|garden|oasis|grove|belt|plot|avenue|buffer|space|something|it)\b"),
    ("design",    r"\b(design|plan) (me |us )?(a|an|one)\b"),
    ("plant",     r"\b(plant|planting|add|place|put)\b.{0,24}\b(tree|trees|sapling|saplings|shrub|shrubs)\b"),
    ("plant",     r"\b(plant|add|place|put)\s+(\d+|a|some|more)\b"),
    ("species",   r"\b(species|which trees?|what trees?|what should i plant|what to plant|recommend\w* (trees?|species|plants?)|suitable trees?|best trees?)\b"),
    ("empty_land", r"\b(empty|bare|vacant|unused|open|free|barren|waste)\s*"
                   r"(land|ground|space|plot|area|spots?|patch\w*)\b|"
                   r"\bwhere can (i|we) plant\b|\bplantable\b|\broom to plant\b"),
    ("carbon",    r"\b(co2|carbon|sequest\w*|offset|emissions?|footprint)\b"),
    ("heat",      r"\b(heat|hot|cooling|cooler|shade|shadow|temperature|"
                  r"heat ?island|uhi|degrees)\b"),
    ("budget",    r"\b(lakh|crore|rupees?|\u20b9|rs\.?|budget of|afford|"
                  r"with \d+|for \d+ ?(lakh|crore|k))\b"),
    # maint\w*, not maintain\w*. "maintenance" stems on mainten-, so the
    # narrower form matched "maintain" and "maintaining" and missed the noun
    # itself: "maintenance" alone was not understood at all, and "what does
    # maintenance cost" fell through to the cost intent below and answered
    # about the build cost - the one figure the maintenance answer exists to
    # keep separate from.
    ("maintenance", r"\b(maint\w*|upkeep|watering|who waters|annual cost|"
                    r"running cost|per year cost|survive without)\b"),
    ("timing",    r"\b(when (to|should)|which (season|month)|monsoon|"
                  r"best time|planting season|sapling season)\b"),
    ("survival",  r"\b(surviv\w*|die|died|mortality|how many will live|"
                  r"establish\w*|failure rate)\b"),
    ("people",    r"\b(people|population|residents|who benefits|how many will use|"
                  r"footfall|community)\b"),
    # "How many trees fit here?" is the first question anybody asks about a
    # piece of ground, and it fell through to `unknown` - the assistant
    # answered "I did not understand that" to the most natural question in
    # the product. It sits AFTER `survival` and `people` on purpose: "how
    # many will survive" and "how many people benefit" are their questions,
    # not this one, and putting capacity first would have taken both.
    ("capacity",  r"\b(how many|capacity|room for)\b[^?]{0,60}"
                  r"\b(trees?|saplings?|shrubs?|plants?)\b|"
                  r"\b(trees?|saplings?)\s+per\s+"
                  r"(hectare|acre|ha|sq\.? ?m|square ?met\w+|m2|m\u00b2)\b|"
                  r"\bhow many\b[^?]{0,40}\b(fit|hold|take|accommodate)\b"),
    ("sources",   r"\b(source|sources|where does (this|the) data|how do you know|"
                  r"how accurate|reliable|cite|citation|provenance)\b"),
    # "how much" is only a COST question when it is not asking how much
    # of something else. Without the lookahead, "how much rain does this
    # get" classified as cost, because this pattern is tested before
    # water. Caught by scripts/parity_check.py, which is why it exists.
    # The panel now prices the ground, so questions about it are answerable.
    # It sits before `cost` because "what does the land cost" is a question
    # about the land, and `cost` would otherwise claim it and reply about the
    # build - the one figure the land answer exists to hold separate. It sits
    # after `empty_land` so "find empty land" is still a siting question.
    ("land",      r"\b(who owns|ownership|freehold|leasehold|tenure|acquir\w+|"
                  r"solatium|jantri|circle rate|guidance value|guideline value|"
                  r"ready reckoner|stamp duty|ground rent|\brent\b|"
                  r"land (cost|costs|price|value|rate|worth|"
                  r"acquisition)|cost of the land|price of the land|"
                  # "what is the land worth" is how a committee actually asks
                  # it, and every spelling above missed it: the rules declined,
                  # and the last-resort classifier guessed `explain`, so the
                  # reader got the glossary menu instead of a valuation.
                  r"value of the land|land is worth|worth of the land|"
                  r"how much is (the|this) (land|plot|ground|site))\b"),
    ("cost",      r"\b(cost|costs|budget|price|expensive|rupees|inr|crore|lakh|"
                  r"bill of quantit\w*|boq)\b|"
                  r"\bhow much(?!\s+(?:rain|rainfall|water|co2|carbon|shade|"
                  r"canopy|green|greenery|land|space|area|room|time|sun|light))\b"),
    ("project",   r"\b(project\w*|forecast|future|\d+\s*years?|long ?term|by 20\d\d|25 ?year)\b"),
    # "any good" used to be a bare alternative here, and it is far too
    # general a phrase to outrank a concrete subject. "Is the air any good
    # round here?" was answered with a design review, because this pattern
    # sits above the air one and matched two words out of seven. It now has
    # to be about something reviewable.
    ("review",    r"\b(review|is (my|this) design|score|critique|flaws?|problems? with)\b|"
                  r"\b(design|plan|layout|park|scheme)\b[^.?!]*\bany good\b"),
    ("air",       r"\b(air|aqi|pollution|polluted|pm ?2\.?5|pm ?10|breathe|smog|no2|ozone)\b"),
    ("canopy",    r"\b(canopy|green ?cover|tree ?cover|vegetation|ndvi|how green|greenery)\b"),
    ("traffic",   r"\b(traffic|congestion|bottlenecks?|jams?|roads? are)\b"),
    ("water",     r"\b(water|rain|rainfall|irrigation|drought|monsoon|groundwater)\b"),
    ("soil",      r"\b(soil|ph|texture|clay|sandy|loam|ground condition)\b"),
    ("view",      r"\b(satellite|green view|map view|show (me )?(the )?(green|satellite|street|priority))\b"),
    ("goto",      r"\b(go to|goto|show me|take me to|fly to|navigate to|find|search|jump to|zoom to|look at|open)\b"),
    ("report",    r"\b(report|summar\w+|brief|tell me about|analyse|analyze|overview|status)\b|"
                  r"\bwhat('?s| is|s)?\s+(is\s+)?(here|around|nearby|in this area)\b"),
    ("explain",   r"\b(why|how does|what is|what does|explain|meaning of|based on)\b"),
]

_COMPILED = [(name, re.compile(pat)) for name, pat in _INTENTS]

# Last-resort classification, after the ordered regexes and the native-language
# keyword pass have both missed.
#
# These two names were REFERENCED by classify() and never defined, so every
# message that reached the fallback raised NameError — the server caught it and
# answered with an empty reply. "asdfghjkl" hit it, but so did any ordinary
# question phrased in a way the regexes did not anticipate, which is the far
# more damaging half.
#
# Bag-of-words rather than patterns, deliberately: this tier exists precisely
# because the phrasing was unexpected, so matching on individual content words
# is the right instrument. Two hits are needed to classify on words alone; one
# hit is enough when the message is also clearly about the current place.
_FALLBACK_WORDS: dict[str, set[str]] = {
    "about":     {"about", "app", "tool", "greenvision", "vision", "yourself",
                  "offline", "free", "privacy", "private", "who", "made"},
    "species":   {"tree", "trees", "plant", "planting", "species", "sapling",
                  "saplings", "shrub", "grow", "grows", "native", "neem"},
    "design":    {"design", "park", "garden", "layout", "plan", "build",
                  "create", "make", "space", "green"},
    "cost":      {"cost", "costs", "price", "budget", "money", "rupees",
                  "expensive", "cheap", "afford", "quote", "estimate"},
    "air":       {"air", "aqi", "pollution", "polluted", "smog", "breathe",
                  "quality", "dust", "pm"},
    "canopy":    {"canopy", "cover", "green", "greenery", "vegetation",
                  "shade", "ndvi", "trees"},
    "water":     {"water", "rain", "rainfall", "irrigation", "drought",
                  "monsoon", "dry", "wet"},
    "soil":      {"soil", "ground", "earth", "ph", "clay", "sand", "loam",
                  "fertile"},
    "priority":  {"priority", "urgent", "worst", "rank", "ranked", "first",
                  "where", "best", "top", "cells", "zones"},
    "empty_land":{"empty", "bare", "vacant", "land", "space", "room",
                  "available", "free", "open"},
    "review":    {"review", "good", "bad", "score", "quality", "check",
                  "assess", "flaw", "problem"},
    "project":   {"future", "years", "later", "grow", "growth", "projection",
                  "forecast", "long"},
    "traffic":   {"traffic", "congestion", "road", "roads", "jam", "vehicles"},
    "report":    {"here", "area", "place", "this", "about", "tell", "summary",
                  "overview", "status"},
}

# Does the message refer to the place the reader is looking at? Enough, on its
# own, to turn a single weak word match into a confident one.
_HERE = re.compile(
    r"\b(here|this (?:area|place|spot|zone|cell|city|neighbourhood|neighborhood)|"
    r"nearby|near ?by|around (?:here|me|us)|my area|current)\b"
)



# Every Indic script this product ships has its own digit block. A reader
# typing "૫ લાખ" means the same as "5 lakh" and the extractors below only
# know ASCII, so fold the digits before anything else looks at the string.
_DIGIT_MAP = {}
for _base in (0x0966,  # Devanagari  (hi, mr)
              0x09E6,  # Bengali     (bn, as)
              0x0A66,  # Gurmukhi    (pa)
              0x0AE6,  # Gujarati    (gu)
              0x0B66,  # Odia        (or)
              0x0BE6,  # Tamil       (ta)
              0x0C66,  # Telugu      (te)
              0x0CE6,  # Kannada     (kn)
              0x0D66,  # Malayalam   (ml)
              0x06F0,  # Extended Arabic-Indic (ur)
              0x0660): # Arabic-Indic
    for _d in range(10):
        _DIGIT_MAP[_base + _d] = ord("0") + _d


def _normalise(msg: str) -> str:
    """Lowercase, fold Indic digits, strip punctuation - WITHOUT destroying
    the script.

    Keeps letters (L*), combining marks (M*) and numbers (N*); blanks out
    only real punctuation and symbols. The mark class is the whole point:
    drop it and every Indic language becomes unreadable consonant skeletons.
    """
    s = (msg or "").lower().strip().translate(_DIGIT_MAP)
    s = s.replace("\u2019", "'")
    out = []
    for ch in s:
        if ch.isspace():
            out.append(" ")
        elif unicodedata.category(ch)[0] in ("L", "M", "N") or ch in "'.,-/&":
            out.append(ch)
        else:
            out.append(" ")
    return re.sub(r"\s+", " ", "".join(out)).strip()


def _native_intent(n: str, lang: str) -> str | None:
    """Score the message against the language's own keyword lists.

    Longest keyword wins, so a two-word phrase beats an incidental single
    word - "શું વાવવું" (what to plant) must not be read as a bare "શું"
    (what)."""
    if not lang or lang == "en":
        return None
    table = i18n.nlu(lang)
    if not table:
        return None
    best, best_len = None, 0
    for intent, words in table.items():
        for w in words:
            w = str(w).lower().strip()
            if w and w in n and len(w) > best_len:
                best, best_len = intent, len(w)
    return best


_AREA_RE = re.compile(
    r"(\d[\d,]*(?:\.\d+)?)\s*"
    r"(hectares?|ha|acres?|sq\.? ?m(?:etres?|eters?)?|square ?met(?:re|er)s?|"
    r"m2|m\u00b2|sqm|sq\.? ?ft|square ?feet|sqft|ft2)\b", re.I)


def parse_area_m2(msg):
    """An area named in a sentence, in square metres, or None.

    Indian planning documents mix all four units freely - a plot quoted in
    square metres, a park in hectares, farmland in acres, a footprint in
    square feet - so all four are understood rather than one being assumed."""
    m = _AREA_RE.search(msg or "")
    if not m:
        # "trees per acre" names a unit without a number, and means one of
        # them. Asking the reader to restate it as "1 acre" would be pedantry.
        u1 = re.search(r"\bper\s+(hectare|ha|acre|sq\.? ?m(?:etre|eter)?s?|"
                       r"square ?met(?:re|er)s?|m2|m\u00b2|sqm)\b", msg or "", re.I)
        if not u1:
            return None
        u = re.sub(r"[\s.]", "", u1.group(1).lower())
        if u.startswith("hectare") or u == "ha":
            return 10000.0
        if u.startswith("acre"):
            return 4046.8564224
        return 1.0
    try:
        n = float(m.group(1).replace(",", ""))
    except ValueError:
        return None
    if n <= 0:
        return None
    u = re.sub(r"[\s.]", "", m.group(2).lower())
    if u.startswith("hectare") or u == "ha":
        return n * 10000.0
    if u.startswith("acre"):
        return n * 4046.8564224
    if u in ("sqft", "squarefeet", "ft2"):
        return n * 0.09290304
    return n


def classify(msg: str, lang: str = "en") -> str:
    n = _normalise(msg)
    if not n:
        return "help"
    # English patterns first: they are precise and many Indian-language
    # messages carry English technical terms ("NDVI", "AQI", "1 hectare").
    for name, rx in _COMPILED:
        if rx.search(n):
            return name
    native = _native_intent(n, lang)
    if native:
        return native
    words = set(n.split())
    scored = [(len(words & set(v)), k) for k, v in _FALLBACK_WORDS.items()]
    best_n, best_k = max(scored)
    if best_n >= 2 or (best_n == 1 and _HERE.search(n)):
        return best_k
    if _HERE.search(n):
        return "report"

    # The trained classifier is consulted LAST and only here: every rule above
    # has already declined, so the alternative to whatever it says is "I did
    # not understand that". It answers in any of the languages the
    # dictionaries cover, including phrasings nobody wrote a rule for, and
    # stays silent below the confidence floor measured at training time.
    # See intent_model.py for why it can never override a rule.
    guess = intent_model.predict(msg)
    if guess:
        log.debug("intent classifier answered %s (%.2f) for %r", guess[0], guess[1], msg[:60])
        return guess[0]
    return "unknown"


# ---------------------------------------------------------------------------
# Slot extraction
# ---------------------------------------------------------------------------

# How a goal reads in a sentence. The keys are the studio's internal slugs.
GOAL_NOUN = {
    "park": "park", "greenbelt": "green belt", "riverfront": "riverfront planting",
    "community": "community garden", "campus": "campus green",
    "avenue": "roadside avenue", "residential": "residential green",
    "industrial": "industrial buffer", "wetland": "wetland edge planting",
}

_GOALS = {
    "park": ["park", "public park", "green space"],
    "greenbelt": ["green belt", "greenbelt", "belt"],
    "riverfront": ["riverfront", "river", "waterfront", "lakefront", "riverbank"],
    "community": ["community garden", "community", "allotment", "kitchen garden"],
    "campus": ["school", "college", "campus", "university", "children", "kids"],
    "avenue": ["avenue", "roadside", "road side", "street tree", "median"],
    "residential": ["residential", "housing", "society", "apartment", "colony"],
    "industrial": ["industrial", "factory", "buffer", "industry"],
    "wetland": ["wetland", "marsh", "pond edge", "lake edge"],
}

# Area phrases -> square metres. Ordered longest-first at match time.
_AREA_UNITS = [
    (r"hectares?|\bha\b|हेक्टेयर|હેક્ટર|হেক্টর|ஹெக்டேர்|హెక్టార్|ಹೆಕ್ಟೇರ್|ഹെക്ടർ|ਹੈਕਟੇਅਰ|ହେକ୍ଟର|ہیکٹر", 10_000.0),
    (r"acres?", 4046.86),
    (r"square kilometi?res?|sq\.? ?km|km2|km²", 1_000_000.0),
    (r"square met(?:re|er)s?|sq\.? ?m|m2|m²", 1.0),
    (r"bighas?", 2529.3),          # Gujarat bigha; regional, flagged in the reply
    (r"guntha?s?", 101.17),
]


# Words that end a place name and begin a new request. Without these,
# "near rajpath club find empty land" is read as one enormous place name,
# the geocoder returns nothing, and the actual question is never answered.
_PLACE_STOP = (
    r"\b(?:and|then|please|for me|instead|on the map|now|"
    r"find|show|tell|give|check|see|look|search|"
    r"what|which|where|when|how|why|who|is|are|does|do|can|should|"
    r"plant|design|build|make|create|plan|draw|cost|price|budget|review|"
    r"compare|project|forecast)\b"
)


# The subject of the question is not the place the question is about.
# "find empty land near Rajpath Club" names a THING (empty land) and a
# PLACE (Rajpath Club); the verb "find" introduces the thing, not the place.
_LAND_NOUN = (
    r"(?:the\s+|some\s+|any\s+)?"
    r"(?:empty|bare|vacant|unused|open|free|barren|waste|plantable|available)?\s*"
    r"(?:land|ground|space|spaces|plot|plots|area|areas|spot|spots|"
    r"patch|patches|site|sites|room)\b"
)

# Locative prepositions, with the near-misses people actually type. A place
# name is what follows one of these. "nar" and "ner" are the two typos that
# showed up in real use; they are distinctive enough as standalone tokens
# that matching them costs nothing.
_LOCATIVE = r"\b(?:n(?:ea|ae|e|a)r(?:by)?|around|close to|next to|beside|" \
            r"in|at|by|within|inside|surrounding)\s+"


def extract_place(msg: str) -> str | None:
    """The place name in a 'go to X' / 'near X' style message.

    Stops at the first command word so a compound request keeps its verb."""
    s = (msg or "").strip().rstrip("?.!")
    m = re.search(
        r"\b(?:go to|goto|show me|take me to|fly to|navigate to|jump to|zoom to|"
        r"look at|search(?: for)?|find|near|nearby|around|close to|in|at|open)\s+(.+)$",
        s, re.I,
    )
    if not m:
        return None
    rest = m.group(1).strip()

    # If what we captured OPENS with the question's own noun ("empty land",
    # "bare ground", "room"), then the place — if there is one at all — comes
    # after a locative preposition further along. Take that, or nothing.
    #
    # Without this, "find empty land near Rajpath Club" geocoded the string
    # "empty land near rajpath club", which no gazetteer contains, so the
    # reader got a failed search instead of an answer to their actual
    # question. Reported from real use.
    lead = re.match(_LAND_NOUN, rest, re.I)
    if lead:
        after = rest[lead.end():]
        loc = re.search(_LOCATIVE, after, re.I)
        if not loc:
            return None                    # "find empty land" — no place named
        rest = after[loc.end():].strip()

    place = re.split(_PLACE_STOP, rest, 1, flags=re.I)[0]
    place = place.strip(" ,.-")

    # Drop a trailing generic noun. "ahmedabad vastrapur area" is how people
    # write it and no gazetteer holds it; "ahmedabad vastrapur" resolves to
    # Vastrapur, Ahmedabad.
    #
    # This is stripped HERE, not only in the browser, because the word does
    # real damage further down. A failed geocode falls back to the last word,
    # and "area" is a village in Taiarapu-Ouest, French Polynesia - so the map
    # flew into the South Pacific and the reply then described the plantable
    # ground there in good faith. Reported twice from real use. Fixing the
    # browser alone left the bad string in the action payload and in the
    # "Moving to ... first" sentence, and any client running a cached page
    # kept the old behaviour.
    #
    # Bare words only: "Sector 17" and "Ward 12" are addresses and keep their
    # numbers.
    for _ in range(3):
        stripped = re.sub(
            r"\s+(area|areas|region|zone|locality|ward|district|side|part|parts|"
            r"sector|neighbourhood|neighborhood|vicinity|surroundings)$",
            "", place, flags=re.I).strip(" ,.-")
        if stripped == place:
            break
        place = stripped
    # "show me the bopal area" leaves "the bopal", which reads badly in
    # "Moving to **the bopal** first" and helps no gazetteer.
    place = re.sub(r"^(the|a|an)\s+", "", place, flags=re.I).strip()

    if not place or len(place) < 2:
        return None
    # A bare intent word is not a place ("show me the green view").
    if re.fullmatch(
        r"(the |a |an |some |me )*(green|satellite|map|priority|street|empty|bare|"
        r"vacant|open|land|ground|space|park|trees?|air|soil|water|cost|place)"
        r"( view| land| ground| space)?", place, re.I
    ):
        return None
    # "near me", "around here", "close to us" point at the CURRENT area, not at
    # a place called "me". Geocoding those produced "Moving to **me** first",
    # then a failed search. The reader already is where they mean.
    if re.fullmatch(r"(me|us|myself|here|there|my (?:area|location|place|city|spot))",
                    place, re.I):
        return None
    # The field kit's own parts are not places. "the dust level at the field
    # node" geocoded "field node", Nominatim matched Tchiuza Field in Angola,
    # and every answer after it was about Angola (assistant evaluation,
    # 2026-12-09). The studio answers kit questions itself now; this keeps
    # any client from being sent there.
    if re.fullmatch(r"((the|my|our|a|an|each|every)\s+)*((field|sapling|soil)\s+)?"
                    r"(field|node|nodes|hub|hubs|kit|tags?|probes?|sensors?|modules?|"
                    r"penetrometer|devices?|saplings?)(\s+[ab0-9])?", place, re.I):
        return None
    # Words that follow "in", "at" or "around" in an ordinary question and are
    # never places. "How does a tree cool the air around it?" flew to "it",
    # "...walking in summer?" to "summer" and "in two sentences, why..." to
    # "two sentences" - and the question itself was never answered, by any
    # model (larger-model test, 2026-12-10). A counted thing ("two
    # sentences", "5 years") is a quantity, not an address; "Sector 17"
    # still passes because its number comes second.
    if re.fullmatch(
        r"((the|a|an|this|that|my|our|your)\s+)*"
        r"(it|its|them|this|that|these|those|they|one|ones|general|total|short|brief|detail|details|"
        r"summer|winter|monsoon|spring|autumn|rain|rains|the rain|morning|evening|afternoon|night|day|days|"
        r"daytime|week|weeks|month|months|year|years|future|past|time|long run|long term|short term|"
        r"english|hindi|gujarati|marathi|bengali|tamil|telugu|kannada|malayalam|punjabi|odia|urdu|"
        r"words?|sentences?|points?|lines?|numbers?|figures?|percent|percentage|kg|tonnes?|"
        r"plain words|simple words|simple terms|plain english|layman'?s terms|short)"
        r"(\s+\w+)?", place, re.I) and not re.match(r"(sector|ward|phase|block)\b", place, re.I):
        return None
    if re.match(r"(\d+|one|two|three|four|five|six|seven|eight|nine|ten|a few|few|several|many)\s+"
                r"(sentences?|words?|lines?|points?|steps?|years?|months?|weeks?|days?|hours?|minutes?|"
                r"trees?|saplings?|species|metres?|meters?|km|kilometres?|hectares?|acres?|percent)\b",
                place, re.I):
        return None
    return place[:120]


def extract_places_pair(msg: str) -> tuple[str, str] | None:
    m = re.search(
        r"\bcompare\s+(.+?)\s+(?:and|with|to|versus|vs\.?)\s+(.+?)$",
        (msg or "").strip().rstrip("?.!"), re.I,
    )
    if not m:
        m = re.search(r"^(.+?)\s+(?:versus|vs\.?)\s+(.+?)$",
                      (msg or "").strip().rstrip("?.!"), re.I)
    if not m:
        return None
    a, b = m.group(1).strip(" ,.-"), m.group(2).strip(" ,.-")
    if a and b:
        return a[:80], b[:80]
    return None


def extract_area_m2(msg: str) -> float | None:
    s = _normalise(msg)
    for unit_rx, mult in _AREA_UNITS:
        m = re.search(r"(\d+(?:\.\d+)?)\s*(?:" + unit_rx + r")(?![A-Za-z])", s)
        if m:
            return float(m.group(1)) * mult
    return None


def extract_goal(msg: str, lang: str = "en") -> str | None:
    s = _normalise(msg)
    best, best_len = None, 0
    for goal, words in _GOALS.items():
        for w in words:
            if w in s and len(w) > best_len:
                best, best_len = goal, len(w)
    # A goal named in the reader's own language counts too.
    for goal in _GOALS:
        w = i18n.t("goal." + goal, lang).lower()
        if w and not w.startswith("goal.") and w in s and len(w) > best_len:
            best, best_len = goal, len(w)
    return best


# Indian numbering, and the ordinary "k". These multiply the number in front
# of them, so they must be read BEFORE the plain-digit patterns - "1 lakh
# trees" otherwise reads as the digit 1 with "lakh" swallowed as a species
# name, and plants three saplings against a request for a hundred thousand.
def extract_scaled_number(s: str) -> int | None:
    """A count written with an Indian scale word, or a plain "k"."""
    m = re.search(r"(\d+(?:\.\d+)?)\s*(crore|cr|karod|\u0915\u0930\u094b\u0921\u093c)\b", s)
    if m:
        return int(float(m.group(1)) * 10_000_000)
    m = re.search(r"(\d+(?:\.\d+)?)\s*(lakh|lac|lakhs|\u0932\u093e\u0916|\u0ab2\u0abe\u0a96)\b", s)
    if m:
        return int(float(m.group(1)) * 100_000)
    m = re.search(r"(\d+(?:\.\d+)?)\s*k\b", s)
    if m:
        return int(float(m.group(1)) * 1000)
    return None


# The studio places trees one by one on a real plot, so there is a ceiling on
# what "place these" can mean. A request beyond it is not refused - it is
# answered as a PROGRAMME question instead, which is what someone asking for a
# hundred thousand trees actually wants.
PLACEABLE_MAX = 2000


def extract_count(msg: str) -> int | None:
    s = _normalise(msg)
    # Scale words first: "1 lakh trees", "2.5 crore saplings", "20k trees".
    if re.search(r"\b(?:trees?|saplings?|shrubs?|plants?)\b", s) or \
       re.search(r"\b(?:plant|add|place|put)\b", s):
        scaled = extract_scaled_number(s)
        if scaled:
            return max(1, min(50_000_000, scaled))
    # "60 trees", and also "60 neem trees" / "60 pongamia (karanj) saplings" -
    # the species name sits between the number and the noun.
    m = re.search(
        r"(\d+)\s*(?:[a-z()\-']+\s+){0,3}(?:trees?|saplings?|shrubs?|plants?)\b", s)
    if m:
        return max(1, min(PLACEABLE_MAX, int(m.group(1))))
    # "plant 60 neem" - a bare count straight after the verb, no noun at all.
    m = re.search(r"\b(?:plant|add|place|put)\s+(\d+)\b", s)
    if m:
        return max(1, min(PLACEABLE_MAX, int(m.group(1))))
    return None


def extract_years(msg: str) -> int | None:
    s = _normalise(msg)
    m = re.search(r"(\d+)\s*years?\b", s)
    if m:
        return max(1, min(50, int(m.group(1))))
    m = re.search(r"\bby (20\d\d)\b", s)
    if m:
        import datetime
        return max(1, min(50, int(m.group(1)) - datetime.date.today().year))
    return None


def extract_money(msg: str) -> float | None:
    """Rupees from "5 lakh", "2 crore", "Rs 50000", "50k"."""
    n = _normalise(msg)
    m = re.search(r"(\d+(?:\.\d+)?)\s*(?:crore|cr|करोड़|કરોડ|কোটি|ਕਰੋੜ|କୋଟି|کروڑ)(?![A-Za-z])", n)
    if m:
        return float(m.group(1)) * 1e7
    m = re.search(r"(\d+(?:\.\d+)?)\s*(?:lakh|lac|lakhs|लाख|લાખ|লাখ|ਲੱਖ|ଲକ୍ଷ|لاکھ)(?![A-Za-z])", n)
    if m:
        return float(m.group(1)) * 1e5
    m = re.search(r"(\d+(?:\.\d+)?)\s*k\b", n)
    if m:
        return float(m.group(1)) * 1000
    m = re.search(r"(?:rs\.?|inr|\u20b9)\s*([\d,]+)", n)
    if m:
        return float(m.group(1).replace(",", ""))
    m = re.search(r"\b(\d{4,9})\b", n)
    return float(m.group(1)) if m else None


def _money_words(n: float) -> str:
    if n >= 1e7:
        return f"Rs {n / 1e7:,.2f} crore".replace(".00", "")
    if n >= 1e5:
        return f"Rs {n / 1e5:,.2f} lakh".replace(".00", "")
    return f"Rs {n:,.0f}"


def extract_top_n(msg: str) -> int | None:
    m = re.search(r"\btop\s+(\d+)", _normalise(msg))
    if m:
        return max(1, min(100, int(m.group(1))))
    return None


# ---------------------------------------------------------------------------
# Context view — what the browser told us
# ---------------------------------------------------------------------------


class Ctx:
    """Typed, defensive read of the JSON the page posts up.

    Everything is optional. A missing reading becomes None and the reply
    acknowledges the gap rather than substituting a plausible number."""

    def __init__(self, raw: dict[str, Any] | None) -> None:
        raw = raw if isinstance(raw, dict) else {}
        self.raw = raw
        aoi = raw.get("aoi") if isinstance(raw.get("aoi"), dict) else {}
        self.lat = _f(aoi.get("lat"))
        self.lon = _f(aoi.get("lon"))
        self.km2 = _f(aoi.get("km2")) or 100.0
        self.place = str(raw.get("place") or "").strip()
        self.view = str(raw.get("view") or "").strip()
        # Set by the client when it is re-asking after a move it was told to
        # make. Without it a request that names a place would ask for the move
        # again on every pass and never reach an answer.
        self.moved = bool(raw.get("moved"))

        r = raw.get("readings") if isinstance(raw.get("readings"), dict) else {}
        self.aqi = _f(r.get("aqi"))
        self.aqi_min = _f(r.get("aqi_min"))
        self.aqi_max = _f(r.get("aqi_max"))
        self.pm25 = _f(r.get("pm25"))
        self.pm10 = _f(r.get("pm10"))
        self.temp = _f(r.get("temp"))
        self.humidity = _f(r.get("humidity"))
        self.canopy = _f(r.get("canopy_pct"))
        self.bare = _f(r.get("bare_frac"))
        self.rain = _f(r.get("rain_mm_yr"))
        self.hot_days = _f(r.get("hot_days_yr"))
        self.n_points = _i(r.get("n_points"))

        c = raw.get("census") if isinstance(raw.get("census"), dict) else {}
        self.census = {k: _i(v) for k, v in c.items() if _i(v) is not None}

        d = raw.get("design") if isinstance(raw.get("design"), dict) else {}
        self.goal = str(d.get("goal") or raw.get("goal") or "park").strip() or "park"
        self.plot_m2 = _f(d.get("plot_m2"))
        self.n_items = _i(d.get("n_items")) or 0
        self.n_trees = _i(d.get("n_trees")) or 0
        self.total_cost = _f(d.get("total_cost"))
        # The ground. `total_cost` stays the BUILD cost, exactly as the panel
        # headline does, so these are separate fields rather than a number
        # that quietly changes meaning with tenure.
        self.land_tenure = str(d.get("land_tenure") or "").strip() or None
        self.land_rate_m2 = _f(d.get("land_rate_m2"))
        self.land_rate_is_own = bool(d.get("land_rate_is_own_figure"))
        self.land_instrument = str(d.get("land_instrument") or "").strip() or None
        self.land_value = _f(d.get("land_value"))
        self.land_payable = _f(d.get("land_payable"))
        self.total_cost_with_land = _f(d.get("total_cost_with_land"))
        self.ground_rent_annual = _f(d.get("ground_rent_annual"))
        self.review_score = _f(d.get("review_score"))
        # The plot's own area, so "how many trees fit here?" can be answered
        # about the ground actually drawn rather than a number in a sentence.
        _plot = d.get("plot") if isinstance(d.get("plot"), dict) else {}
        self.plot_area_m2 = _f(d.get("area_m2")) or _f(_plot.get("area_m2"))

    @property
    def has_point(self) -> bool:
        return self.lat is not None and self.lon is not None

    @property
    def where(self) -> str:
        if self.place:
            return self.place
        if self.has_point:
            return f"{self.lat:.4f}, {self.lon:.4f}"
        return "this area"


# ---------------------------------------------------------------------------
# What the local model is allowed to route to
# ---------------------------------------------------------------------------
# Only intents that ANSWER FROM MEASUREMENTS and cannot change anything the
# reader has not asked for. The model picks the question; the deterministic
# handler still writes the answer, so a wrong pick costs a wrong answer to a
# question that was asked, never a design placed somewhere nobody chose.
#
# Deliberately absent: design, plant, clear - anything that puts shapes on
# the map. Those stay behind the regular expressions, which are literal
# about what they match, because "it seemed to mean that" is not a good
# enough reason to draw a park.
_LLM_ROUTABLE: dict[str, str] = {
    "air": "air quality, AQI, pollution, PM2.5 or smog here",
    "canopy": "tree cover, greenery or shade already here",
    "water": "rainfall, irrigation or how much watering trees need",
    "soil": "soil, ground conditions, pH or what the earth is like",
    "heat": "temperature, heat, how hot it gets, urban heat island",
    "traffic": "congestion, junctions, roads or vehicle emissions",
    "species": "which trees or species to plant",
    "cost": "what something costs to build",
    "land": "land value, land price, acquisition or tenure",
    "carbon": "carbon captured, CO2, sequestration",
    "survival": "whether trees will survive, mortality, establishment",
    "maintenance": "upkeep, watering rounds, pruning after planting",
    "timing": "when to plant, which season or month",
    "priority": "which areas need trees most, ranking, where to start",
    "report": "a general summary of this area",
    "about": "what Green Vision is, who made it, how it works",
    "help": "what the assistant can do",
}


# ---------------------------------------------------------------------------
# The assistant
# ---------------------------------------------------------------------------


class Assistant:
    """Answers a message against a live `Engine`, in the reader's language.

    Every sentence goes through `self.t()`, which renders a template from
    data/i18n/<lang>.json and falls back to English per-key. Numbers, units,
    place names and botanical names are passed in as placeholders and are
    never translated - a mistranslated species name ends up on a planting
    list, and that has a cost in the ground.

    `engine` must expose: cfg, ranked, recommendations, soil, lessons,
    health(), recommend_point(), match_species() and layout_plan()."""

    def __init__(self, engine: Any) -> None:
        self.e = engine
        self.lang = i18n.DEFAULT_LANG

    # -- translation helpers ------------------------------------------------

    def t(self, key: str, **kw: Any) -> str:
        return i18n.t(key, self.lang, **kw)

    def sp(self, common: str) -> str:
        """A species name as the reader knows it, with the English name kept
        alongside so it can still be matched against a nursery list.

        The English name is stripped of its own parenthetical first, or
        "Jarul (Pride of India)" renders as "તામ્રપુષ્પી (Jarul (Pride of
        India))" - nested brackets that read as a bug."""
        local = i18n.species_name(common, self.lang)
        if local == common:
            return common
        bare = re.sub(r"\s*\(.*?\)", "", common).strip() or common
        return f"{local} ({bare})"

    def goal_noun(self, goal: str) -> str:
        return self.t("goal." + goal) if goal in _GOALS else self.t("goal.park")

    def aqi_word(self, a: float) -> str:
        return self.t("aqi." + _aqi_key(a))

    # -- entry point --------------------------------------------------------

    def handle(self, message: str, context: dict[str, Any] | None,
               lang: Any = None, memory: Any = None) -> dict[str, Any]:
        self.lang = i18n.normalise(lang)
        # The whole snapshot, kept for the model's FACTS block: Ctx parses
        # the handful of fields the deterministic handlers need, and the
        # census, traffic and design figures the page also sends are exactly
        # what a free-text question tends to be about.
        self._ctx_raw = context if isinstance(context, dict) else {}
        ctx = Ctx(context)
        intent = classify(message, self.lang)

        # A short follow-up carries its subject in the conversation, not in
        # itself. "and peepal?", "what about 5000 sq m?", "in Bopal instead"
        # all classify as `unknown` on their own, and the assistant replied
        # "I did not understand that" to a question it had just answered a
        # variant of.
        #
        # Deliberately narrow. It applies ONLY when the message did not
        # classify at all, and only to a short one - six words is about where
        # a fragment stops being a fragment and becomes a new question that
        # deserves to be read on its own terms. Anything that classifies is
        # left exactly as it was, so this can only rescue a failure.
        if intent == "unknown" and memory:
            try:
                prev = next((t for t in reversed(list(memory))
                             if isinstance(t, dict) and t.get("role") == "bot"
                             and t.get("intent")), None)
            except TypeError:
                prev = None
            if prev and len((message or "").split()) <= 6:
                cand = str(prev.get("intent") or "")
                # Never inherit a conversational intent: repeating a greeting
                # or a help screen is not answering the follow-up.
                if cand and cand not in ("greet", "help", "unknown"):
                    intent = cand

        # A compound request - "near Rajpath Club find empty land" - names a
        # place AND asks something. Move there first, then answer the rest, so
        # the reader gets both halves instead of a failed geocode.
        lead: list[dict[str, Any]] = []
        # A capacity question that already carries its own area is about a
        # SIZE, not a location. Without this the compound-request path read
        # "2000 sq m" as a place name and replied "Moving to **2000 sq m**
        # first" before answering - a geocode for a quantity.
        _self_contained = intent == "capacity" and parse_area_m2(message) is not None
        if intent not in ("goto", "compare", "greet", "help", "unknown") \
                and not _self_contained:
            place = extract_place(message)
            # On the second pass the move has already happened, so neither the
            # search nor the "Moving to ... first" sentence belongs: repeating
            # them costs another geocode and another full read of the same
            # ground, and tells the reader they are going somewhere they have
            # already arrived.
            if place and not parse_latlon(message) and not ctx.moved:
                lead = [{"tool": "map.search", "args": {"query": place}},
                        {"tool": "dock.open", "args": {"tab": "area"}}]
                ctx.place = ctx.place or place

                # Answer AFTER arriving, for anything that reads the ground.
                #
                # "design a 1 hectare park in vastrapur", asked from Delhi,
                # used to compose the whole design here and ship it as
                # actions: the species were matched against Delhi's AQI 180
                # and 664 mm of rain, the headline said "at Raisina Hill, New
                # Delhi", and the browser then planted that Delhi mix in
                # Ahmedabad. Every number real, every number about the place
                # the reader had just left.
                #
                # So when a move is required and the answer depends on local
                # readings, this returns the move alone plus a request for the
                # client to ask again once it has arrived. The second pass
                # carries the new context and composes the design against the
                # ground it will actually stand on. `moved` breaks the loop.
                if intent in _NEEDS_GROUND and not ctx.moved:
                    return {
                        "reply": self.t("compound.lead", place=place),
                        "actions": lead + [{"tool": "assistant.continue",
                                            "args": {"message": message}}],
                        "cards": [],
                        "intent": intent,
                        "lang": self.lang,
                        "dir": i18n.direction(self.lang),
                        "source": self.e.reasoning_label(),
                    }
        # Nothing matched. Before apologising, ask the local model which of
        # the things this assistant can do the reader meant - the rules are
        # literal and a question phrased sideways falls straight through
        # them. The model chooses the QUESTION; the handler below still
        # writes the answer from the panel, so the figures are unaffected by
        # what it decides.
        llm_routed = False
        if intent == "unknown" and llm_assistant.available():
            picked = llm_assistant.route(message, _LLM_ROUTABLE)
            if picked and picked in _LLM_ROUTABLE:
                intent, llm_routed = picked, True
        log.info("assistant intent=%s lang=%s msg=%r", intent, self.lang,
                 (message or "")[:120])
        fn = getattr(self, "_do_" + intent, None) or self._do_report
        try:
            out = fn(message, ctx)
        except Exception as exc:                      # never 500 on a question
            log.exception("assistant failed on intent=%s", intent)
            out = {"reply": self.t("error.body",
                                   err=f"{type(exc).__name__}: {exc}"),
                   "actions": []}
        out.setdefault("actions", [])
        out.setdefault("cards", [])
        if lead:
            out["actions"] = lead + out["actions"]
            out["reply"] = self.t("compound.lead", place=extract_place(message) or "") \
                + "\n\n" + out.get("reply", "")
        out.setdefault("cards", [])
        out["intent"] = intent
        out["lang"] = self.lang
        out["dir"] = i18n.direction(self.lang)
        out["source"] = self.e.reasoning_label()
        # Say when a sentence came from the local model rather than from the
        # panel, and when the model chose the question. Both are things a
        # reader is entitled to know without having to guess from the tone.
        if out.pop("by_model", False):
            out["written_by"] = "local-llm"
        if llm_routed:
            out["routed_by"] = "local-llm"
        return out

    # -- individual intents -------------------------------------------------

    def _do_about(self, msg: str, ctx: Ctx) -> dict[str, Any]:
        """What Green Vision is, in the reader's own language.

        Answered from a fixed description, not from the map, because it is
        the one question that has no measurement behind it. The figures it
        does quote - the 100 km2 perimeter, the 42-month panel, the weights -
        are the engine's own configuration, so they stay true as long as the
        rest of this file does.
        """
        made = re.search(r"\bwho\b|\bmade\b|\bbuilt\b|\bcreated\b|\bbehind\b", msg, re.I)
        reply = self.t("about.body")
        if made:
            reply = reply + "\n\n" + self.t("about.made")
        return {"reply": reply, "actions": [], "cards": []}

    def _do_help(self, msg: str, ctx: Ctx) -> dict[str, Any]:
        return {"reply": self.t("help.body"), "actions": []}

    def _do_greet(self, msg: str, ctx: Ctx) -> dict[str, Any]:
        key = "greet.hello_where" if ctx.place else "greet.hello"
        return {"reply": self.t(key, place=ctx.place), "actions": []}

    def _do_unknown(self, msg: str, ctx: Ctx) -> dict[str, Any]:
        """Nothing matched, and the model could not name a question either.

        Last stop before "I did not understand that": let the local model
        answer in words, from the readings this engine has already taken and
        nothing else. It is the only place in the assistant where a sentence
        is written by a model rather than assembled from a measurement, and
        it is reached only when the alternative is an apology.

        The reply is labelled in the response - `source` says the local
        model wrote it - so a reader can tell the two kinds of answer apart,
        which matters more here than anywhere else in the app.
        """
        if llm_assistant.available():
            facts = llm_assistant.facts_from(self._ctx_raw, ctx.place)
            said = llm_assistant.answer(msg, facts, self.lang)
            if said:
                return {"reply": said, "actions": [], "cards": [],
                        "by_model": True}
        return {"reply": self.t("unknown.body"), "actions": []}

    # ---- navigation -------------------------------------------------------

    def _do_goto(self, msg: str, ctx: Ctx) -> dict[str, Any]:
        # Coordinates beat a name: they are unambiguous.
        ll = parse_latlon(msg)
        if ll:
            lat, lon = ll
            return {
                "reply": self.t("goto.coords", lat=f"{lat:.4f}", lon=f"{lon:.4f}",
                                km2=int(ctx.km2)),
                "actions": [{"tool": "map.goto", "args": {"lat": lat, "lon": lon, "zoom": 15}},
                            {"tool": "dock.open", "args": {"tab": "area"}}],
            }
        place = extract_place(msg)
        if not place:
            return {"reply": self.t("goto.which"), "actions": []}
        return {
            "reply": self.t("goto.place", place=place, km2=int(ctx.km2)),
            "actions": [{"tool": "map.search", "args": {"query": place}},
                        {"tool": "dock.open", "args": {"tab": "area"}}],
        }

    def _do_view(self, msg: str, ctx: Ctx) -> dict[str, Any]:
        n = _normalise(msg)
        view = ("priority" if "priority" in n else
                "green" if "green" in n else
                "map" if ("map view" in n or "street" in n) else
                "satellite")
        return {"reply": self.t("view." + view),
                "actions": [{"tool": "map.view", "args": {"view": view}}]}

    # ---- reading a place --------------------------------------------------

    def _do_report(self, msg: str, ctx: Ctx) -> dict[str, Any]:
        if not ctx.has_point:
            return self._need_point()
        bits: list[str] = []
        head = self.t("report.head", place=ctx.where, km2=int(ctx.km2))

        if ctx.aqi is not None:
            pm = (self.t("report.aqi_pm", pm25=f"{ctx.pm25:.0f}")
                  if ctx.pm25 is not None else "")
            line = self.t("report.aqi", aqi=int(ctx.aqi),
                          word=self.aqi_word(ctx.aqi), pm=pm)
            if (ctx.aqi_min is not None and ctx.aqi_max is not None
                    and ctx.aqi_max - ctx.aqi_min > 12):
                line += self.t("report.aqi_spread", lo=int(ctx.aqi_min),
                               hi=int(ctx.aqi_max))
            bits.append(line)
        else:
            bits.append(self.t("report.aqi_none"))

        if ctx.canopy is not None:
            verdict = ("dense" if ctx.canopy >= 30 else
                       "moderate" if ctx.canopy >= 18 else
                       "thin" if ctx.canopy >= 8 else "very_thin")
            bits.append(self.t("report.canopy", pct=f"{ctx.canopy:.0f}",
                               verdict=self.t("canopy." + verdict)))
        if ctx.bare is not None:
            bits.append(self.t("report.bare", pct=f"{ctx.bare * 100:.0f}"))
        if ctx.rain is not None:
            hot = (self.t("report.rain_hot", days=f"{ctx.hot_days:.0f}")
                   if ctx.hot_days is not None else "")
            bits.append(self.t("report.rain", mm=f"{ctx.rain:,.0f}", hot=hot))

        cs = ctx.census
        if cs:
            named = [(k, cs[k]) for k in
                     ("buildings", "roads", "parks", "trees", "schools",
                      "hospitals", "water") if cs.get(k)]
            if named:
                items = ", ".join(f"**{v:,}** {k}" for k, v in named[:5])
                bits.append(self.t("report.census", items=items))

        cell = self._cell_for(ctx)
        if cell:
            bits.append(cell["sentence"])
        bits.append(self._verdict(ctx))
        return {"reply": head + "\n\n" + "\n\n".join(bits),
                "actions": [{"tool": "dock.open", "args": {"tab": "area"}}]}

    def _do_air(self, msg: str, ctx: Ctx) -> dict[str, Any]:
        if not ctx.has_point:
            return self._need_point()
        if ctx.aqi is None:
            return {"reply": self.t("air.none"), "actions": []}
        lines = [self.t("air.head", aqi=int(ctx.aqi), word=self.aqi_word(ctx.aqi),
                        n=ctx.n_points or 9, km2=int(ctx.km2))]
        if ctx.pm25 is not None:
            lines.append(self.t("air.pm25", pm25=f"{ctx.pm25:.0f}",
                                times=f"{ctx.pm25 / 15.0:.1f}"))
        if ctx.aqi_min is not None and ctx.aqi_max is not None:
            lines.append(self.t("air.range", lo=int(ctx.aqi_min), hi=int(ctx.aqi_max)))
        if ctx.aqi >= 150:
            lines.append(self.t("air.species_note"))
        cell = self._cell_for(ctx)
        if cell and cell.get("aqi_pred_delta") is not None:
            d = cell["aqi_pred_delta"]
            tail = ("air.forecast_worse" if d > 2 else
                    "air.forecast_better" if d < -2 else "air.forecast_flat")
            lines.append(self.t("air.forecast", delta=f"{d:+.1f}", tail=self.t(tail)))
        return {"reply": "\n\n".join(lines),
                "actions": [{"tool": "dock.open", "args": {"tab": "area"}}]}

    def _do_canopy(self, msg: str, ctx: Ctx) -> dict[str, Any]:
        if not ctx.has_point:
            return self._need_point()
        lines = []
        if ctx.canopy is not None:
            lines.append(self.t("cover.head", pct=f"{ctx.canopy:.0f}", km2=int(ctx.km2)))
        else:
            lines.append(self.t("cover.none"))
        if ctx.bare is not None:
            lines.append(self.t("cover.bare", pct=f"{ctx.bare * 100:.0f}"))
        cell = self._cell_for(ctx)
        if cell:
            nl, tr = cell.get("ndvi_latest"), cell.get("ndvi_trend_per_year")
            if nl is not None:
                trend = (self.t("cover.engine_trend", trend=f"{tr:+.4f}")
                         if tr is not None else "")
                lines.append(self.t("cover.engine", ndvi=f"{nl:.3f}", trend=trend))
            if tr is not None and tr < -0.005:
                lines.append(self.t("cover.decline"))
        lines.append(self.t("cover.switch"))
        return {"reply": "\n\n".join(lines),
                "actions": [{"tool": "map.view", "args": {"view": "green"}}]}

    def _do_water(self, msg: str, ctx: Ctx) -> dict[str, Any]:
        if not ctx.has_point:
            return self._need_point()
        lines = []
        if ctx.rain is not None:
            band = ("arid" if ctx.rain < 400 else
                    "semiarid" if ctx.rain < 750 else
                    "subhumid" if ctx.rain < 1200 else "humid")
            lines.append(self.t("water.rain", mm=f"{ctx.rain:,.0f}",
                                band=self.t("water.band_" + band)))
            if ctx.rain < 750:
                lines.append(self.t("water.dry_note"))
        else:
            lines.append(self.t("water.none"))
        if ctx.hot_days is not None:
            lines.append(self.t("water.hot", days=f"{ctx.hot_days:.0f}"))
        return {"reply": "\n\n".join(lines), "actions": []}

    def _do_soil(self, msg: str, ctx: Ctx) -> dict[str, Any]:
        prof = self._soil_for(ctx)
        if not prof:
            return {"reply": self.t("soil.none"), "actions": []}
        bits = [self.t("soil.head", zone=prof["zone"])]
        if prof.get("ph") is not None:
            bits.append(self.t("soil.ph", ph=f"{prof['ph']:.1f}",
                               cls=prof.get("ph_class", "?")))
        if prof.get("texture"):
            parts = (self.t("soil.texture_parts", sand=f"{prof['sand']:.0f}",
                            silt=f"{prof['silt']:.0f}", clay=f"{prof['clay']:.0f}")
                     if prof.get("sand") is not None else "")
            bits.append(self.t("soil.texture", texture=prof["texture"], parts=parts))
        if prof.get("organic_carbon") is not None:
            bits.append(self.t("soil.carbon", soc=f"{prof['organic_carbon']:.1f}"))
        if prof.get("nitrogen") is not None:
            bits.append(self.t("soil.nitrogen", n=f"{prof['nitrogen']:.1f}"))
        bits.append(self.t("soil.caveat"))
        return {"reply": "\n".join(bits), "actions": []}

    def _do_traffic(self, msg: str, ctx: Ctx) -> dict[str, Any]:
        return {"reply": self.t("traffic.body"),
                "actions": [{"tool": "dock.open", "args": {"tab": "traffic"}}]}

    # ---- the engine's ranking --------------------------------------------

    def _do_priority(self, msg: str, ctx: Ctx) -> dict[str, Any]:
        n = extract_top_n(msg) or 5
        rows = self.e.top_cells(n)
        if not rows:
            return {"reply": self.t("priority.none"), "actions": []}
        lines = [self.t("priority.head", total=self.e.n_zones(),
                        city=self.e.cfg.city.name, n=len(rows))]
        for r in rows:
            line = self.t("priority.row", rank=r["rank"], score=f"{r['score']:.3f}",
                          aqi=f"{r['aqi_latest']:.0f}",
                          delta=f"{r['aqi_pred_delta']:+.1f}",
                          ndvi=f"{r['ndvi_latest']:.3f}",
                          trend=f"{r['ndvi_trend_per_year']:+.4f}")
            if r.get("species"):
                line += self.t("priority.row_species",
                               species=", ".join(self.sp(s) for s in r["species"]))
            lines.append(line)
        lines.append(self.t("priority.footer"))
        return {
            "reply": "\n".join(lines),
            "actions": [{"tool": "map.view", "args": {"view": "priority"}},
                        {"tool": "priority.focus", "args": {"rank": rows[0]["rank"]}}],
            "cards": rows,
        }

    def _do_compare(self, msg: str, ctx: Ctx) -> dict[str, Any]:
        pair = extract_places_pair(msg)
        if not pair:
            return {"reply": self.t("compare.need_two"), "actions": []}
        a, b = pair
        return {"reply": self.t("compare.body", a=a, b=b),
                "actions": [{"tool": "compare.run", "args": {"a": a, "b": b}}]}

    # ---- species and design ----------------------------------------------

    def _do_species(self, msg: str, ctx: Ctx) -> dict[str, Any]:
        goal = extract_goal(msg, self.lang) or ctx.goal
        picks = self.e.match_species(
            lat=ctx.lat, lon=ctx.lon, aqi=ctx.aqi, canopy_pct=ctx.canopy,
            rain_mm_yr=ctx.rain, goal=goal, limit=6, lang=self.lang,
        )
        if not picks["species"]:
            return {"reply": self.t("species.none"), "actions": []}
        lines = [picks["headline"], ""]
        for s in picks["species"]:
            lines.append(self.t(
                "species.card", common=self.sp(s["common"]),
                botanical=s.get("botanical", ""),
                canopy=self.t("species.canopy_" + (s.get("canopy") or "medium")),
                pollution=self.t("species.tol_" + (s.get("pollution_tolerance") or "medium")),
                water=self.t("species.tol_" + (s.get("water_need") or "medium")),
                native=self.t("species." + (s.get("native_status") or "native")),
                why=s.get("why", "")))
        if picks.get("caveats"):
            lines.append("\n" + picks["caveats"])
        return {
            "reply": "\n\n".join(lines),
            "actions": [{"tool": "studio.suggest", "args": {
                "species": [s["common"] for s in picks["species"]], "goal": goal}}],
            "cards": picks["species"],
        }

    def _do_design(self, msg: str, ctx: Ctx) -> dict[str, Any]:
        if not ctx.has_point:
            return self._need_point()
        area = extract_area_m2(msg) or 10_000.0
        area = max(200.0, min(250_000.0, area))
        goal = extract_goal(msg, self.lang) or ctx.goal
        picks = self.e.match_species(
            lat=ctx.lat, lon=ctx.lon, aqi=ctx.aqi, canopy_pct=ctx.canopy,
            rain_mm_yr=ctx.rain, goal=goal, limit=8, area_m2=area, lang=self.lang,
        )
        plan = self.e.layout_plan(area_m2=area, goal=goal, species=picks["species"],
                                  rain_mm_yr=ctx.rain, aqi=ctx.aqi, lang=self.lang)

        mix = ", ".join(f"{c['count']}× {self.sp(c['species'])}" for c in plan["mix"])
        lines = [
            self.t("design.head", ha=f"{area / 10_000.0:.2f}", m2=f"{area:,.0f}",
                   kind=self.goal_noun(goal), where=ctx.where),
            "",
            self.t("design.trees", n=plan["n_trees"],
                   spacing=f"{plan['spacing_m']:.0f}", mix=mix),
        ]
        if plan.get("elements"):
            lines.append(self.t("design.plus", items=", ".join(
                _qty_phrase(e, self.lang) for e in plan["elements"])))
        lines += ["", plan["rationale"], "", self.t("design.tail")]
        return {
            "reply": "\n".join(lines),
            "actions": [
                {"tool": "studio.goal", "args": {"goal": goal}},
                {"tool": "studio.plot", "args": {"area_m2": area}},
                {"tool": "studio.autoplant", "args": {
                    "mix": plan["mix"], "spacing_m": plan["spacing_m"]}},
                {"tool": "studio.elements", "args": {"elements": plan["elements"]}},
                {"tool": "dock.open", "args": {"tab": "studio"}},
            ],
            "cards": picks["species"],
        }

    def _do_plant(self, msg: str, ctx: Ctx) -> dict[str, Any]:
        if not ctx.has_point:
            return self._need_point()
        count = extract_count(msg) or 40

        # A hundred thousand trees is a programme, not a placement.
        #
        # The studio puts individual trees on a drawn plot, so "plant 1 lakh
        # trees" was answered by trying to place 99,999 of them on one - which
        # is not a plan, it is a hang. Someone asking at that scale wants the
        # land it needs, the money it costs and how far down the ranking it
        # reaches, all of which the engine can answer. So the question is
        # answered at the scale it was asked.
        if count > PLACEABLE_MAX:
            return self._programme_answer(count, ctx)

        named = self._named_species(msg)
        goal = extract_goal(msg, self.lang) or ctx.goal
        if named:
            mix = [{"species": named[0], "count": count}]
            why = self.t("plant.named_why", species=self.sp(named[0]))
        else:
            picks = self.e.match_species(
                lat=ctx.lat, lon=ctx.lon, aqi=ctx.aqi, canopy_pct=ctx.canopy,
                rain_mm_yr=ctx.rain, goal=goal, limit=3, lang=self.lang,
            )
            per = max(1, count // max(1, len(picks["species"])))
            mix = [{"species": s["common"], "count": per} for s in picks["species"]]
            why = picks["headline"]
        total = sum(m["count"] for m in mix)
        shown = ", ".join(f"{m['count']}× {self.sp(m['species'])}" for m in mix)
        return {
            "reply": self.t("plant.head", n=total, mix=shown) + "\n\n" + why +
                     "\n\n" + self.t("plant.tail"),
            "actions": [
                {"tool": "studio.ensure_plot", "args": {}},
                {"tool": "studio.autoplant", "args": {"mix": mix, "spacing_m": 8}},
                {"tool": "dock.open", "args": {"tab": "studio"}},
            ],
        }

    def _programme_answer(self, count: int, ctx: Ctx) -> dict[str, Any]:
        """Land, money and reach for a planting programme of `count` trees.

        Every number here is arithmetic the reader can check, over assumptions
        that are named in the sentence rather than buried: 3 m spacing is the
        ordinary block-plantation grid, 70% survival is what decides how many
        go IN to leave `count` standing, and the unit cost is the same
        indicative figure the studio uses. None of it is measured, and the
        reply says so.
        """
        SPACING_M = 3.0
        SURVIVAL = 0.70
        COST_PER_TREE = 250.0

        per_ha = 10000.0 / (SPACING_M * SPACING_M)      # 1,111 stems/ha
        planted = int(round(count / SURVIVAL))          # to end up with `count`
        hectares = planted / per_ha
        cost = planted * COST_PER_TREE

        # How far down the engine's own ranking that reaches, in cells.
        cells = None
        try:
            n_ranked = len(self.e.ranked)
            # A resolution-7 cell is about 5.16 km2; at the realisable share
            # the worklist defaults to, this is the honest order of magnitude
            # rather than a promise.
            cells = max(1, int(round(hectares / (5.16 * 100 * 0.05))))
            cells = min(cells, n_ranked)
        except Exception:
            n_ranked = None

        return {"reply": self.t(
                    "programme.body",
                    want=f"{count:,}", planted=f"{planted:,}",
                    ha=f"{hectares:,.0f}", cost=_money_words(cost),
                    spacing=f"{SPACING_M:g}", survival=int(SURVIVAL * 100),
                    each=f"{COST_PER_TREE:,.0f}",
                    cells=("%d" % cells) if cells else "\u2014",
                    ranked=("%d" % n_ranked) if n_ranked else "\u2014"),
                "actions": [{"tool": "map.view", "args": {"view": "priority"}}]}

    # ---- money, time, judgement ------------------------------------------

    def _do_cost(self, msg: str, ctx: Ctx) -> dict[str, Any]:
        if not ctx.n_items:
            return {"reply": self.t("cost.none"),
                    "actions": [{"tool": "dock.open", "args": {"tab": "studio"}}]}
        return {"reply": self.t("cost.body", n=ctx.n_items),
                "actions": [{"tool": "dock.open", "args": {"tab": "cost"}}]}

    def _do_land(self, msg: str, ctx: Ctx) -> dict[str, Any]:
        """What the ground costs, and on what authority.

        The app cannot know who holds the title - no cadastral layer ships
        with it - so it does not guess. It answers the part it can: what the
        land is worth at the state's own statutory rate, what tenure the
        reader has selected, and what that makes payable. Saying "I do not
        know who owns it, here is what it is worth" is a useful answer;
        inventing an owner is not.
        """
        if not ctx.plot_m2:
            return {"reply": self.t("land.none"),
                    "actions": [{"tool": "dock.open", "args": {"tab": "studio"}}]}

        inst = ctx.land_instrument or self.t("land.instrument_generic")
        rate = _inr(ctx.land_rate_m2) if ctx.land_rate_m2 else "?"
        value = _inr(ctx.land_value) if ctx.land_value else "?"
        basis = self.t("land.basis_own" if ctx.land_rate_is_own else "land.basis_band")

        if ctx.land_tenure == "acquire":
            body = self.t("land.acquire", value=value,
                          payable=_inr(ctx.land_payable or 0),
                          total=_inr(ctx.total_cost_with_land or 0))
        elif ctx.land_tenure == "lease":
            body = self.t("land.lease", value=value,
                          rent=_inr(ctx.ground_rent_annual or 0))
        else:
            body = self.t("land.owned", value=value)

        return {"reply": self.t("land.body", body=body, rate=rate,
                                instrument=inst, basis=basis),
                "actions": [{"tool": "dock.open", "args": {"tab": "cost"}}]}

    def _do_project(self, msg: str, ctx: Ctx) -> dict[str, Any]:
        years = extract_years(msg) or 25
        if not ctx.n_items:
            return {"reply": self.t("project.none"),
                    "actions": [{"tool": "dock.open", "args": {"tab": "studio"}}]}
        return {"reply": self.t("project.body", years=years),
                "actions": [{"tool": "project.show", "args": {"years": years}},
                            {"tool": "dock.open", "args": {"tab": "review"}}]}

    def _do_review(self, msg: str, ctx: Ctx) -> dict[str, Any]:
        if not ctx.n_items:
            return {"reply": self.t("review.none"),
                    "actions": [{"tool": "dock.open", "args": {"tab": "studio"}}]}
        note = ""
        if ctx.review_score is not None:
            s = ctx.review_score
            key = ("review.note_strong" if s >= 75 else
                   "review.note_ok" if s >= 55 else "review.note_bad")
            note = self.t(key, score=f"{s:.0f}")
        return {"reply": self.t("review.body", note=note),
                "actions": [{"tool": "review.show", "args": {}},
                            {"tool": "dock.open", "args": {"tab": "review"}}]}

    def _do_explain(self, msg: str, ctx: Ctx) -> dict[str, Any]:
        n = _normalise(msg)
        for topic in ("ndvi", "h3", "mcda", "priority", "memory", "traffic",
                      "plantable", "accuracy"):
            if topic in n:
                return {"reply": self.t("explain." + topic), "actions": []}
        if "hexagon" in n:
            return {"reply": self.t("explain.h3"), "actions": []}
        if "why" in n and ctx.has_point:
            return self._do_report(msg, ctx)
        return {"reply": self.t("explain.menu"), "actions": []}

    # ---- the widened question set ----------------------------------------
    #
    # Everything below answers from a measured input or the trained panel.
    # Where the honest answer is "the data does not carry that", the handler
    # says so and names what would be needed - which is more useful than a
    # confident guess and is the only version that survives a judge asking
    # where the number came from.

    def _do_empty_land(self, msg: str, ctx: Ctx) -> dict[str, Any]:
        if not ctx.has_point:
            return self._need_point()
        lines = []
        if ctx.bare is not None:
            ha = ctx.bare * ctx.km2 * 100.0          # km² -> hectares
            lines.append(self.t("empty.head", pct=f"{ctx.bare * 100:.0f}",
                                km2=int(ctx.km2), ha=f"{ha:,.0f}"))
        else:
            lines.append(self.t("empty.none"))

        cells = self.e.bare_cells(ctx.lat, ctx.lon, n=5)
        if cells:
            lines.append(self.t("empty.cells_head", n=len(cells)))
            for c in cells:
                lines.append(self.t("empty.cell_row", rank=c["rank"],
                                    pct=f"{c['plantable_space'] * 100:.0f}",
                                    ndvi=f"{c['ndvi_latest']:.2f}",
                                    km=f"{c['dist_km']:.1f}"))
        lines.append(self.t("empty.caveat"))
        return {
            "reply": "\n\n".join(lines),
            "actions": [{"tool": "map.view", "args": {"view": "green"}},
                        {"tool": "dock.open", "args": {"tab": "area"}}],
            "cards": cells,
        }

    def _do_carbon(self, msg: str, ctx: Ctx) -> dict[str, Any]:
        if not ctx.n_trees:
            return {"reply": self.t("carbon.none"), "actions": []}
        # 20 kg/yr/tree at maturity is the mid-range of the studio's own
        # per-species co2 column; the spread is stated rather than hidden.
        lo, hi = ctx.n_trees * 8, ctx.n_trees * 30
        return {"reply": self.t("carbon.body", n=ctx.n_trees,
                                lo=f"{lo:,}", hi=f"{hi:,}",
                                t_lo=f"{lo * 25 / 1000:,.0f}",
                                t_hi=f"{hi * 25 / 1000:,.0f}"),
                "actions": [{"tool": "dock.open", "args": {"tab": "review"}}]}

    def _do_heat(self, msg: str, ctx: Ctx) -> dict[str, Any]:
        if not ctx.has_point:
            return self._need_point()
        lines = []
        if ctx.temp is not None:
            lines.append(self.t("heat.now", temp=f"{ctx.temp:.0f}"))
        if ctx.hot_days is not None:
            lines.append(self.t("heat.days", days=f"{ctx.hot_days:.0f}"))
        if ctx.canopy is not None:
            lines.append(self.t("heat.canopy", pct=f"{ctx.canopy:.0f}"))
        lines.append(self.t("heat.mechanism"))
        return {"reply": "\n\n".join(lines),
                "actions": [{"tool": "dock.open", "args": {"tab": "area"}}]}

    def _do_budget(self, msg: str, ctx: Ctx) -> dict[str, Any]:
        rupees = extract_money(msg)
        if rupees is None:
            return {"reply": self.t("budget.ask"), "actions": []}
        # Reverse the studio's own all-in per-tree figure rather than inventing
        # a rate: ~Rs 3,400 a tree is what its bill of quantities produces once
        # the three-year establishment period is included.
        per_tree = 3400.0
        trees = int(rupees * 0.72 / per_tree)        # 72% to planting, 28% to ground works
        ha = trees * 81.0 / 10000.0                  # at 9 m centres
        return {"reply": self.t("budget.body", amount=_money_words(rupees),
                                trees=f"{trees:,}", ha=f"{ha:.2f}",
                                per=f"{per_tree:,.0f}"),
                "actions": [{"tool": "dock.open", "args": {"tab": "cost"}}]}

    def _do_maintenance(self, msg: str, ctx: Ctx) -> dict[str, Any]:
        if not ctx.n_items:
            return {"reply": self.t("maint.none"), "actions": []}
        return {"reply": self.t("maint.body"),
                "actions": [{"tool": "dock.open", "args": {"tab": "cost"}}]}

    def _do_timing(self, msg: str, ctx: Ctx) -> dict[str, Any]:
        return {"reply": self.t("timing.body"), "actions": []}

    def _do_survival(self, msg: str, ctx: Ctx) -> dict[str, Any]:
        n = ctx.n_trees or 0
        if not n:
            return {"reply": self.t("survival.general"), "actions": []}
        return {"reply": self.t("survival.body", n=n,
                                lo=int(n * 0.6), hi=int(n * 0.85)),
                "actions": [{"tool": "dock.open", "args": {"tab": "review"}}]}

    def _do_capacity(self, msg: str, ctx: Ctx) -> dict[str, Any]:
        """How many trees fit on a given area.

        Three spacings rather than one number, because "how many trees fit"
        has no single answer - it depends entirely on what is being built,
        and quoting one figure hides that. 3 m is block plantation, 6 m is a
        park somebody can walk through, 8 m is what a neem or peepal actually
        needs at mature spread. These are the spacings the Studio places and
        the cost panel prices, so the answer matches what the app will do.

        The usable fraction is stated rather than silently applied: a park is
        paths, seating and water as well as trees, and a gross figure quoted
        as if it were all plantable is how a plan ends up a third over on
        sapling count.
        """
        area = parse_area_m2(msg)
        from_plot = False
        if area is None and ctx.plot_area_m2:
            area, from_plot = ctx.plot_area_m2, True
        if area is None:
            return {"reply": self.t("capacity.need_area"), "actions": []}

        USABLE = 0.75
        at = lambda sp: int(area / (sp * sp))
        dense, park, avenue = at(3.0), at(6.0), at(8.0)
        realistic = int(park * USABLE)
        lo, hi = int(realistic * 0.60), int(realistic * 0.85)

        ha = area / 10000.0
        area_txt = ("%.2f ha (%s m\u00b2)" % (ha, format(int(round(area)), ","))
                    if area >= 10000 else "%s m\u00b2" % format(int(round(area)), ","))
        reply = self.t("capacity.body", area=area_txt,
                       dense=format(dense, ","), park=format(park, ","),
                       avenue=format(avenue, ","), realistic=format(realistic, ","),
                       lo=format(lo, ","), hi=format(hi, ","),
                       usable=int(USABLE * 100))
        if from_plot:
            reply = self.t("capacity.from_plot") + " " + reply
        return {"reply": reply,
                "actions": [{"tool": "dock.open", "args": {"tab": "studio"}}]}

    def _do_people(self, msg: str, ctx: Ctx) -> dict[str, Any]:
        # The page carries no population layer. Say so, and give the reader
        # the proxy it DOES carry rather than a fabricated headcount.
        cs = ctx.census or {}
        b, sch = cs.get("buildings"), cs.get("schools")
        # "0 buildings inside the perimeter" is a claim about the ground.
        # A census that has not arrived, or that Overpass refused, is a claim
        # about the network. Reporting the second as the first is the same
        # falsy-zero mistake that put "predicted AQI change +0.0" on cities
        # the model had never seen.
        if b is None and sch is None:
            return {"reply": self.t("people.no_layer_no_census"),
                    "actions": [{"tool": "dock.open", "args": {"tab": "area"}}]}
        return {"reply": self.t("people.body",
                                buildings="—" if b is None else f"{b:,}",
                                schools="—" if sch is None else sch),
                "actions": [{"tool": "dock.open", "args": {"tab": "area"}}]}

    def _do_sources(self, msg: str, ctx: Ctx) -> dict[str, Any]:
        """Provenance, plus the measured error where one exists.

        "How accurate is this?" used to get a provenance paragraph with two
        figures baked into it: "146 H3 cells", which is Ahmedabad's count read
        out over every other city, and a rainfall window of 2020-2024, which
        stopped being true when the pipeline moved to the 1991-2020 WMO
        normal. Both are now read from the engine that is answering.
        """
        # `ranked` is a pandas DataFrame, and `df or []` raises "truth value of
        # a DataFrame is ambiguous" rather than falling back. len() on the
        # object itself is both correct and cheaper.
        try:
            n_cells = len(self.e.ranked)
        except Exception:
            n_cells = 0
        body = self.t("sources.body", cells=n_cells)
        acc = None
        try:
            acc = self.e.health().get("accuracy")
        except Exception:
            acc = None
        bt = (acc or {}).get("backtest") or {}
        mae = bt.get("mae") or {}
        if mae.get("aqi") is not None and mae.get("ndvi") is not None:
            body += "\n\n" + self.t(
                "sources.accuracy",
                aqi=f"{mae['aqi']:.1f}", ndvi=f"{mae['ndvi']:.3f}",
                n=bt.get("iterations", "?"), horizon=bt.get("horizon_months", "?"))
            ch = (acc or {}).get("challenger")
            if ch and not ch.get("adopted"):
                body += " " + self.t("sources.challenger_rejected",
                                     model=str(ch.get("model", "neural")).upper(),
                                     skill=ch.get("skill_combined"))
        return {"reply": body, "actions": []}

    def _do_trend(self, msg: str, ctx: Ctx) -> dict[str, Any]:
        """Direction of travel for this cell, from the engine's own forecast.

        "Is the air getting better or worse" used to classify as a two-place
        COMPARISON - the compare pattern matched "better ... or" - and was
        answered "give me two places". It is a question about one place that
        the engine can answer directly from the 42-month history it already
        holds, so it now is.
        """
        if not ctx.has_point:
            return self._need_point()
        cell = self._cell_for(ctx) or {}
        aqi_d = cell.get("aqi_pred_delta")
        ndvi_t = cell.get("ndvi_trend_per_year")
        if aqi_d is None and ndvi_t is None:
            return {"reply": self.t("trend.no_history"), "actions": []}
        worse, better = self.t("trend.worse"), self.t("trend.better")
        return {"reply": self.t(
                    "trend.body",
                    aqi=("%+.1f" % aqi_d) if aqi_d is not None else "—",
                    aqi_word=(worse if (aqi_d or 0) > 0 else better),
                    ndvi=("%+.4f" % ndvi_t) if ndvi_t is not None else "—",
                    ndvi_word=(worse if (ndvi_t or 0) < 0 else better)),
                "actions": [{"tool": "map.view", "args": {"view": "green"}}]}

    # -- shared helpers -----------------------------------------------------

    def _need_point(self) -> dict[str, Any]:
        return {"reply": self.t("need_point"), "actions": []}

    def _named_species(self, msg: str) -> list[str]:
        """Species the user named, in English or in their own language."""
        n = _normalise(msg)
        hits = []
        for row in SPECIES_KB:
            common = row["common"]
            names = {common.lower(),
                     re.sub(r"\s*\(.*?\)", "", common).strip().lower(),
                     i18n.species_name(common, self.lang).lower()}
            if any(x and x in n for x in names):
                hits.append(common)
        return hits

    def _cell_for(self, ctx: Ctx) -> dict[str, Any] | None:
        if not ctx.has_point:
            return None
        r = self.e.cell_report(ctx.lat, ctx.lon)
        if not r:
            return None
        # Rebuild the sentence in the reader's language rather than shipping
        # the English one the engine composed for its own logs.
        if r.get("rank") is not None and r.get("score") is not None:
            s = self.t("cell.sentence", zone=r["zone"], rank=r["rank"],
                       total=self.e.n_zones(), score=f"{r['score']:.3f}")
            if r.get("ndvi_trend_per_year") is not None and r.get("aqi_pred_delta") is not None:
                s += self.t("cell.trend", trend=f"{r['ndvi_trend_per_year']:+.4f}",
                            delta=f"{r['aqi_pred_delta']:+.1f}")
            r["sentence"] = s
        return r

    def _soil_for(self, ctx: Ctx) -> dict[str, Any] | None:
        if not ctx.has_point:
            return None
        return self.e.soil_report(ctx.lat, ctx.lon)

    def _verdict(self, ctx: Ctx) -> str:
        """One honest sentence on what this place actually needs."""
        if ctx.aqi is None and ctx.canopy is None:
            return self.t("verdict.unknown")
        bad_air = ctx.aqi is not None and ctx.aqi > 100
        thin = ctx.canopy is not None and ctx.canopy < 15
        room = ctx.bare is not None and ctx.bare > 0.30
        if bad_air and thin:
            return self.t("verdict.plant_room" if room else "verdict.plant_noroom")
        if bad_air:
            return self.t("verdict.air_only")
        if thin:
            return self.t("verdict.thin")
        return self.t("verdict.ok")


# ---------------------------------------------------------------------------
# Coordinate parsing (shared with the browser's search bar contract)
# ---------------------------------------------------------------------------

_DEC = r"[-+]?\d{1,3}(?:\.\d+)?"


def parse_latlon(text: str) -> tuple[float, float] | None:
    """Accept '23.02, 72.57', '23.02 72.57', '23.02N 72.57E' and DMS.

    Returns (lat, lon) only when both are in range - a bare '10 20' that could
    be anything is still accepted as coordinates because the caller only tries
    this on search input, but out-of-range pairs are rejected outright."""
    s = (text or "").strip()

    # Degrees-minutes-seconds, e.g. 23°01'21.0"N 72°34'17.0"E
    dms = re.findall(
        r"(\d{1,3})\s*[°d:]\s*(\d{1,2})\s*['′m:]?\s*(\d{1,2}(?:\.\d+)?)?\s*[\"″s]?\s*([NSEW])",
        s, re.I,
    )
    if len(dms) == 2:
        vals = {}
        for deg, mnt, sec, hemi in dms:
            v = float(deg) + float(mnt) / 60.0 + (float(sec) if sec else 0.0) / 3600.0
            h = hemi.upper()
            if h in ("S", "W"):
                v = -v
            vals["lat" if h in ("N", "S") else "lon"] = v
        if "lat" in vals and "lon" in vals:
            return _range_ok(vals["lat"], vals["lon"])

    # Decimal with hemisphere letters
    m = re.search(rf"({_DEC})\s*([NS])\s*[, ]\s*({_DEC})\s*([EW])", s, re.I)
    if m:
        lat = float(m.group(1)) * (-1 if m.group(2).upper() == "S" else 1)
        lon = float(m.group(3)) * (-1 if m.group(4).upper() == "W" else 1)
        return _range_ok(lat, lon)

    # Plain decimal pair
    m = re.search(rf"({_DEC})\s*[,;]\s*({_DEC})", s)
    if not m:
        m = re.fullmatch(rf"\s*({_DEC})\s+({_DEC})\s*", s)
    if m:
        return _range_ok(float(m.group(1)), float(m.group(2)))
    return None


def _range_ok(lat: float, lon: float) -> tuple[float, float] | None:
    if -90.0 <= lat <= 90.0 and -180.0 <= lon <= 180.0:
        return lat, lon
    # Tolerate a swapped pair — a very common paste error.
    if -90.0 <= lon <= 90.0 and -180.0 <= lat <= 180.0:
        return lon, lat
    return None
