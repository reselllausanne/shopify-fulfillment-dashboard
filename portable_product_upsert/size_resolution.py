"""
US -> EU size resolution for Shopify variant titles. Pure, no I/O except loading the chart file.

One source of truth: size_charts.json (same file read by galaxus/kickdb/sizeCharts.ts).
One resolver order, the same as galaxus/kickdb/sizeResolve.ts:
  1. StockX/KicksDB own EU size for that variant
  2. the same GTIN at another supplier that lists EU sizes (NER, bwz), passed in by the DB buffer
  3. the brand chart
  4. none: a footwear size is still sold, titled "US 9" (us_fallback_title), never a bare "9" that reads as EU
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


_FOOTWEAR_TYPES = {"sneakers", "shoes", "footwear"}


def is_footwear(product_type=None, size_type=None):
    """Shoes: KicksDB product_type sneakers, or a size typed "us m" / "us w". A waist 32 or a cap 7 1/4 is not."""
    if str(product_type or "").strip().lower() in _FOOTWEAR_TYPES:
        return True
    return str(size_type or "").strip().lower() in ("us m", "us w")


def wants_us_title(us_label, product_type=None, size_type=None):
    """
    A shoe size with no EU anywhere that must read "US 9": a bare number up to 22 on footwear. Above 22 it is
    already an EU number (Golden Goose "40") and stays as it is; clothing numbers (waist 32) too.
    """
    us = clean_us_label(us_label)
    return is_bare_numeric(us) and float(us) <= 22 and is_footwear(product_type, size_type)


def us_fallback_title(us_label):
    """Title of a footwear size with no EU anywhere: "US 9", so it is never read as EU 9 (Dr. Martens, 2026-12-17)."""
    us = clean_us_label(us_label)
    return f"US {us}" if us else us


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
    The Shopify variant a computed row updates: the single variant with the same barcode first (a size whose
    title changes, e.g. a corrected chart "37" -> "36", stays on its own pair and never lands on the variant
    that already carries the new title), then the same title, then the old title (bare "6" now "38" or "US 6").
    Never matches two rows to a variant the caller already used (pass only unused ones).
    """
    want = _digits(barcode)
    if want:
        # A barcode confirmed by the warehouse (custom.barcode_verified) may differ from StockX's table:
        # that variant is matched by its size title only, so StockX's error never moves price or stock onto it.
        hits = [v for v in existing_variants if _digits(v.get("barcode")) == want and not v.get("barcode_verified")]
        if len(hits) == 1:
            return hits[0]
    for v in existing_variants:
        if v.get("title") == size_title:
            return v
    if legacy_title:
        for v in existing_variants:
            if v.get("title") == legacy_title:
                return v
    return None
