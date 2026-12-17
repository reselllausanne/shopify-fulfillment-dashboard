"""
US -> EU size resolution for Shopify variant titles. Pure, no I/O except loading the chart file.

One source of truth: size_charts.json (same file read by galaxus/kickdb/sizeCharts.ts).
One resolver order, the same as galaxus/kickdb/sizeResolve.ts:
  1. StockX/KicksDB own EU size for that variant
  2. the same GTIN at another supplier that lists EU sizes (NER, bwz), passed in by the DB buffer
  3. the brand chart
  4. none: the size is never published as a bare US number (callers skip and record it)
Shared test cases: size_cases.json (test_size_resolution.py and sizeResolve.test.ts).
"""

import json
import os
import re

_HERE = os.path.dirname(os.path.abspath(__file__))
SIZE_CHARTS_PATH = os.path.join(_HERE, "size_charts.json")

# Fail fast: without the charts every footwear size would be skipped.
with open(SIZE_CHARTS_PATH, "r", encoding="utf-8") as _f:
    SIZE_CHART_DATA = json.load(_f)

# Legacy shape kept for callers that read the table directly.
FALLBACK_SIZE_CHARTS = [
    {
        "Brand": c["brand"],
        "Gender": c["gender"],
        "GenderAliases": c.get("genderAliases") or [],
        "Sizes": {"US": c["US"], "EU": c["EU"]},
    }
    for c in SIZE_CHART_DATA["charts"]
]

_BARE_NUMERIC = re.compile(r"^\d{1,2}(\.\d)?$")
_EU_CROSS = re.compile(r"^(\d{2})(?:[.,](5)|\s?([12])/([23]))?$")


def is_bare_numeric(label):
    """A size like "6" or "10.5": only a number, nothing says which system."""
    return bool(_BARE_NUMERIC.match(str(label or "").strip()))


def normalize_brand(brand):
    b = str(brand or "").strip().lower()
    if not b:
        return ""
    for rule in SIZE_CHART_DATA.get("brandAliases") or []:
        if any(b == x for x in rule.get("equals") or []):
            return rule["to"]
        if any(x in b for x in rule.get("contains") or []):
            return rule["to"]
    return b


def normalize_gender(gender):
    g = str(gender or "").strip().lower()
    return (SIZE_CHART_DATA.get("genderAliases") or {}).get(g, g)


def clean_us_label(raw):
    s = str(raw or "").strip()
    s = re.sub(r"^US\s*[MW]?\s*", "", s, flags=re.I)
    return s.strip()


def chart_lookup(brand, gender, us_size):
    """Brand chart only. Returns the EU label or None."""
    b = normalize_brand(brand)
    g = normalize_gender(gender)
    us = clean_us_label(us_size)
    if not b or not g or not us:
        return None
    for c in SIZE_CHART_DATA["charts"]:
        if c["brand"].strip().lower() != b:
            continue
        genders = [c["gender"].lower()] + [x.lower() for x in c.get("genderAliases") or []]
        if g not in genders:
            continue
        if us in c["US"]:
            i = c["US"].index(us)
            if i < len(c["EU"]):
                return c["EU"][i]
    return None


def normalize_cross_eu(raw):
    """An EU size listed by another supplier ("38", "36,5", "362/3") in the site's format, or None."""
    s = str(raw or "").strip().replace(" ", "")
    m = _EU_CROSS.match(s)
    if not m:
        return None
    n = int(m.group(1))
    if n < 15 or n > 52:
        return None
    if m.group(2):
        return f"{n}.5"
    if m.group(3):
        if m.group(4) == "2" and m.group(3) == "1":
            return f"{n}.5"
        return f"{n} {m.group(3)}/{m.group(4)}"
    return str(n)


def resolve_eu(stockx_eu=None, other_supplier_eu=None, brand=None, gender=None, us=None):
    """Returns (eu_label or None, source) with source in stockx | other_supplier | chart | none."""
    s = str(stockx_eu or "").replace("EU", "").strip()
    if s:
        return s, "stockx"
    o = normalize_cross_eu(other_supplier_eu)
    if o:
        return o, "other_supplier"
    c = chart_lookup(brand, gender, us)
    if c:
        return c, "chart"
    return None, "none"


def _digits(v):
    return re.sub(r"\D", "", str(v or "")).lstrip("0")


def match_existing_variant(existing_variants, size_title, legacy_title=None, barcode=None):
    """
    The Shopify variant a computed row updates: same title first, then the old bare title
    (variants created before the EU fix, e.g. "6" now "38"), then the same barcode.
    Never matches two rows to a variant the caller already used (pass only unused ones).
    """
    for v in existing_variants:
        if v.get("title") == size_title:
            return v
    if legacy_title:
        for v in existing_variants:
            if v.get("title") == legacy_title:
                return v
    want = _digits(barcode)
    if want:
        hits = [v for v in existing_variants if _digits(v.get("barcode")) == want]
        if len(hits) == 1:
            return hits[0]
    return None
