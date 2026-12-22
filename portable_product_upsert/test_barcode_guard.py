"""Barcode guard: StockX data never duplicates a barcode already in the shop, even on the same page (2026-12-22)."""
import os
import sys
import unittest

sys.path.insert(0, os.path.dirname(__file__))

import shopifyAPI_GQL as api  # noqa: E402


class Guard(unittest.TestCase):
    def setUp(self):
        self._orig = api._run_query
        api.set_forced_barcode(None)

    def tearDown(self):
        api._run_query = self._orig
        api.set_forced_barcode(None)

    def _shop(self, holders):
        def fake(query, variables=None, **kw):
            edges = [
                {"node": {"id": vid, "barcode": bc, "product": {"id": pid}}}
                for bc, pid, vid in holders
                if any(f"barcode:{f}" in variables["q"] for f in api._gtin_forms(bc))
            ]
            return {"productVariants": {"edges": edges}}
        api._run_query = fake

    def test_same_page_other_size_is_not_written(self):
        # Hoka Challenger 8 BSHD: 425 confirmed on 38; StockX wants it on 38 2/3 of the same page.
        self._shop([("198605189425", "gid://p", "gid://v38")])
        out = api.barcodes_for_product("gid://p", ["0198605189425", "198605189272"], ["gid://v38_23", "gid://v39"])
        self.assertEqual(out, ["", "198605189272"])

    def test_rewriting_its_own_barcode_is_fine(self):
        self._shop([("198605189425", "gid://p", "gid://v38")])
        self.assertEqual(api.barcodes_for_product("gid://p", ["0198605189425"], ["gid://v38"]), ["198605189425"])

    def test_two_rows_with_one_barcode_keep_only_the_first(self):
        self._shop([])
        self.assertEqual(api.barcodes_for_product("gid://p", ["123456789012", "0123456789012"]), ["123456789012", ""])

    def test_the_scanned_pair_passes(self):
        self._shop([("198605189425", "gid://other", "gid://x")])
        api.set_forced_barcode("198605189425")
        self.assertEqual(api.barcodes_for_product("gid://p", ["198605189425"]), ["198605189425"])

    def test_lookup_failure_writes_no_barcode(self):
        def boom(*a, **k):
            raise RuntimeError("throttled")
        api._run_query = boom
        self.assertEqual(api.barcodes_for_product("gid://p", ["123456789012"]), [""])


if __name__ == "__main__":
    unittest.main()
