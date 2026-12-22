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
    us_fallback_title,
    wants_us_title,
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

    def test_barcode_first_when_a_corrected_chart_shifts_titles(self):
        # Puma women: US 6 was titled "37", US 5.5 "36". The corrected chart says US 6 = "36": the US 6 row must
        # stay on its own variant (barcode), not land on the US 5.5 variant that carries "36".
        existing = [{"id": "us55", "title": "36", "barcode": "111"}, {"id": "us6", "title": "37", "barcode": "222"}]
        self.assertEqual(match_existing_variant(existing, "36", None, "222")["id"], "us6")
        self.assertEqual(match_existing_variant(existing, "35.5", None, "111")["id"], "us55")
        # Two variants with one barcode: barcode says nothing, title decides.
        dup = [{"id": "x", "title": "40", "barcode": "9"}, {"id": "y", "title": "41", "barcode": "9"}]
        self.assertEqual(match_existing_variant(dup, "41", None, "9")["id"], "y")


class VerifiedBarcode(unittest.TestCase):
    def test_warehouse_verified_barcode_is_matched_by_title_only(self):
        # Hoka Challenger 8 BSHD: StockX puts 198605189425 on 38 2/3; the warehouse proved it is the EU 38 pair.
        existing = [
            {"id": "v38", "title": "38", "barcode": "198605189425", "barcode_verified": True},
            {"id": "v38_23", "title": "38 2/3", "barcode": ""},
        ]
        self.assertEqual(match_existing_variant(existing, "38 2/3", None, "0198605189425")["id"], "v38_23")
        self.assertEqual(match_existing_variant(existing, "38", None, "0198605189999")["id"], "v38")


class UsFallback(unittest.TestCase):
    def test_shoe_without_eu_reads_us(self):
        self.assertTrue(wants_us_title("9", "sneakers"))
        self.assertTrue(wants_us_title("10.5", None, "us w"))
        self.assertEqual(us_fallback_title("US M 9"), "US 9")
        self.assertEqual(match_existing_variant([{"id": "a", "title": "9"}], "US 9", "9")["id"], "a")

    def test_clothing_and_eu_numbers_stay(self):
        self.assertFalse(wants_us_title("32", "streetwear"))
        self.assertFalse(wants_us_title("32", None, "us"))
        self.assertFalse(wants_us_title("40", "sneakers"))
        self.assertFalse(wants_us_title("M", "sneakers"))


if __name__ == "__main__":
    unittest.main()
