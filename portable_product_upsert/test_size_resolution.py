#!/usr/bin/env python3
"""Shared size cases (size_cases.json) + chart file sanity. Same cases run in sizeResolve.test.ts."""

import json
import os
import sys
import unittest

sys.path.insert(0, os.path.dirname(__file__))

from size_resolution import (  # noqa: E402
    SIZE_CHART_DATA,
    is_bare_numeric,
    match_existing_variant,
    resolve_eu,
)

HERE = os.path.dirname(os.path.abspath(__file__))
CASES = json.load(open(os.path.join(HERE, "size_cases.json"), encoding="utf-8"))
COUNTS_PATH = os.path.join(HERE, "size_brand_counts.json")
GUARD_MIN_PRODUCTS = 50


class SharedCases(unittest.TestCase):
    def test_resolve_cases(self):
        for c in CASES["resolve"]:
            with self.subTest(c["name"]):
                eu, source = resolve_eu(
                    stockx_eu=c.get("stockxEu"),
                    other_supplier_eu=c.get("otherSupplierEu"),
                    brand=c.get("brand"),
                    gender=c.get("gender"),
                    us=c.get("us"),
                )
                self.assertEqual({"eu": eu, "source": source}, c["expect"])

    def test_bare_numeric(self):
        for c in CASES["bareNumeric"]:
            with self.subTest(c["label"]):
                self.assertEqual(is_bare_numeric(c["label"]), c["expect"])


class ChartFile(unittest.TestCase):
    # Moved as they were from main.py: misaligned lists, to be fixed with a verified chart.
    KNOWN_MISALIGNED = {("adidas", "youth"), ("Puma", "women")}

    def test_lengths_match(self):
        for c in SIZE_CHART_DATA["charts"]:
            if (c["brand"], c["gender"]) in self.KNOWN_MISALIGNED:
                continue
            with self.subTest(f'{c["brand"]} {c["gender"]}'):
                self.assertEqual(len(c["US"]), len(c["EU"]))
                self.assertIn(c["gender"], ("men", "women", "youth"))

    def test_brands_with_many_bare_products_have_a_chart(self):
        """Guard: a brand with >= 50 live products showing bare US sizes needs a chart or an allow-list reason."""
        if not os.path.exists(COUNTS_PATH):
            self.skipTest("size_brand_counts.json missing (written by scripts/size-conversion-dry-run.ts --write-snapshot)")
        counts = json.load(open(COUNTS_PATH, encoding="utf-8"))["bareProductsByBrand"]
        chart_brands = {c["brand"].lower() for c in SIZE_CHART_DATA["charts"]}
        allow = {k.lower() for k in SIZE_CHART_DATA.get("noChartAllowList", {})}
        missing = []
        for brand, n in counts.items():
            if n < GUARD_MIN_PRODUCTS:
                continue
            from size_resolution import normalize_brand  # noqa: E402
            if normalize_brand(brand) in chart_brands or brand.lower() in allow:
                continue
            missing.append(f"{brand} ({n})")
        self.assertEqual(missing, [], "brands without a size chart: " + ", ".join(missing))


class Matching(unittest.TestCase):
    def test_old_bare_title_is_the_same_variant(self):
        existing = [{"id": "a", "title": "6", "barcode": "883985044654"}, {"id": "b", "title": "41", "barcode": "1"}]
        self.assertEqual(match_existing_variant(existing, "38", "6", None)["id"], "a")
        self.assertEqual(match_existing_variant(existing, "38", None, "0883985044654")["id"], "a")
        self.assertEqual(match_existing_variant(existing, "41", "8", None)["id"], "b")
        self.assertIsNone(match_existing_variant(existing, "45", "11", "999"))


if __name__ == "__main__":
    unittest.main()
