"""Barcode guard: StockX data never replaces nor duplicates a barcode already in the shop (2026-12-22)."""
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
            nodes = [{"id": vid, "barcode": bc} for bc, vid in holders if f"barcode:{bc}" in variables["q"] or f"barcode:{bc.lstrip('0')}" in variables["q"]]
            return {"productVariants": {"nodes": nodes}}
        api._run_query = fake

    def test_barcode_on_another_variant_is_not_written(self):
        self._shop([("198605189425", "gid://v38")])
        rows = [{"id": "gid://v38_23", "size": "38 2/3", "barcode": "0198605189425"}, {"id": "gid://v39", "size": "39", "barcode": "198605189272"}]
        self.assertEqual(api.guard_barcode_writes(rows, id_key="id"), 1)
        self.assertEqual(rows[0]["barcode"], "")
        self.assertEqual(rows[1]["barcode"], "198605189272")

    def test_rewriting_its_own_barcode_is_fine(self):
        self._shop([("198605189425", "gid://v38")])
        rows = [{"id": "gid://v38", "barcode": "198605189425"}]
        self.assertEqual(api.guard_barcode_writes(rows, id_key="id"), 0)

    def test_two_rows_with_one_barcode_keep_only_the_first(self):
        self._shop([])
        rows = [{"size": "40", "barcode": "123456789012"}, {"size": "41", "barcode": "0123456789012"}]
        api.guard_barcode_writes(rows)
        self.assertEqual([r["barcode"] for r in rows], ["123456789012", ""])

    def test_the_scanned_pair_passes(self):
        self._shop([("198605189425", "gid://other")])
        api.set_forced_barcode("198605189425")
        rows = [{"size": "38", "barcode": "198605189425"}]
        self.assertEqual(api.guard_barcode_writes(rows), 0)
        self.assertEqual(rows[0]["barcode"], "198605189425")

    def test_lookup_failure_writes_no_barcode(self):
        def boom(*a, **k):
            raise RuntimeError("throttled")
        api._run_query = boom
        rows = [{"size": "40", "barcode": "123456789012"}]
        api.guard_barcode_writes(rows)
        self.assertEqual(rows[0]["barcode"], "")


if __name__ == "__main__":
    unittest.main()
